import { io, Socket } from 'socket.io-client';
import {
  ClientToServerEvents,
  ServerToClientEvents,
  LobbyState,
  ServerSnapshot,
  CommandPayload,
  GameSettings,
  PlayerState,
  UnitData,
  BuildingData,
  ResourceNodeData,
  CivName,
  AIDifficulty,
  SimulationEngine,
  ActiveRoomSummary,
  RoomJoinRequest,
  ChatMessagePayload,
  GamePingPayload,
  generateMap
} from '@agefront/shared';

export interface GameStartData {
  settings: GameSettings;
  players: PlayerState[];
  mapTiles?: { width: number; height: number; tiles: any[] };
  playerCount?: number;
  resourceNodes: ResourceNodeData[];
  units: UnitData[];
  buildings: BuildingData[];
  yourPlayerId?: string;
  reconnectToken?: string;
  isResync?: boolean;
  territoryGrid?: number[];
  territoryDelta?: [number, number, number][];
  clearedWoodTiles?: [number, number][];
}

export interface SkirmishCommanderConfig {
  id?: string;
  name: string;
  civ: CivName;
  team: number;
  isAi: boolean;
  color?: string;
  difficulty?: AIDifficulty;
}

const RECONNECT_TOKEN_KEY = 'agefront_reconnect_token';
const RECONNECT_ADDR_KEY = 'agefront_reconnect_addr';

export class NetworkClient {
  private socket: Socket<ServerToClientEvents, ClientToServerEvents> | null = null;
  public isSinglePlayer: boolean = false;
  private localSim: SimulationEngine | null = null;
  private localTickInterval: any = null;
  private connectedServerUrl: string = '';

  public onLobbyState: ((state: LobbyState) => void) | null = null;
  public onLobbyError: ((msg: string) => void) | null = null;
  public onKicked: ((reason: string) => void) | null = null;
  public onRoomList: ((rooms: ActiveRoomSummary[]) => void) | null = null;
  public onJoinPending: ((data: { requestId: string; message: string; roomCode: string; hostName?: string }) => void) | null = null;
  public onJoinApproved: ((data: { roomCode: string; playerId?: string; reconnectToken?: string }) => void) | null = null;
  public onJoinDeclined: ((data: { reason: string }) => void) | null = null;
  public onJoinRequested: ((request: RoomJoinRequest) => void) | null = null;
  public onGameStart: ((data: GameStartData) => void) | null = null;
  public onGameSnapshot: ((snapshot: ServerSnapshot) => void) | null = null;
  public onGameError: ((msg: string) => void) | null = null;
  public onChatMessage: ((msg: ChatMessagePayload) => void) | null = null;
  public onGamePing: ((ping: GamePingPayload) => void) | null = null;
  public onServerNotice: ((msg: string) => void) | null = null;
  public onConnectionStatus: ((status: 'connected' | 'connecting' | 'reconnecting' | 'disconnected' | 'error' | 'failed', detail?: string) => void) | null = null;

  public myPlayerId: string = '';
  public myTeam: number = 1;

  public getLocalReplayCommands() {
    return this.localSim?.getReplayCommands() || [];
  }

  private getSavedReconnectToken(serverUrl: string): string | undefined {
    try {
      const savedUrl = sessionStorage.getItem(RECONNECT_ADDR_KEY);
      const token = sessionStorage.getItem(RECONNECT_TOKEN_KEY);
      if (token && savedUrl === serverUrl) return token;
    } catch {
      // sessionStorage may be blocked in restricted contexts
    }
    return undefined;
  }

  private saveReconnectToken(token?: string): void {
    if (!token) return;
    try {
      sessionStorage.setItem(RECONNECT_TOKEN_KEY, token);
      sessionStorage.setItem(RECONNECT_ADDR_KEY, this.connectedServerUrl);
    } catch {
      // ignore storage errors
    }
  }

  public clearReconnectToken(): void {
    try {
      sessionStorage.removeItem(RECONNECT_TOKEN_KEY);
      sessionStorage.removeItem(RECONNECT_ADDR_KEY);
    } catch {
      // ignore storage errors
    }
  }

