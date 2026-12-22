import crypto from 'crypto';
import {
  GameSettings,
  LobbyPlayer,
  LobbyState,
  CivName,
  CIVILIZATIONS,
  SimulationEngine,
  RoomJoinRequest,
  ActiveRoomSummary,
  AIDifficulty,
  sanitizeText
} from '@agefront/shared';

export const PLAYER_COLOR_PALETTE = [
  '#2563eb', // Blue
  '#16a34a', // Green
  '#dc2626', // Red
  '#d97706', // Amber
  '#9333ea', // Purple
  '#06b6d4', // Cyan
  '#ec4899', // Magenta
  '#84cc16'  // Lime
];

export interface Room {
  roomCode: string;
  hostAddress: string;
  hostSocketId: string;
  players: LobbyPlayer[];
  reconnectTokens: Map<string, string>; // playerId -> secret token (never broadcast)
  settings: GameSettings;
  simulation: SimulationEngine | null;
  tickInterval: NodeJS.Timeout | null;
  disconnectedGrace: Map<string, NodeJS.Timeout>;
  abandonedCleanupTimer: NodeJS.Timeout | null;
  requireApproval: boolean;
  isPrivate: boolean;
  pendingRequests: RoomJoinRequest[];
}

export function validateGameSettings(settings: any): Partial<GameSettings> {
  if (!settings || typeof settings !== 'object') return {};
  const validated: Partial<GameSettings> = {};
  const allowedMapTypes = ['green_frontier', 'highland_kingdom', 'riverlands', 'desert_oasis', 'black_forest'];
  const allowedVictories = ['conquest', 'territorial', 'technology', 'elimination'];
  const allowedResources = ['standard', 'high', 'deathmatch'];
  const allowedDifficulties = ['easy', 'standard', 'tough', 'toughest', 'medium', 'hard'];

  if (typeof settings.mapType === 'string' && allowedMapTypes.includes(settings.mapType)) {
    validated.mapType = settings.mapType as any;
  }
  if (typeof settings.mapSize === 'number' && Number.isFinite(settings.mapSize)) {
    validated.mapSize = Math.max(40, Math.min(400, Math.round(settings.mapSize)));
  }
  if (typeof settings.seed === 'number' && Number.isFinite(settings.seed)) {
    validated.seed = Math.round(settings.seed);
  }
  if (typeof settings.victoryCondition === 'string' && allowedVictories.includes(settings.victoryCondition)) {
    validated.victoryCondition = settings.victoryCondition as any;
  }
  if (typeof settings.startingResources === 'string' && allowedResources.includes(settings.startingResources)) {
    validated.startingResources = settings.startingResources as any;
  }
  if (typeof settings.sharedTeamEconomy === 'boolean') {
    validated.sharedTeamEconomy = settings.sharedTeamEconomy;
  }
  if (typeof settings.aiDifficulty === 'string' && allowedDifficulties.includes(settings.aiDifficulty)) {
    validated.aiDifficulty = settings.aiDifficulty as any;
  }
  return validated;
}

export class LobbyManager {
  private rooms: Map<string, Room> = new Map();
  private hostAddressProvider: () => string;

  constructor(hostAddress: string | (() => string)) {
    this.hostAddressProvider = typeof hostAddress === 'function' ? hostAddress : () => hostAddress;
  }

  private getHostAddress(): string {
    return this.hostAddressProvider();
  }

  public getRoomCount(): number {
    return this.rooms.size;
  }

  public getRoom(roomCode: string): Room | undefined {
    return this.rooms.get(roomCode);
  }

