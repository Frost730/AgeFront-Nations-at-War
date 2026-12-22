import crypto from 'crypto';
import { Server, Socket } from 'socket.io';
import {
  ClientToServerEvents,
  ServerToClientEvents,
  CommandPayload,
  CIVILIZATIONS,
  sanitizeText
} from '@agefront/shared';
import { LobbyManager, Room, PLAYER_COLOR_PALETTE, validateGameSettings } from '../lobby/lobbyManager.js';

class SocketRateLimiter {
  private commandBuckets = new Map<string, { count: number; resetTime: number }>();
  private lobbyBuckets = new Map<string, { count: number; resetTime: number }>();
  private chatBuckets = new Map<string, { count: number; resetTime: number }>();

  private check(map: Map<string, { count: number; resetTime: number }>, socketId: string, limit: number): boolean {
    const now = Date.now();
    const b = map.get(socketId);
    if (!b || now > b.resetTime) {
      map.set(socketId, { count: 1, resetTime: now + 1000 });
      return true;
    }
    b.count++;
    return b.count <= limit;
  }

  public checkCommand(socketId: string, limit: number = 60): boolean {
    return this.check(this.commandBuckets, socketId, limit);
  }

  public checkLobby(socketId: string, limit: number = 15): boolean {
    return this.check(this.lobbyBuckets, socketId, limit);
  }

  public checkChat(socketId: string, limit: number = 5): boolean {
    return this.check(this.chatBuckets, socketId, limit);
  }

  public cleanup(socketId: string): void {
    this.commandBuckets.delete(socketId);
    this.lobbyBuckets.delete(socketId);
    this.chatBuckets.delete(socketId);
  }
}

const rateLimiter = new SocketRateLimiter();

function emitLobbyState(
  io: Server<ClientToServerEvents, ServerToClientEvents>,
  lobbyManager: LobbyManager,
  room: Room
): void {
  const guestState = lobbyManager.getLobbyState(room, false);
  const hostState = lobbyManager.getLobbyState(room, true);
  for (const p of room.players) {
    if (p.isAi || !p.socketId) continue;
    io.to(p.socketId).emit('lobby:state', p.isHost ? hostState : guestState);
  }
}

function startRoomTickLoop(
  io: Server<ClientToServerEvents, ServerToClientEvents>,
  lobbyManager: LobbyManager,
  room: Room
): void {
  if (room.tickInterval) {
    clearInterval(room.tickInterval);
  }

  room.tickInterval = setInterval(() => {
    if (!room.simulation) return;
    try {
      room.simulation.tick(0.05);

      // Broadcast fog-filtered, economy-redacted snapshots at 10 Hz (every 2 ticks) or immediately on game over
      if (room.simulation.currentTick % 2 === 0 || room.simulation.isGameOver) {
        const drained = room.simulation.drainTickSnapshotData();
        const teamCache = new Map<number, ReturnType<typeof room.simulation.getTeamSnapshot>>();

        for (const p of room.players) {
          if (p.isAi || !p.socketId || p.connected === false) continue;
          let teamSnap = teamCache.get(p.team);
          if (!teamSnap) {
            teamSnap = room.simulation.getTeamSnapshot(p.team, drained, false);
            teamCache.set(p.team, teamSnap);
          }
          io.to(p.socketId).emit('game:snapshot', teamSnap);
        }
      }

      if (room.simulation.isGameOver && room.tickInterval) {
        clearInterval(room.tickInterval);
        room.tickInterval = null;
      }
    } catch (err) {
      console.error(`[Server] Simulation error in room ${room.roomCode}:`, err);
      io.to(room.roomCode).emit('server:notice', 'Simulation error occurred. Match has been paused/stopped.');
      if (room.tickInterval) {
        clearInterval(room.tickInterval);
        room.tickInterval = null;
      }
    }
  }, 50);
}