  public connect(serverUrl: string): void {
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.disconnect();
      this.socket = null;
    }
    this.isSinglePlayer = false;
    this.connectedServerUrl = serverUrl;
    this.onConnectionStatus?.('connecting', `Connecting to ${serverUrl}...`);

    this.socket = io(serverUrl, {
      reconnectionAttempts: 8,
      reconnectionDelay: 1000,
      timeout: 8000
    });

    this.socket.on('connect', () => {
      this.onConnectionStatus?.('connected', `Connected to ${serverUrl}`);
    });

    this.socket.on('connect_error', (err) => {
      const reason = err?.message || 'Unable to reach host';
      this.onConnectionStatus?.(
        'error',
        `Connection failed (${reason}). Check the host IP/port and ensure Windows Firewall allows this port.`
      );
    });

    this.socket.on('disconnect', (reason) => {
      if (reason === 'io client disconnect') return;
      this.onConnectionStatus?.('disconnected', `Disconnected (${reason}). Attempting to reconnect...`);
    });

    this.socket.io.on('reconnect_attempt', (attempt) => {
      this.onConnectionStatus?.('reconnecting', `Reconnecting (attempt ${attempt})...`);
    });

    this.socket.io.on('reconnect', () => {
      this.onConnectionStatus?.('connected', 'Reconnected to server.');
      const token = this.getSavedReconnectToken(this.connectedServerUrl);
      if (token) {
        this.socket?.emit('lobby:join', { name: 'Commander', reconnectToken: token });
      }
    });

    this.socket.io.on('reconnect_failed', () => {
      this.onConnectionStatus?.('failed', 'Lost connection to the host server. Please return to menu or retry.');
    });

    this.socket.on('lobby:joined', ({ playerId, reconnectToken }) => {
      this.myPlayerId = playerId;
      this.saveReconnectToken(reconnectToken);
    });

    this.socket.on('lobby:state', state => {
      this.onLobbyState?.(state);
    });

    this.socket.on('lobby:roomList', rooms => {
      this.onRoomList?.(rooms);
    });

    this.socket.on('lobby:joinPending', data => {
      this.onJoinPending?.(data);
    });

    this.socket.on('lobby:joinApproved', data => {
      if (data.playerId) this.myPlayerId = data.playerId;
      this.saveReconnectToken(data.reconnectToken);
      this.onJoinApproved?.(data);
    });

    this.socket.on('lobby:joinDeclined', data => {
      this.onJoinDeclined?.(data);
    });

    this.socket.on('lobby:joinRequested', request => {
      this.onJoinRequested?.(request);
    });

    this.socket.on('lobby:kicked', reason => {
      this.clearReconnectToken();
      this.onKicked?.(reason);
    });

    this.socket.on('lobby:error', msg => {
      this.onLobbyError?.(msg);
    });

    this.socket.on('game:error', msg => {
      this.onGameError?.(msg);
    });

    this.socket.on('chat:message', msg => {
      this.onChatMessage?.(msg);
    });

    this.socket.on('game:ping', ping => {
      this.onGamePing?.(ping);
    });

    this.socket.on('server:notice', msg => {
      this.onServerNotice?.(msg);
    });

    this.socket.on('game:start', data => {
      if (data.yourPlayerId) {
        this.myPlayerId = data.yourPlayerId;
      }
      this.saveReconnectToken(data.reconnectToken);

      // Rebuild deterministic map tiles locally when omitted by bandwidth-saving server payload
      let resolvedMapTiles = data.mapTiles;
      if (!resolvedMapTiles) {
        const playerCount = data.playerCount || data.players.length;
        const generated = generateMap(data.settings.mapType, data.settings.mapSize, data.settings.seed, playerCount);
        if (data.clearedWoodTiles && data.clearedWoodTiles.length > 0) {
          for (const [cx, cy] of data.clearedWoodTiles) {
            const tile = generated.tiles[cy * generated.width + cx];
            if (tile && tile.terrain === 'forest') {
              tile.terrain = data.settings.mapType === 'desert_oasis' ? 'sand' : 'grass';
              tile.walkable = true;
            }
          }
        }
        if (data.territoryGrid && data.territoryGrid.length === generated.tiles.length) {
          for (let i = 0; i < data.territoryGrid.length; i++) {
            const team = data.territoryGrid[i];
            if (team > 0) generated.tiles[i].territoryTeam = team;
          }
        }
        resolvedMapTiles = {
          width: generated.width,
          height: generated.height,
          tiles: generated.tiles
        };
      }

      this.onGameStart?.({
        ...data,
        mapTiles: resolvedMapTiles
      });
    });

