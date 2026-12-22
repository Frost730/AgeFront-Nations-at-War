import {
  GameSettings,
  PlayerState,
  UnitData,
  BuildingData,
  ResourceNodeData,
  Vector2D,
  BuildingType,
  UnitType,
  ResourceType,
  CivName,
  UnitStance,
  FormationType,
  AIDifficulty
} from './game.js';

export interface LobbyPlayer {
  id: string;
  socketId: string;
  name: string;
  team: number;
  civ: CivName;
  color: string;
  isHost: boolean;
  isReady: boolean;
  isAi: boolean;
  connected?: boolean;
  aiDifficulty?: AIDifficulty;
}

export interface RoomJoinRequest {
  requestId: string;
  socketId?: string;
  name: string;
  civ: CivName;
  team: number;
  requestedAt: number;
}

export interface ActiveRoomSummary {
  roomCode: string;
  roomName: string;
  hostName: string;
  hostCiv: CivName;
  playerCount: number;
  maxPlayers: number;
  mapType: string;
  mapSize: number;
  inGame: boolean;
  requireApproval: boolean;
  isPrivate?: boolean;
  hostAddress: string;
}

export interface LobbyState {
  roomCode: string;
  hostAddress: string;
  players: LobbyPlayer[];
  settings: GameSettings;
  inGame: boolean;
  requireApproval?: boolean;
  isPrivate?: boolean;
  pendingRequests?: RoomJoinRequest[];
}

// Commands from client to server
export type CommandPayload =
  | { type: 'MOVE'; unitIds: string[]; target: Vector2D; formation?: FormationType }
  | { type: 'SET_STANCE'; unitIds: string[]; stance: UnitStance }
  | { type: 'TRADE_COMMODITY'; buyResource: ResourceType; sellResource: ResourceType; buyAmount: number; sellAmount: number }
  | { type: 'ATTACK'; unitIds: string[]; targetEntityId: string }
  | { type: 'GATHER'; unitIds: string[]; resourceNodeId: string }
  | { type: 'BUILD'; unitIds: string[]; buildingType: BuildingType; position: Vector2D }
  | { type: 'REPAIR'; unitIds: string[]; buildingId: string }
  | { type: 'TRAIN_UNIT'; buildingId: string; unitType: UnitType }
  | { type: 'RESEARCH_TECH'; buildingId: string; techId: string }
  | { type: 'ADVANCE_AGE'; buildingId: string }
  | { type: 'SET_RALLY_POINT'; buildingId: string; point: Vector2D; targetEntityId?: string; targetType?: 'ground' | 'resource' | 'building' }
  | { type: 'CANCEL_PRODUCTION'; buildingId: string; queueIndex: number }
  | { type: 'TRANSFER_RESOURCES'; recipientId: string; resource: ResourceType; amount: number }
  | { type: 'TOGGLE_AUTO_EXPLORE'; unitIds: string[]; enabled?: boolean }
  | { type: 'DELETE_ENTITIES'; entityIds: string[] };

export interface ServerSnapshot {
  tick: number;
  units: UnitData[];
  buildings: BuildingData[];
  resourceNodes: ResourceNodeData[];
  players: PlayerState[];
  territoryGrid?: number[]; // Full compact territory ownership (resync / initial)
  territoryDelta?: [number, number, number][]; // Changed [x, y, team] cells
  clearedWoodTiles?: [number, number][]; // Depleted forest tiles to clear on client
  isFogFiltered?: boolean;
  events: GameEvent[];
}

export type GameEvent =
  | { type: 'ATTACK_HIT'; attackerId: string; targetId: string; damage: number }
  | { type: 'UNIT_DIED'; unitId: string; killerId?: string }
  | { type: 'BUILDING_DESTROYED'; buildingId: string }
  | { type: 'BUILDING_COMPLETED'; buildingId: string }
  | { type: 'AGE_ADVANCED'; playerId: string; newAge: string }
  | { type: 'TECH_RESEARCHED'; playerId: string; techId: string }
  | { type: 'PLAYER_DEFEATED'; playerId: string; playerName: string; team: number }
  | { type: 'GAME_OVER'; winnerTeam: number; reason: string }
  | { type: 'UNIT_SPAWNED'; unitId: string; unitType: string; ownerId: string; x?: number; y?: number }
  | { type: 'TRADE_COMPLETED'; unitId: string; ownerId: string; goldEarned: number; x: number; y: number };

export interface ChatMessagePayload {
  id: string;
  senderId: string;
  senderName: string;
  team: number;
  color: string;
  channel: 'team' | 'all';
  text: string;
  timestamp: number;
}

export interface GamePingPayload {
  x: number;
  y: number;
  senderId: string;
  senderName: string;
  team: number;
  color: string;
  timestamp: number;
}

// Socket.IO event contracts
export interface ClientToServerEvents {
  'lobby:join': (data: { name: string; civ?: CivName; team?: number; roomCode?: string; reconnectToken?: string }) => void;
  'lobby:updateSettings': (settings: Partial<GameSettings>) => void;
  'lobby:updatePlayer': (data: { civ?: CivName; team?: number; color?: string; isReady?: boolean }) => void;
  'lobby:addAi': (data: { civ: CivName; team: number; difficulty?: AIDifficulty }) => void;
  'lobby:removeAi': (playerId: string) => void;
  'lobby:kickPlayer': (playerId: string) => void;
  'lobby:startGame': () => void;
  'lobby:endMatch': () => void;
  'lobby:listRooms': () => void;
  'lobby:requestJoin': (data: { roomCode?: string; name: string; civ?: CivName; team?: number; reconnectToken?: string }) => void;
  'lobby:approveJoin': (data: { requestId: string }) => void;
  'lobby:declineJoin': (data: { requestId: string; reason?: string }) => void;
  'lobby:cancelJoinRequest': (data: { requestId: string }) => void;
  'lobby:setApprovalRequired': (requireApproval: boolean) => void;
  'lobby:setPrivate': (isPrivate: boolean) => void;
  'game:command': (command: CommandPayload) => void;
  'chat:send': (data: { channel: 'team' | 'all'; text: string }) => void;
  'game:ping': (data: { x: number; y: number }) => void;
}

export interface ServerToClientEvents {
  'lobby:state': (state: LobbyState) => void;
  'lobby:joined': (data: { playerId: string; reconnectToken?: string; roomCode?: string }) => void;
  'lobby:error': (message: string) => void;
  'lobby:kicked': (reason: string) => void;
  'lobby:roomList': (rooms: ActiveRoomSummary[]) => void;
  'lobby:joinPending': (data: { requestId: string; message: string; roomCode: string; hostName?: string }) => void;
  'lobby:joinApproved': (data: { roomCode: string; playerId?: string; reconnectToken?: string }) => void;
  'lobby:joinDeclined': (data: { reason: string }) => void;
  'lobby:joinRequested': (request: RoomJoinRequest) => void;
  'game:start': (data: {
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
  }) => void;
  'game:snapshot': (snapshot: ServerSnapshot) => void;
  'game:error': (message: string) => void;
  'chat:message': (msg: ChatMessagePayload) => void;
  'game:ping': (ping: GamePingPayload) => void;
  'server:notice': (message: string) => void;
}