function sendGameStartResync(
  io: Server<ClientToServerEvents, ServerToClientEvents>,
  room: Room,
  socketId: string,
  playerId: string,
  team: number,
  reconnectToken?: string
): void {
  const sim = room.simulation;
  if (!sim) return;
  const drained = { events: [], clearedWoodTiles: [], territoryDelta: [] };
  const teamSnap = sim.getTeamSnapshot(team, drained, true);
  io.to(socketId).emit('game:start', {
    settings: room.settings,
    players: teamSnap.players,
    playerCount: room.players.length,
    resourceNodes: teamSnap.resourceNodes,
    units: teamSnap.units,
    buildings: teamSnap.buildings,
    yourPlayerId: playerId,
    reconnectToken,
    isResync: true,
    territoryDelta: sim.getTerritoryCells(),
    clearedWoodTiles: sim.getAllClearedWoodTiles()
  });
}

export function setupSocketHandler(
  io: Server<ClientToServerEvents, ServerToClientEvents>,
  lobbyManager: LobbyManager
): void {
  io.on('connection', (socket: Socket<ClientToServerEvents, ServerToClientEvents>) => {
    let currentRoom: Room | null = null;

    const getSocketPlayer = () => {
      if (!currentRoom) return null;
      return currentRoom.players.find(p => p.socketId === socket.id) ||
        (socket.data?.playerId ? currentRoom.players.find(p => p.id === socket.data.playerId && p.socketId === socket.id) : null) ||
        null;
    };

    const resolvePlayerId = (): string | null => {
      const p = getSocketPlayer();
      return p ? p.id : null;
    };

    // List Active Open Rooms
    socket.on('lobby:listRooms', () => {
      if (!rateLimiter.checkLobby(socket.id, 10)) return;
      socket.emit('lobby:roomList', lobbyManager.getActiveRoomsList());
    });

    // Request permission to join a match room
    socket.on('lobby:requestJoin', (payload) => {
      if (!rateLimiter.checkLobby(socket.id)) {
        socket.emit('lobby:error', 'Too many requests. Please slow down.');
        return;
      }
      const { roomCode = 'MAIN', name = 'Commander', civ = 'Veyran Confederacy', team = 1, reconnectToken } = payload || ({} as any);
      const room = lobbyManager.getOrCreateRoom(roomCode);

      // Token-authenticated reconnect bypasses approval/cap/in-game lock
      const reconnectTarget = lobbyManager.findPlayerByToken(room, reconnectToken);
      if (reconnectTarget) {
        const token = lobbyManager.reconnectPlayer(room, reconnectTarget, socket.id);
        currentRoom = room;
        socket.data.playerId = reconnectTarget.id;
        socket.join(room.roomCode);
        socket.emit('lobby:joined', { playerId: reconnectTarget.id, reconnectToken: token, roomCode: room.roomCode });
        socket.emit('lobby:joinApproved', { roomCode: room.roomCode, playerId: reconnectTarget.id, reconnectToken: token });
        emitLobbyState(io, lobbyManager, room);
        if (room.simulation) {
          sendGameStartResync(io, room, socket.id, reconnectTarget.id, reconnectTarget.team, token);
          if (!room.tickInterval && !room.simulation.isGameOver) {
            startRoomTickLoop(io, lobbyManager, room);
          }
        }
        return;
      }

      if (room.players.length >= 8) {
        socket.emit('lobby:error', 'Match room is full (8/8 players).');
        return;
      }
      if (room.simulation) {
        socket.emit('lobby:error', 'Match is already in progress.');
        return;
      }

      // If approval is not required or no humans yet, admit immediately
      if (!room.requireApproval || room.players.filter(p => !p.isAi).length === 0) {
        const added = lobbyManager.addPlayer(room, socket.id, name, civ, team);
        if (!added) {
          socket.emit('lobby:error', 'Unable to join room.');
          return;
        }
        currentRoom = room;
        socket.data.playerId = added.player.id;
        socket.join(room.roomCode);
        socket.emit('lobby:joined', { playerId: added.player.id, reconnectToken: added.reconnectToken, roomCode: room.roomCode });
        socket.emit('lobby:joinApproved', { roomCode: room.roomCode, playerId: added.player.id, reconnectToken: added.reconnectToken });
        emitLobbyState(io, lobbyManager, room);
        return;
      }

      // Requires host approval
      currentRoom = room;
      const req = lobbyManager.addJoinRequest(room, socket.id, name, civ, team);
      if (!req) {
        socket.emit('lobby:error', 'Room request queue is full. Please try again shortly.');
        return;
      }

      const host = room.players.find(p => p.isHost) || room.players[0];
      socket.emit('lobby:joinPending', {
        requestId: req.requestId,
        message: 'Join request sent to Host. Awaiting permission...',
        roomCode: room.roomCode,
        hostName: host ? host.name : 'Host Commander'
      });

      if (room.hostSocketId) {
        io.to(room.hostSocketId).emit('lobby:joinRequested', {
          requestId: req.requestId,
          name: req.name,
          civ: req.civ,
          team: req.team,
          requestedAt: req.requestedAt
        });
      }
      emitLobbyState(io, lobbyManager, room);
    });

    // Host approves join request
    socket.on('lobby:approveJoin', ({ requestId } = {} as any) => {
      if (!rateLimiter.checkLobby(socket.id)) return;
      if (!currentRoom) return;
      const host = getSocketPlayer();
      if (!host || !host.isHost) {
        socket.emit('lobby:error', 'Only the host can approve join requests.');
        return;
      }
      if (currentRoom.simulation) {
        socket.emit('lobby:error', 'Cannot approve new players while match is in progress.');
        return;
      }
      if (currentRoom.players.length >= 8) {
        socket.emit('lobby:error', 'Match room is full (8/8 players).');
        return;
      }

      const reqObj = currentRoom.pendingRequests.find(r => r.requestId === requestId);
      const applicantSocket = reqObj?.socketId ? io.sockets.sockets.get(reqObj.socketId) : undefined;
      if (!reqObj || !applicantSocket || !applicantSocket.connected) {
        currentRoom.pendingRequests = currentRoom.pendingRequests.filter(r => r.requestId !== requestId);
        emitLobbyState(io, lobbyManager, currentRoom);
        socket.emit('lobby:error', 'Applicant is no longer connected.');
        return;
      }

      const result = lobbyManager.approveJoinRequest(currentRoom, requestId);
      if (result && result.request.socketId) {
        applicantSocket.data.playerId = result.player.id;
        applicantSocket.join(currentRoom.roomCode);
        applicantSocket.emit('lobby:joined', {
          playerId: result.player.id,
          reconnectToken: result.reconnectToken,
          roomCode: currentRoom.roomCode
        });
        applicantSocket.emit('lobby:joinApproved', {
          roomCode: currentRoom.roomCode,
          playerId: result.player.id,
          reconnectToken: result.reconnectToken
        });
        emitLobbyState(io, lobbyManager, currentRoom);
      }
    });

    // Host declines join request
    socket.on('lobby:declineJoin', ({ requestId, reason } = {} as any) => {
      if (!rateLimiter.checkLobby(socket.id)) return;
      if (!currentRoom) return;
      const host = getSocketPlayer();
      if (!host || !host.isHost) return;

      const req = lobbyManager.declineJoinRequest(currentRoom, requestId);
      if (req && req.socketId) {
        io.to(req.socketId).emit('lobby:joinDeclined', {
          reason: typeof reason === 'string' && reason.trim() ? sanitizeText(reason, 80) : 'The host declined your join request.'
        });
        emitLobbyState(io, lobbyManager, currentRoom);
      }
    });

    // Client cancels join request
    socket.on('lobby:cancelJoinRequest', ({ requestId } = {} as any) => {
      if (!rateLimiter.checkLobby(socket.id)) return;
      if (!currentRoom) return;
      lobbyManager.cancelJoinRequest(currentRoom, requestId, socket.id);
      emitLobbyState(io, lobbyManager, currentRoom);
    });

    // Host toggles approval requirement
    socket.on('lobby:setApprovalRequired', (requireApproval) => {
      if (!rateLimiter.checkLobby(socket.id)) return;
      if (!currentRoom || currentRoom.simulation) return;
      const host = getSocketPlayer();
      if (!host || !host.isHost) return;
      currentRoom.requireApproval = Boolean(requireApproval);
      emitLobbyState(io, lobbyManager, currentRoom);
    });

    // Host toggles match room privacy
    socket.on('lobby:setPrivate', (isPrivate) => {
      if (!rateLimiter.checkLobby(socket.id)) return;
      if (!currentRoom || currentRoom.simulation) return;
      const host = getSocketPlayer();
      if (!host || !host.isHost) return;
      currentRoom.isPrivate = Boolean(isPrivate);
      emitLobbyState(io, lobbyManager, currentRoom);
    });

    // Direct Join / Host Lobby (unified admission guards — enforces cap, in-game lock, approval & token reconnect)
    socket.on('lobby:join', (payload) => {
      if (!rateLimiter.checkLobby(socket.id)) {
        socket.emit('lobby:error', 'Too many requests. Please slow down.');
        return;
      }
      const { name = 'Commander', civ = 'Veyran Confederacy', team = 1, roomCode = 'MAIN', reconnectToken } = payload || ({} as any);
      const room = lobbyManager.getOrCreateRoom(roomCode);

      // Reconnect check via secret token only
      const reconnectTarget = lobbyManager.findPlayerByToken(room, reconnectToken);
      if (reconnectTarget) {
        const token = lobbyManager.reconnectPlayer(room, reconnectTarget, socket.id);
        currentRoom = room;
        socket.data.playerId = reconnectTarget.id;
        socket.join(room.roomCode);
        socket.emit('lobby:joined', { playerId: reconnectTarget.id, reconnectToken: token, roomCode: room.roomCode });
        emitLobbyState(io, lobbyManager, room);
        if (room.simulation) {
          sendGameStartResync(io, room, socket.id, reconnectTarget.id, reconnectTarget.team, token);
          if (!room.tickInterval && !room.simulation.isGameOver) {
            startRoomTickLoop(io, lobbyManager, room);
          }
        }
        return;
      }

      if (room.simulation) {
        socket.emit('lobby:error', 'Match is already in progress.');
        return;
      }
      if (room.players.length >= 8) {
        socket.emit('lobby:error', 'Match room is full (8/8 players).');
        return;
      }
      if (room.requireApproval && room.players.filter(p => !p.isAi).length > 0) {
        socket.emit('lobby:error', 'This room requires host approval. Please submit a join request.');
        return;
      }

      const added = lobbyManager.addPlayer(room, socket.id, name, civ, team);
      if (!added) {
        socket.emit('lobby:error', 'Unable to join lobby.');
        return;
      }

      currentRoom = room;
      socket.data.playerId = added.player.id;
      socket.join(room.roomCode);
      socket.emit('lobby:joined', { playerId: added.player.id, reconnectToken: added.reconnectToken, roomCode: room.roomCode });
      emitLobbyState(io, lobbyManager, room);
    });

    // Update settings (Host only, lobby only)
    socket.on('lobby:updateSettings', (settings) => {
      if (!rateLimiter.checkLobby(socket.id)) return;
      if (!currentRoom || currentRoom.simulation) {
        if (currentRoom?.simulation) socket.emit('lobby:error', 'Cannot change settings while match is in progress.');
        return;
      }
      const player = getSocketPlayer();
      if (!player || !player.isHost) {
        socket.emit('lobby:error', 'Only the host can adjust game settings.');
        return;
      }

      const validatedSettings = validateGameSettings(settings);
      currentRoom.settings = { ...currentRoom.settings, ...validatedSettings };
      emitLobbyState(io, lobbyManager, currentRoom);
    });

    // Update player (civ, team, color, ready state — lobby only)
    socket.on('lobby:updatePlayer', (data) => {
      if (!rateLimiter.checkLobby(socket.id)) return;
      if (!currentRoom || currentRoom.simulation) return;
      const player = getSocketPlayer();
      if (!player) return;

      if (data && typeof data === 'object') {
        let resetReady = false;
        if (data.civ && data.civ in CIVILIZATIONS && data.civ !== player.civ) {
          player.civ = data.civ;
          resetReady = true;
        }
        if (typeof data.team === 'number' && Number.isInteger(data.team) && data.team >= 1 && data.team <= 4 && data.team !== player.team) {
          player.team = data.team;
          resetReady = true;
        }
        if (typeof data.color === 'string' && PLAYER_COLOR_PALETTE.includes(data.color.toLowerCase())) {
          const taken = currentRoom.players.some(p => p.id !== player.id && p.color.toLowerCase() === data.color!.toLowerCase());
          if (!taken) {
            player.color = data.color.toLowerCase();
          }
        }
        if (typeof data.isReady === 'boolean') {
          player.isReady = data.isReady;
        } else if (resetReady && !player.isHost) {
          player.isReady = false;
        }
      }

      emitLobbyState(io, lobbyManager, currentRoom);
    });

    // Add AI opponent (Host only, lobby only)
    socket.on('lobby:addAi', (payload) => {
      if (!rateLimiter.checkLobby(socket.id)) return;
      if (!currentRoom || currentRoom.simulation) return;
      const player = getSocketPlayer();
      if (!player || !player.isHost) return;

      const { civ, team, difficulty } = payload || ({} as any);
      if (currentRoom.players.length < 8) {
        lobbyManager.addAi(currentRoom, civ, team, difficulty);
      } else {
        socket.emit('lobby:error', 'Match room is full (8/8 players).');
      }
      emitLobbyState(io, lobbyManager, currentRoom);
    });

    // Remove AI opponent (Host only, lobby only)
    socket.on('lobby:removeAi', (aiId) => {
      if (!rateLimiter.checkLobby(socket.id)) return;
      if (!currentRoom || currentRoom.simulation) return;
      const player = getSocketPlayer();
      if (!player || !player.isHost) return;

      lobbyManager.removeAi(currentRoom, aiId);
      emitLobbyState(io, lobbyManager, currentRoom);
    });

    // Kick player (Host only, lobby only)
    socket.on('lobby:kickPlayer', (targetPlayerId) => {
      if (!rateLimiter.checkLobby(socket.id)) return;
      if (!currentRoom || currentRoom.simulation) return;
      const host = getSocketPlayer();
      if (!host || !host.isHost) return;

      const removed = lobbyManager.kickPlayer(currentRoom, targetPlayerId);
      if (removed && removed.socketId) {
        const kickedSock = io.sockets.sockets.get(removed.socketId);
        if (kickedSock) {
          kickedSock.leave(currentRoom.roomCode);
          kickedSock.data.playerId = undefined;
          kickedSock.emit('lobby:kicked', 'You were removed from the lobby by the host.');
        }
      }
      emitLobbyState(io, lobbyManager, currentRoom);
    });

    // End match & return room to lobby (Host only)
    socket.on('lobby:endMatch', () => {
      if (!rateLimiter.checkLobby(socket.id)) return;
      if (!currentRoom) return;
      const host = getSocketPlayer();
      if (!host || !host.isHost) return;
      lobbyManager.stopRoomSimulation(currentRoom);
      emitLobbyState(io, lobbyManager, currentRoom);
    });

    // Start Game (Host only, prevents double startGame overwrite)
    socket.on('lobby:startGame', () => {
      if (!rateLimiter.checkLobby(socket.id, 5)) return;
      if (!currentRoom) return;
      const player = getSocketPlayer();
      if (!player || !player.isHost) {
        socket.emit('lobby:error', 'Only the host can start the match.');
        return;
      }
      if (currentRoom.simulation) {
        socket.emit('lobby:error', 'Match is already in progress.');
        return;
      }

      const sim = lobbyManager.startMatch(currentRoom);
      const drained = { events: [], clearedWoodTiles: [], territoryDelta: [] };
      const teamCache = new Map<number, ReturnType<typeof sim.getTeamSnapshot>>();
      const fullTerritory = sim.getTerritoryTeamGrid();

      for (const p of currentRoom.players) {
        if (!p.isAi && p.socketId) {
          let teamSnap = teamCache.get(p.team);
          if (!teamSnap) {
            teamSnap = sim.getTeamSnapshot(p.team, drained, true);
            teamCache.set(p.team, teamSnap);
          }
          io.to(p.socketId).emit('game:start', {
            settings: currentRoom.settings,
            players: teamSnap.players,
            playerCount: currentRoom.players.length,
            resourceNodes: teamSnap.resourceNodes,
            units: teamSnap.units,
            buildings: teamSnap.buildings,
            yourPlayerId: p.id,
            reconnectToken: currentRoom.reconnectTokens.get(p.id),
            territoryDelta: sim.getTerritoryCells(),
            clearedWoodTiles: []
          });
        }
      }

      startRoomTickLoop(io, lobbyManager, currentRoom);
    });

    // Handle in-game command (validated server-side and rate-limited)
    socket.on('game:command', (cmd: CommandPayload) => {
      const playerId = resolvePlayerId();
      if (!currentRoom || !currentRoom.simulation || !playerId) return;
      if (!rateLimiter.checkCommand(socket.id)) return;
      if (!cmd || typeof cmd !== 'object') return;

      try {
        currentRoom.simulation.processCommand(playerId, cmd);
      } catch (err) {
        console.error('[Security] Exception caught in processCommand for socket', socket.id, err);
        socket.emit('game:error', 'Invalid command rejected.');
      }
    });

    // Team & All Chat relay
    socket.on('chat:send', (payload) => {
      if (!currentRoom) return;
      if (!rateLimiter.checkChat(socket.id)) return;
      const sender = getSocketPlayer();
      if (!sender || !payload || typeof payload.text !== 'string') return;
      const text = sanitizeText(payload.text, 200);
      if (!text) return;
      const channel: 'team' | 'all' = payload.channel === 'all' ? 'all' : 'team';
      const msg = {
        id: `chat_${crypto.randomUUID().slice(0, 8)}`,
        senderId: sender.id,
        senderName: sender.name,
        team: sender.team,
        color: sender.color,
        channel,
        text,
        timestamp: Date.now()
      };
      for (const p of currentRoom.players) {
        if (p.isAi || !p.socketId) continue;
        if (channel === 'all' || p.team === sender.team) {
          io.to(p.socketId).emit('chat:message', msg);
        }
      }
    });

    // Co-op tactical minimap ping (teammates only)
    socket.on('game:ping', (payload) => {
      if (!currentRoom || !currentRoom.simulation) return;
      if (!rateLimiter.checkChat(socket.id, 4)) return;
      const sender = getSocketPlayer();
      if (!sender || !payload || !Number.isFinite(payload.x) || !Number.isFinite(payload.y)) return;
      const w = currentRoom.simulation.mapData.width;
      const h = currentRoom.simulation.mapData.height;
      const ping = {
        x: Math.max(0, Math.min(w - 1, payload.x)),
        y: Math.max(0, Math.min(h - 1, payload.y)),
        senderId: sender.id,
        senderName: sender.name,
        team: sender.team,
        color: sender.color,
        timestamp: Date.now()
      };
      for (const p of currentRoom.players) {
        if (!p.isAi && p.socketId && p.team === sender.team) {
          io.to(p.socketId).emit('game:ping', ping);
        }
      }
    });

    // Disconnect
    socket.on('disconnect', () => {
      rateLimiter.cleanup(socket.id);
      if (currentRoom) {
        const roomRef = currentRoom;
        roomRef.pendingRequests = roomRef.pendingRequests.filter(r => r.socketId !== socket.id);
        lobbyManager.removePlayer(roomRef, socket.id, () => {
          emitLobbyState(io, lobbyManager, roomRef);
        });
        emitLobbyState(io, lobbyManager, roomRef);
      }
    });
  });
}