    this.socket.on('game:snapshot', snapshot => {
      this.onGameSnapshot?.(snapshot);
    });
  }

  public listRooms(): void {
    this.socket?.emit('lobby:listRooms');
  }

  public requestJoin(name: string, civ: CivName = 'Veyran Confederacy', team: number = 1, roomCode: string = 'MAIN'): void {
    const reconnectToken = this.getSavedReconnectToken(this.connectedServerUrl);
    this.socket?.emit('lobby:requestJoin', { roomCode, name, civ, team, reconnectToken });
  }

  public approveJoin(requestId: string): void {
    this.socket?.emit('lobby:approveJoin', { requestId });
  }

  public declineJoin(requestId: string, reason?: string): void {
    this.socket?.emit('lobby:declineJoin', { requestId, reason });
  }

  public cancelJoinRequest(requestId: string): void {
    this.socket?.emit('lobby:cancelJoinRequest', { requestId });
  }

  public setApprovalRequired(requireApproval: boolean): void {
    this.socket?.emit('lobby:setApprovalRequired', requireApproval);
  }

  public setPrivate(isPrivate: boolean): void {
    this.socket?.emit('lobby:setPrivate', isPrivate);
  }

  public joinLobby(name: string, civ: CivName = 'Veyran Confederacy', team: number = 1, roomCode: string = 'MAIN'): void {
    const reconnectToken = this.getSavedReconnectToken(this.connectedServerUrl);
    this.socket?.emit('lobby:join', { name, civ, team, roomCode, reconnectToken });
  }

  public updateLobbySettings(settings: Partial<GameSettings>): void {
    this.socket?.emit('lobby:updateSettings', settings);
  }

  public updatePlayer(data: { civ?: CivName; team?: number; color?: string; isReady?: boolean }): void {
    this.socket?.emit('lobby:updatePlayer', data);
  }

  public addAi(civ: CivName, team: number, difficulty?: AIDifficulty): void {
    this.socket?.emit('lobby:addAi', { civ, team, difficulty });
  }

  public removeAi(aiId: string): void {
    this.socket?.emit('lobby:removeAi', aiId);
  }

  public kickPlayer(playerId: string): void {
    this.socket?.emit('lobby:kickPlayer', playerId);
  }

  public endMatch(): void {
    this.socket?.emit('lobby:endMatch');
  }

  public startGame(): void {
    this.socket?.emit('lobby:startGame');
  }

  public sendChat(channel: 'team' | 'all', text: string): void {
    if (!this.isSinglePlayer) {
      this.socket?.emit('chat:send', { channel, text });
    }
  }

  public sendPing(x: number, y: number): void {
    if (!this.isSinglePlayer) {
      this.socket?.emit('game:ping', { x, y });
    }
  }

  public sendCommand(cmd: CommandPayload): void {
    if (this.isSinglePlayer && this.localSim) {
      this.localSim.processCommand(this.myPlayerId, cmd);
    } else {
      this.socket?.emit('game:command', cmd);
    }
  }

  // Start Offline Single-Player Skirmish
  public startSinglePlayer(
    rosterOrName: SkirmishCommanderConfig[] | string,
    settingsOrCiv: GameSettings | CivName,
    legacyAiCiv?: CivName,
    legacySettings?: GameSettings
  ): void {
    this.isSinglePlayer = true;
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.disconnect();
      this.socket = null;
    }

    let initialPlayers: { id: string; name: string; team: number; civ: CivName; color: string; isAi: boolean; aiDifficulty?: AIDifficulty }[] = [];
    let settings: GameSettings;

    if (Array.isArray(rosterOrName)) {
      settings = settingsOrCiv as GameSettings;
      const human = rosterOrName.find(p => !p.isAi) || rosterOrName[0];
      this.myPlayerId = human.id || 'human_player';
      this.myTeam = human.team || 1;

      const allyColors = ['#2563eb', '#06b6d4', '#10b981', '#38bdf8', '#8b5cf6'];
      const enemyColors = ['#dc2626', '#e11d48', '#f97316', '#b91c1c', '#ea580c', '#c026d3'];
      let allyIdx = 0;
      let enemyIdx = 0;

      initialPlayers = rosterOrName.map((p, idx) => {
        const id = p.id || (p.isAi ? `ai_${idx}_team_${p.team}` : this.myPlayerId);
        let color = p.color;
        if (!color) {
          if (p.team === this.myTeam) {
            color = allyColors[allyIdx++ % allyColors.length];
          } else {
            color = enemyColors[enemyIdx++ % enemyColors.length];
          }
        }
        return {
          id,
          name: p.name,
          team: p.team,
          civ: p.civ,
          color,
          isAi: p.isAi,
          aiDifficulty: p.difficulty
        };
      });
    } else {
      this.myPlayerId = 'human_player';
      this.myTeam = 1;
      settings = legacySettings!;
      const playerName = rosterOrName as string;
      const playerCiv = settingsOrCiv as CivName;
      const aiCiv = legacyAiCiv!;

      initialPlayers = [
        {
          id: this.myPlayerId,
          name: playerName || 'Commander',
          team: 1,
          civ: playerCiv,
          color: '#2563eb',
          isAi: false
        },
        {
          id: 'ai_opponent',
          name: `AI General (${aiCiv.split(' ')[0]})`,
          team: 2,
          civ: aiCiv,
          color: '#dc2626',
          isAi: true
        }
      ];
    }

    this.localSim = new SimulationEngine(settings, initialPlayers);

    // Apply population cap override from skirmish setup if chosen
    if (settings.populationCap && Number.isFinite(settings.populationCap)) {
      // Keep starting maxPopulation at 25 from TC, cap enforced naturally by max houses
    }

    // Trigger onGameStart
    this.onGameStart?.({
      settings,
      players: Array.from(this.localSim.players.values()),
      mapTiles: {
        width: this.localSim.mapData.width,
        height: this.localSim.mapData.height,
        tiles: this.localSim.mapData.tiles
      },
      playerCount: initialPlayers.length,
      resourceNodes: Array.from(this.localSim.resourceNodes.values()),
      units: Array.from(this.localSim.units.values()),
      buildings: Array.from(this.localSim.buildings.values()),
      territoryGrid: this.localSim.getTerritoryTeamGrid(),
      clearedWoodTiles: []
    });

    if (this.localTickInterval) {
      clearInterval(this.localTickInterval);
    }

    this.localTickInterval = setInterval(() => {
      if (!this.localSim) return;
      this.localSim.tick(0.05);
      const snapshot = this.localSim.getSnapshot();
      this.onGameSnapshot?.(snapshot);

      if (this.localSim.isGameOver && this.localTickInterval) {
        clearInterval(this.localTickInterval);
        this.localTickInterval = null;
      }
    }, 50);
  }

  public stop(): void {
    if (this.localTickInterval) {
      clearInterval(this.localTickInterval);
      this.localTickInterval = null;
    }
    this.localSim = null;
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.disconnect();
      this.socket = null;
    }
    this.myPlayerId = '';
    this.myTeam = 1;
    this.isSinglePlayer = false;
    this.clearReconnectToken();
  }

  public executeCheat(cheatText: string): { success: boolean; message: string; effect?: string } {
    if (!this.isSinglePlayer || !this.localSim) {
      return { success: false, message: 'Cheats are only permitted in Single Player skirmishes.' };
    }
    return this.localSim.applyCheat(this.myPlayerId, cheatText);
  }
}

export const networkClient = new NetworkClient();