  public getOrCreateRoom(roomCode: string = 'MAIN'): Room {
    const safeCode = (typeof roomCode === 'string' && roomCode.trim().length > 0)
      ? sanitizeText(roomCode.trim(), 16).replace(/[^A-Za-z0-9_-]/g, '') || 'MAIN'
      : 'MAIN';

    let room = this.rooms.get(safeCode);
    if (!room) {
      this.pruneEmptyRooms();

      if (this.rooms.size >= 50) {
        return (this.rooms.get('MAIN') || Array.from(this.rooms.values())[0])!;
      }

      room = {
        roomCode: safeCode,
        hostAddress: this.getHostAddress(),
        hostSocketId: '',
        players: [],
        reconnectTokens: new Map(),
        settings: {
          mapType: 'green_frontier',
          mapSize: 280,
          seed: Math.floor(Math.random() * 100000),
          victoryCondition: 'conquest',
          startingResources: 'standard',
          sharedTeamEconomy: false,
          aiDifficulty: 'standard'
        },
        simulation: null,
        tickInterval: null,
        disconnectedGrace: new Map(),
        abandonedCleanupTimer: null,
        requireApproval: true,
        isPrivate: false,
        pendingRequests: []
      };
      this.rooms.set(safeCode, room);
    } else {
      room.hostAddress = this.getHostAddress();
    }
    return room;
  }

  public pickAvailableColor(room: Room, preferred?: string): string {
    const used = new Set(room.players.map(p => p.color.toLowerCase()));
    if (preferred && PLAYER_COLOR_PALETTE.includes(preferred.toLowerCase()) && !used.has(preferred.toLowerCase())) {
      return preferred.toLowerCase();
    }
    for (const c of PLAYER_COLOR_PALETTE) {
      if (!used.has(c.toLowerCase())) return c;
    }
    return PLAYER_COLOR_PALETTE[room.players.length % PLAYER_COLOR_PALETTE.length];
  }

  public stopRoomSimulation(room: Room): void {
    if (room.tickInterval) {
      clearInterval(room.tickInterval);
      room.tickInterval = null;
    }
    if (room.abandonedCleanupTimer) {
      clearTimeout(room.abandonedCleanupTimer);
      room.abandonedCleanupTimer = null;
    }
    for (const timer of room.disconnectedGrace.values()) {
      clearTimeout(timer);
    }
    room.disconnectedGrace.clear();
    room.simulation = null;
  }

  public pruneEmptyRooms(): void {
    for (const [code, r] of this.rooms.entries()) {
      if (code !== 'MAIN' && r.players.length === 0 && !r.simulation) {
        this.stopRoomSimulation(r);
        this.rooms.delete(code);
      }
    }
  }

  public shutdownAll(): void {
    for (const room of this.rooms.values()) {
      this.stopRoomSimulation(room);
    }
    this.rooms.clear();
  }

  public findPlayerByToken(room: Room, token?: string): LobbyPlayer | null {
    if (!token || typeof token !== 'string' || token.length < 16) return null;
    for (const p of room.players) {
      if (p.isAi) continue;
      const expected = room.reconnectTokens.get(p.id);
      if (expected && expected === token) {
        return p;
      }
    }
    return null;
  }

  private deduplicateName(room: Room, rawName: string): string {
    const base = sanitizeText(rawName, 16) || 'Commander';
    const existingNames = new Set(room.players.map(p => p.name.toLowerCase()));
    if (!existingNames.has(base.toLowerCase())) return base;
    for (let i = 2; i <= 99; i++) {
      const candidate = `${base} (${i})`.slice(0, 20);
      if (!existingNames.has(candidate.toLowerCase())) return candidate;
    }
    return `${base}_${Math.floor(Math.random() * 999)}`.slice(0, 20);
  }

  public reconnectPlayer(room: Room, player: LobbyPlayer, newSocketId: string): string {
    player.socketId = newSocketId;
    player.connected = true;
    const grace = room.disconnectedGrace.get(player.id);
    if (grace) {
      clearTimeout(grace);
      room.disconnectedGrace.delete(player.id);
    }
    if (room.abandonedCleanupTimer) {
      clearTimeout(room.abandonedCleanupTimer);
      room.abandonedCleanupTimer = null;
    }
    const hasConnectedHost = room.players.some(p => !p.isAi && p.isHost && p.connected !== false);
    if (!hasConnectedHost) {
      room.players.forEach(p => { p.isHost = false; });
      player.isHost = true;
      room.hostSocketId = newSocketId;
    }
    return room.reconnectTokens.get(player.id) || this.issueToken(room, player.id);
  }

  private issueToken(room: Room, playerId: string): string {
    const token = crypto.randomUUID();
    room.reconnectTokens.set(playerId, token);
    return token;
  }

  public addPlayer(
    room: Room,
    socketId: string,
    name: string,
    civ: CivName = 'Veyran Confederacy',
    team: number = 1,
    reconnectToken?: string
  ): { player: LobbyPlayer; reconnectToken: string; isReconnect: boolean } | null {
    // Only allow reclaiming an existing slot with an exact secret reconnect token (never name matching!)
    const matched = this.findPlayerByToken(room, reconnectToken);
    if (matched) {
      const token = this.reconnectPlayer(room, matched, socketId);
      return { player: matched, reconnectToken: token, isReconnect: true };
    }

    if (room.players.length >= 8 || room.simulation) {
      return null;
    }

    const isFirst = room.players.filter(p => !p.isAi).length === 0;
    const isHost = isFirst || room.hostSocketId === socketId;
    if (isHost) {
      room.players.forEach(p => { p.isHost = false; });
      room.hostSocketId = socketId;
    }

    const uniqueName = this.deduplicateName(room, name);
    const validCiv: CivName = (civ && civ in CIVILIZATIONS) ? civ : 'Veyran Confederacy';
    const validTeam = (Number.isInteger(team) && team >= 1 && team <= 4) ? team : 1;

    const playerId = `player_${crypto.randomUUID().slice(0, 10)}`;
    const assignedColor = this.pickAvailableColor(room);

    const newPlayer: LobbyPlayer = {
      id: playerId,
      socketId,
      name: uniqueName,
      civ: validCiv,
      team: validTeam,
      color: assignedColor,
      isHost,
      isReady: isHost,
      isAi: false,
      connected: true
    };

    room.players.push(newPlayer);
    const token = this.issueToken(room, playerId);
    return { player: newPlayer, reconnectToken: token, isReconnect: false };
  }

  public addAi(room: Room, civ: CivName = 'Ironvale Kingdom', team: number = 2, difficulty?: AIDifficulty): LobbyPlayer | null {
    if (room.players.length >= 8 || room.simulation) return null;
    const validCiv: CivName = (civ && civ in CIVILIZATIONS) ? civ : 'Ironvale Kingdom';
    const validTeam = (Number.isInteger(team) && team >= 1 && team <= 4) ? team : 2;
    const allowedDiffs: AIDifficulty[] = ['easy', 'standard', 'tough', 'toughest', 'medium', 'hard'];
    const validDiff: AIDifficulty = difficulty && allowedDiffs.includes(difficulty) ? difficulty : room.settings.aiDifficulty;

    const aiId = `ai_${crypto.randomUUID().slice(0, 8)}`;
    const used = new Set(room.players.map(p => p.color.toLowerCase()));
    const allyColors = ['#06b6d4', '#10b981', '#2563eb', '#84cc16', '#9333ea'];
    const enemyColors = ['#dc2626', '#d97706', '#ec4899', '#e11d48', '#f97316'];
    const preferredList = validTeam === 1 ? allyColors : enemyColors;
    const color = preferredList.find(c => !used.has(c.toLowerCase())) || this.pickAvailableColor(room);

    const aiPlayer: LobbyPlayer = {
      id: aiId,
      socketId: '',
      name: validTeam === 1 ? `AI Ally (${validCiv.split(' ')[0]})` : `AI Enemy (${validCiv.split(' ')[0]})`,
      team: validTeam,
      civ: validCiv,
      color,
      isHost: false,
      isReady: true,
      isAi: true,
      connected: true,
      aiDifficulty: validDiff
    };
    room.players.push(aiPlayer);
    return aiPlayer;
  }

  public removeAi(room: Room, aiId: string): boolean {
    if (room.simulation) return false;
    const idx = room.players.findIndex(p => p.id === aiId && p.isAi);
    if (idx !== -1) {
      room.players.splice(idx, 1);
      return true;
    }
    return false;
  }

  public kickPlayer(room: Room, playerId: string): LobbyPlayer | null {
    if (room.simulation) return null;
    const idx = room.players.findIndex(p => p.id === playerId && !p.isHost);
    if (idx === -1) return null;
    const [removed] = room.players.splice(idx, 1);
    room.reconnectTokens.delete(removed.id);
    const timer = room.disconnectedGrace.get(removed.id);
    if (timer) {
      clearTimeout(timer);
      room.disconnectedGrace.delete(removed.id);
    }
    return removed;
  }

  public removePlayer(room: Room, socketId: string, onExpired?: () => void): { player?: LobbyPlayer; hostMigrated: boolean; allHumansDisconnected: boolean } {
    const player = room.players.find(p => p.socketId === socketId);
    if (!player) return { hostMigrated: false, allHumansDisconnected: false };

    let hostMigrated = false;

    if (room.simulation) {
      player.connected = false;
      player.socketId = '';

      // Migrate host immediately to another connected human player
      if (player.isHost) {
        player.isHost = false;
        const nextHuman = room.players.find(p => !p.isAi && p.connected !== false && p.id !== player.id);
        if (nextHuman) {
          nextHuman.isHost = true;
          room.hostSocketId = nextHuman.socketId;
          hostMigrated = true;
        } else {
          room.hostSocketId = '';
        }
      }

      // Grace reconnection timer (60 seconds)
      const existingTimer = room.disconnectedGrace.get(player.id);
      if (existingTimer) clearTimeout(existingTimer);
      const timer = setTimeout(() => {
        room.disconnectedGrace.delete(player.id);
        const stillDisconnected = room.players.find(p => p.id === player.id && p.connected === false);
        if (stillDisconnected) {
          room.players = room.players.filter(p => p.id !== player.id);
          room.reconnectTokens.delete(player.id);
          if (room.simulation) {
            const simPlayer = room.simulation.players.get(player.id);
            if (simPlayer && !simPlayer.isDefeated) {
              simPlayer.isDefeated = true;
              room.simulation.checkVictoryConditions();
            }
          }
          onExpired?.();
        }
      }, 60000);
      room.disconnectedGrace.set(player.id, timer);

      const connectedHumans = room.players.filter(p => !p.isAi && p.connected !== false);
      const allHumansDisconnected = connectedHumans.length === 0;
      if (allHumansDisconnected) {
        // Pause leaked tickInterval immediately when no human remains connected!
        if (room.tickInterval) {
          clearInterval(room.tickInterval);
          room.tickInterval = null;
        }
        if (room.abandonedCleanupTimer) clearTimeout(room.abandonedCleanupTimer);
        room.abandonedCleanupTimer = setTimeout(() => {
          const stillZero = room.players.filter(p => !p.isAi && p.connected !== false).length === 0;
          if (stillZero) {
            this.stopRoomSimulation(room);
            room.players = room.players.filter(p => !p.isAi);
            onExpired?.();
          }
        }, 65000);
      }

      return { player, hostMigrated, allHumansDisconnected };
    } else {
      room.players = room.players.filter(p => p.socketId !== socketId);
      room.reconnectTokens.delete(player.id);
      if (player.isHost && room.players.length > 0) {
        const nextHuman = room.players.find(p => !p.isAi);
        if (nextHuman) {
          nextHuman.isHost = true;
          room.hostSocketId = nextHuman.socketId;
          hostMigrated = true;
        } else {
          room.hostSocketId = '';
        }
      }
      if (room.players.filter(p => !p.isAi).length === 0) {
        room.players = [];
        room.pendingRequests = [];
        room.hostSocketId = '';
      }
      return { player, hostMigrated, allHumansDisconnected: room.players.filter(p => !p.isAi).length === 0 };
    }
  }

  public getLobbyState(room: Room, includePendingRequests: boolean = false): LobbyState {
    const safePlayers = room.players.map(p => ({
      ...p,
      socketId: ''
    }));

    const safePendingRequests = includePendingRequests
      ? room.pendingRequests.map(r => ({
          requestId: r.requestId,
          name: r.name,
          civ: r.civ,
          team: r.team,
          requestedAt: r.requestedAt
        }))
      : [];

    return {
      roomCode: room.roomCode,
      hostAddress: this.getHostAddress(),
      players: safePlayers,
      settings: room.settings,
      inGame: room.simulation !== null,
      requireApproval: room.requireApproval,
      isPrivate: room.isPrivate,
      pendingRequests: safePendingRequests
    };
  }

  public getActiveRoomsList(): ActiveRoomSummary[] {
    const list: ActiveRoomSummary[] = [];
    const addr = this.getHostAddress();
    for (const room of this.rooms.values()) {
      const hasHumans = room.players.some(p => !p.isAi);
      if (hasHumans && !room.isPrivate) {
        const host = room.players.find(p => p.isHost) || room.players[0];
        list.push({
          roomCode: room.roomCode,
          roomName: `${host.name}'s War Room`,
          hostName: host.name,
          hostCiv: host.civ,
          playerCount: room.players.length,
          maxPlayers: 8,
          mapType: room.settings.mapType,
          mapSize: room.settings.mapSize,
          inGame: room.simulation !== null,
          requireApproval: room.requireApproval,
          isPrivate: room.isPrivate,
          hostAddress: addr
        });
      }
    }
    return list;
  }

  public addJoinRequest(
    room: Room,
    socketId: string,
    name: string,
    civ: CivName = 'Veyran Confederacy',
    team: number = 1
  ): RoomJoinRequest | null {
    const now = Date.now();
    room.pendingRequests = room.pendingRequests.filter(r => now - r.requestedAt < 120000);
    if (room.pendingRequests.length >= 10) return null;

    room.pendingRequests = room.pendingRequests.filter(r => r.socketId !== socketId);

    const cleanName = sanitizeText(name, 20) || 'Applicant';
    const validCiv: CivName = (civ && civ in CIVILIZATIONS) ? civ : 'Veyran Confederacy';
    const validTeam = (Number.isInteger(team) && team >= 1 && team <= 4) ? team : 1;

    const req: RoomJoinRequest = {
      requestId: `req_${crypto.randomUUID().slice(0, 10)}`,
      socketId,
      name: cleanName,
      civ: validCiv,
      team: validTeam,
      requestedAt: now
    };
    room.pendingRequests.push(req);
    return req;
  }

  public approveJoinRequest(
    room: Room,
    requestId: string
  ): { request: RoomJoinRequest; player: LobbyPlayer; reconnectToken: string } | null {
    if (room.simulation || room.players.length >= 8) return null;
    const idx = room.pendingRequests.findIndex(r => r.requestId === requestId);
    if (idx === -1) return null;
    const req = room.pendingRequests[idx];
    room.pendingRequests.splice(idx, 1);

    const added = this.addPlayer(room, req.socketId || '', req.name, req.civ, req.team);
    if (!added) return null;
    return { request: req, player: added.player, reconnectToken: added.reconnectToken };
  }

  public declineJoinRequest(room: Room, requestId: string): RoomJoinRequest | null {
    const idx = room.pendingRequests.findIndex(r => r.requestId === requestId);
    if (idx === -1) return null;
    const req = room.pendingRequests[idx];
    room.pendingRequests.splice(idx, 1);
    return req;
  }

  public cancelJoinRequest(room: Room, requestId: string, socketId: string): boolean {
    const idx = room.pendingRequests.findIndex(r => r.requestId === requestId && r.socketId === socketId);
    if (idx !== -1) {
      room.pendingRequests.splice(idx, 1);
      return true;
    }
    return false;
  }

  public startMatch(room: Room): SimulationEngine {
    const teams = new Set(room.players.map(p => p.team));
    if (teams.size < 2 && room.players.length < 8) {
      this.addAi(room, 'Ironvale Kingdom', 2, room.settings.aiDifficulty);
    }

    const simPlayers = room.players.map(p => ({
      id: p.id,
      name: p.name,
      team: p.team,
      civ: p.civ,
      color: p.color,
      isAi: p.isAi,
      aiDifficulty: p.aiDifficulty ?? room.settings.aiDifficulty
    }));

    room.simulation = new SimulationEngine(room.settings, simPlayers);
    return room.simulation;
  }
}
