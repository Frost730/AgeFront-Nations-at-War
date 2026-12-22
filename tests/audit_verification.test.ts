import { describe, it, expect } from 'vitest';
import http from 'http';
import crypto from 'crypto';
import express from 'express';
import { Server } from 'socket.io';
import { io as ClientSocket, Socket } from 'socket.io-client';
import { LobbyManager } from '../apps/server/src/lobby/lobbyManager.js';
import { setupSocketHandler } from '../apps/server/src/network/socketHandler.js';
import {
  SimulationEngine,
  generateMap,
  GridPathfinder,
  BUILDING_DEFINITIONS,
  UNIT_DEFINITIONS,
  ClientToServerEvents,
  ServerToClientEvents,
  ServerSnapshot,
  MapType
} from '../packages/shared/src/index.js';

function createBasePlayers(overrides?: Partial<{ aiDifficulty: any }>[]) {
  return [
    { id: 'p1', name: 'Human1', team: 1, civ: 'Veyran Confederacy' as const, color: '#2563eb', isAi: false },
    { id: 'p2', name: 'EnemyAI', team: 2, civ: 'Ironvale Kingdom' as const, color: '#dc2626', isAi: true, ...(overrides?.[1] || {}) }
  ];
}

function createSim(settingsOverrides: Record<string, any> = {}, players: any[] = createBasePlayers()) {
  return new SimulationEngine(
    {
      mapType: 'green_frontier',
      mapSize: 80,
      seed: 42,
      victoryCondition: 'conquest',
      startingResources: 'standard',
      sharedTeamEconomy: false,
      aiDifficulty: 'standard',
      ...settingsOverrides
    },
    players
  );
}

async function startLocalSocketServer() {
  const app = express();
  const server = http.createServer(app);
  const io = new Server<ClientToServerEvents, ServerToClientEvents>(server, {
    cors: { origin: '*' }
  });
  const lobbyManager = new LobbyManager('http://127.0.0.1:0');
  setupSocketHandler(io, lobbyManager);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as { port: number };
  return {
    server,
    io,
    lobbyManager,
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        lobbyManager.shutdownAll();
        io.close(() => server.close(() => resolve()));
      })
  };
}

function waitForConnect(socket: Socket<any, any>, timeoutMs = 4000): Promise<void> {
  if (socket.connected) return Promise.resolve();
  return waitForEvent<void>(socket, 'connect', timeoutMs);
}

function waitForEvent<T = any>(socket: Socket<any, any>, event: string, timeoutMs = 4000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${event}`)), timeoutMs);
    socket.once(event, (data: T) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

describe('AUDIT REGRESSION — Multiplayer, Lobby, Security & Sync Fixes', () => {
  it('approved guest via lobby:requestJoin + lobby:approveJoin executes game:command (BUG-MP-001)', async () => {
    const srv = await startLocalSocketServer();
    const host = ClientSocket(srv.url);
    const guest = ClientSocket(srv.url);
    try {
      await waitForConnect(host);
      host.emit('lobby:join', { name: 'Host', civ: 'Solari Dominion', team: 1 });
      await waitForEvent(host, 'lobby:joined');

      await waitForConnect(guest);
      const pendingP = waitForEvent(guest, 'lobby:joinPending');
      guest.emit('lobby:requestJoin', { roomCode: 'MAIN', name: 'ApprovedGuest', civ: 'Nambara Alliance', team: 1 });
      const pending = await pendingP;

      const joinedP = waitForEvent(guest, 'lobby:joined');
      host.emit('lobby:approveJoin', { requestId: pending.requestId });
      const joined = await joinedP;
      expect(joined.playerId).toBeTruthy();

      const startHostP = waitForEvent(host, 'game:start');
      const startGuestP = waitForEvent(guest, 'game:start');
      host.emit('lobby:startGame');
      const startHost = await startHostP;
      const startGuest = await startGuestP;
      const guestId = startGuest.yourPlayerId;
      expect(guestId).toBeTruthy();
      // game:start omits heavy mapTiles (BUG-MP-015)
      expect(startHost.mapTiles).toBeUndefined();
      const startBytes = Buffer.byteLength(JSON.stringify(startHost), 'utf8');
      expect(startBytes).toBeLessThan(100 * 1024);

      const guestWorker = startHost.units.find((u: any) => u.ownerId === guestId && u.type === 'worker');
      const targetX = guestWorker.x + 5;
      const targetY = guestWorker.y + 5;
      guest.emit('game:command', { type: 'MOVE', unitIds: [guestWorker.id], target: { x: targetX, y: targetY } });

      let afterSnap: ServerSnapshot | null = null;
      await new Promise<void>((resolve) => {
        let ticks = 0;
        const onSnap = (s: ServerSnapshot) => {
          ticks++;
          afterSnap = s;
          if (ticks >= 8) {
            host.off('game:snapshot', onSnap);
            resolve();
          }
        };
        host.on('game:snapshot', onSnap);
      });
      const workerAfter = afterSnap!.units.find((u) => u.id === guestWorker.id)!;
      expect(workerAfter.targetX).toBeCloseTo(targetX, 1);
      expect(workerAfter.targetY).toBeCloseTo(targetY, 1);
    } finally {
      host.disconnect();
      guest.disconnect();
      await srv.close();
    }
  });

  it('blocks lobby:join approval bypass, 8-player cap overflow, and mid-game late join (BUG-MP-002)', async () => {
    const srv = await startLocalSocketServer();
    const clients: Socket<ServerToClientEvents, ClientToServerEvents>[] = [];
    try {
      const host = ClientSocket(srv.url);
      clients.push(host);
      await waitForConnect(host);
      host.emit('lobby:join', { name: 'Host', civ: 'Veyran Confederacy', team: 1 });
      await waitForEvent(host, 'lobby:joined');

      // Default requireApproval=true must block a second direct lobby:join
      const unauthorized = ClientSocket(srv.url);
      clients.push(unauthorized);
      await waitForConnect(unauthorized);
      const errP = waitForEvent<string>(unauthorized, 'lobby:error');
      unauthorized.emit('lobby:join', { name: 'Sneaky', civ: 'Solari Dominion', team: 1 });
      const errMsg = await errP;
      expect(errMsg.toLowerCase()).toContain('approval');

      // Open approval and fill to 8 players, verifying 9th is blocked
      host.emit('lobby:setApprovalRequired', false);
      await new Promise((r) => setTimeout(r, 40));
      for (let i = 1; i < 8; i++) {
        const c = ClientSocket(srv.url);
        clients.push(c);
        await waitForConnect(c);
        const jp = waitForEvent(c, 'lobby:joined');
        c.emit('lobby:join', { name: `OpenUser${i}`, civ: 'Veyran Confederacy', team: i < 4 ? 1 : 2 });
        await jp;
      }
      const room = srv.lobbyManager.getOrCreateRoom('MAIN');
      expect(room.players.length).toBe(8);

      const ninth = ClientSocket(srv.url);
      clients.push(ninth);
      await waitForConnect(ninth);
      const fullErrP = waitForEvent<string>(ninth, 'lobby:error');
      ninth.emit('lobby:join', { name: 'Overflow', civ: 'Solari Dominion', team: 2 });
      expect((await fullErrP).toLowerCase()).toContain('full');
      expect(room.players.length).toBe(8);

      // Start match and confirm late join is blocked
      const startP = waitForEvent(host, 'game:start');
      host.emit('lobby:startGame');
      await startP;
      const late = ClientSocket(srv.url);
      clients.push(late);
      await waitForConnect(late);
      const lateErrP = waitForEvent<string>(late, 'lobby:error');
      late.emit('lobby:join', { name: 'LateUser', civ: 'Solari Dominion', team: 2 });
      expect((await lateErrP).toLowerCase()).toMatch(/progress|full/);
      expect(room.players.length).toBe(8);
    } finally {
      clients.forEach((c) => c.disconnect());
      await srv.close();
    }
  });

  it('prevents name-collision hijack and keeps original socketId intact (BUG-MP-003)', async () => {
    const srv = await startLocalSocketServer();
    const alice = ClientSocket(srv.url);
    const imposter = ClientSocket(srv.url);
    try {
      await waitForConnect(alice);
      alice.emit('lobby:join', { name: 'Alice', civ: 'Solari Dominion', team: 1 });
      const aliceJoined = await waitForEvent(alice, 'lobby:joined');
      alice.emit('lobby:setApprovalRequired', false);
      await new Promise((r) => setTimeout(r, 40));

      await waitForConnect(imposter);
      imposter.emit('lobby:join', { name: 'Alice', civ: 'Ironvale Kingdom', team: 2 });
      const imposterJoined = await waitForEvent(imposter, 'lobby:joined');

      const room = srv.lobbyManager.getOrCreateRoom('MAIN');
      const aliceSlot = room.players.find((p) => p.id === aliceJoined.playerId)!;
      expect(imposterJoined.playerId).not.toBe(aliceJoined.playerId);
      expect(aliceSlot.socketId).toBe(alice.id);
      const imposterSlot = room.players.find((p) => p.id === imposterJoined.playerId)!;
      expect(imposterSlot.name).not.toBe('Alice');
    } finally {
      alice.disconnect();
      imposter.disconnect();
      await srv.close();
    }
  });

  it('blocks double startGame, mid-game settings mutation, pendingRequests leak, stale approvals, and stops tickInterval on empty room (BUG-MP-006/007/008/010)', async () => {
    const srv = await startLocalSocketServer();
    const host = ClientSocket(srv.url);
    const guest = ClientSocket(srv.url);
    const staleApplicant = ClientSocket(srv.url);
    try {
      await waitForConnect(host);
      host.emit('lobby:join', { name: 'Host', civ: 'Solari Dominion', team: 1 });
      await waitForEvent(host, 'lobby:joined');
      host.emit('lobby:setApprovalRequired', false);
      await new Promise((r) => setTimeout(r, 30));

      await waitForConnect(guest);
      guest.emit('lobby:join', { name: 'Guest', civ: 'Veyran Confederacy', team: 2 });
      await waitForEvent(guest, 'lobby:joined');

      host.emit('lobby:setApprovalRequired', true);
      await new Promise((r) => setTimeout(r, 30));

      // Guest must NOT see pendingRequests
      await waitForConnect(staleApplicant);
      const hostReqP = waitForEvent(host, 'lobby:joinRequested');
      const pendingP = waitForEvent(staleApplicant, 'lobby:joinPending');
      staleApplicant.emit('lobby:requestJoin', { roomCode: 'MAIN', name: 'GhostBob', civ: 'Nambara Alliance', team: 1 });
      const pending = await pendingP;
      await hostReqP;
      await new Promise((r) => setTimeout(r, 60));

      const room = srv.lobbyManager.getOrCreateRoom('MAIN');
      const guestView = srv.lobbyManager.getLobbyState(room, false);
      const hostView = srv.lobbyManager.getLobbyState(room, true);
      expect(guestView.pendingRequests?.length ?? 0).toBe(0);
      expect(hostView.pendingRequests?.length).toBe(1);

      // Start match
      const s1P = waitForEvent(host, 'game:start');
      host.emit('lobby:startGame');
      await s1P;
      const sim1 = room.simulation;

      // Mid-game settings mutation must be ignored
      const origType = room.settings.mapType;
      host.emit('lobby:updateSettings', { mapType: 'desert_oasis', mapSize: 120 });
      await new Promise((r) => setTimeout(r, 60));
      expect(room.settings.mapType).toBe(origType);

      // Stale disconnected applicant approval must be rejected
      staleApplicant.disconnect();
      await new Promise((r) => setTimeout(r, 50));
      host.emit('lobby:approveJoin', { requestId: pending.requestId });
      await new Promise((r) => setTimeout(r, 60));
      expect(room.players.some((p) => p.name === 'GhostBob')).toBe(false);

      // Double startGame must not replace running simulation
      host.emit('lobby:startGame');
      await new Promise((r) => setTimeout(r, 60));
      expect(room.simulation).toBe(sim1);

      // Disconnect all humans -> tickInterval pauses immediately
      host.disconnect();
      guest.disconnect();
      await new Promise((r) => setTimeout(r, 80));
      expect(room.tickInterval).toBeNull();
    } finally {
      host.disconnect();
      guest.disconnect();
      staleApplicant.disconnect();
      await srv.close();
    }
  });

  it('assigns unique colors after leave+join and redacts opponent economy in snapshots (BUG-MP-009/015)', async () => {
    const srv = await startLocalSocketServer();
    const h1 = ClientSocket(srv.url);
    const h2 = ClientSocket(srv.url);
    const h3 = ClientSocket(srv.url);
    try {
      await waitForConnect(h1);
      h1.emit('lobby:join', { name: 'H1', civ: 'Solari Dominion', team: 1 });
      await waitForEvent(h1, 'lobby:joined');
      h1.emit('lobby:setApprovalRequired', false);
      await new Promise((r) => setTimeout(r, 30));

      await waitForConnect(h2);
      h2.emit('lobby:join', { name: 'H2', civ: 'Veyran Confederacy', team: 2 });
      await waitForEvent(h2, 'lobby:joined');

      h1.disconnect();
      await new Promise((r) => setTimeout(r, 60));

      await waitForConnect(h3);
      h3.emit('lobby:join', { name: 'H3', civ: 'Nambara Alliance', team: 1 });
      await waitForEvent(h3, 'lobby:joined');

      const room = srv.lobbyManager.getOrCreateRoom('MAIN');
      const colors = room.players.map((p) => p.color.toLowerCase());
      expect(new Set(colors).size).toBe(colors.length);

      const startP2 = waitForEvent(h2, 'game:start');
      h2.emit('lobby:startGame');
      const s2 = await startP2;
      const snap = await waitForEvent<ServerSnapshot>(h2, 'game:snapshot');
      const opponent = snap.players.find((p) => p.id !== s2.yourPlayerId)!;
      expect(opponent.isRedacted).toBe(true);
      expect(opponent.resources.food).toBe(0);
      expect(opponent.researchedTechs.length).toBe(0);
      expect(snap.units.every((u) => u.path === undefined)).toBe(true);
    } finally {
      h1.disconnect();
      h2.disconnect();
      h3.disconnect();
      await srv.close();
    }
  });
});

describe('AUDIT REGRESSION — Simulation Mechanics, Economy, Victory, AI & Determinism', () => {
  it('deletes dead units from sim.units and snapshots (BUG-GP-001)', () => {
    const sim = createSim();
    const u = Array.from(sim.units.values()).find((x) => x.ownerId === 'p1' && x.type === 'worker')!;
    u.hp = 0;
    u.state = 'dead';
    for (let i = 0; i < 10; i++) sim.tick(0.05);
    const snap = sim.getSnapshot();
    expect(sim.units.has(u.id)).toBe(false);
    expect(snap.units.some((x) => x.id === u.id)).toBe(false);
  });

  it('rejects market arbitrage and buying knowledge (BUG-GP-002)', () => {
    const sim = createSim();
    const p1 = sim.players.get('p1')!;
    sim.buildings.set('m1', {
      id: 'm1', ownerId: 'p1', team: 1, type: 'market', x: 10, y: 10, width: 3, height: 3,
      hp: 850, maxHp: 850, isConstructed: true, constructionProgress: 100, productionQueue: []
    });
    p1.resources.wood = 70;
    expect(sim.processCommand('p1', { type: 'TRADE_COMMODITY', sellResource: 'wood', buyResource: 'food', sellAmount: 70, buyAmount: 100 })).toBe(false);
    expect(sim.processCommand('p1', { type: 'TRADE_COMMODITY', sellResource: 'wood', buyResource: 'knowledge', sellAmount: 200, buyAmount: 100 })).toBe(false);
  });

  it('splits sharedTeamEconomy evenly with exact sum (BUG-GP-003)', () => {
    const players = [
      { id: 't1', name: 'T1', team: 1, civ: 'Solari Dominion' as const, color: '#2563eb', isAi: false },
      { id: 't2', name: 'T2', team: 1, civ: 'Solari Dominion' as const, color: '#16a34a', isAi: false },
      { id: 't3', name: 'T3', team: 1, civ: 'Solari Dominion' as const, color: '#d97706', isAi: false },
      { id: 't4', name: 'T4', team: 1, civ: 'Solari Dominion' as const, color: '#9333ea', isAi: false },
      { id: 'e1', name: 'E1', team: 2, civ: 'Ironvale Kingdom' as const, color: '#dc2626', isAi: true }
    ];
    const sim = createSim({ sharedTeamEconomy: true }, players);
    const tc = Array.from(sim.buildings.values()).find((b) => b.ownerId === 't1' && b.type === 'town_centre')!;
    const worker = Array.from(sim.units.values()).find((u) => u.ownerId === 't1' && u.type === 'worker')!;
    const beforeTotal = ['t1', 't2', 't3', 't4'].reduce((s, id) => s + sim.players.get(id)!.resources.wood, 0);
    worker.state = 'returning_resources';
    worker.carriedResourceType = 'wood';
    worker.carriedResourceAmount = 15;
    worker.x = tc.x + 2;
    worker.y = tc.y + 4.2;
    worker.path = undefined;
    sim.tick(0.05);
    const afterTotal = ['t1', 't2', 't3', 't4'].reduce((s, id) => s + sim.players.get(id)!.resources.wood, 0);
    expect(afterTotal - beforeTotal).toBe(15);
  });

  it('keeps foundation HP monotonic, protects maxPop on unfinished house, expands territory with delta (BUG-GP-005/006/007)', () => {
    const sim = createSim({ startingResources: 'high' });
    const p1 = sim.players.get('p1')!;
    const tc = Array.from(sim.buildings.values()).find((b) => b.ownerId === 'p1' && b.type === 'town_centre')!;
    const w = Array.from(sim.units.values()).find((u) => u.ownerId === 'p1' && u.type === 'worker')!;
    const hx = tc.x + tc.width + 2;
    const hy = tc.y;
    const maxPopBefore = p1.maxPopulation;
    expect(sim.processCommand('p1', { type: 'BUILD', unitIds: [w.id], buildingType: 'house', position: { x: hx, y: hy } })).toBe(true);
    const house = Array.from(sim.buildings.values()).find((b) => b.ownerId === 'p1' && b.type === 'house')!;
    const hp0 = house.hp;
    w.x = hx + 1;
    w.y = hy + 2.2;
    w.path = undefined;
    sim.tick(0.05);
    expect(house.hp).toBeGreaterThanOrEqual(hp0);

    sim.destroyBuilding(house.id);
    expect(p1.maxPopulation).toBe(maxPopBefore);

    const farX = tc.x > sim.mapData.width / 2 ? tc.x - 25 : tc.x + 25;
    const farY = tc.y > sim.mapData.height / 2 ? tc.y - 5 : tc.y + 5;
    sim.buildings.set('wt_far', {
      id: 'wt_far', ownerId: 'p1', team: 1, type: 'watchtower', x: farX, y: farY, width: 2, height: 2,
      hp: 100, maxHp: 1200, isConstructed: false, constructionProgress: 99.9, productionQueue: []
    });
    w.state = 'building';
    w.targetEntityId = 'wt_far';
    w.x = farX + 1;
    w.y = farY + 2.2;
    w.path = undefined;
    for (let i = 0; i < 25; i++) sim.tick(0.05);
    const drained = sim.drainTickSnapshotData();
    expect(sim.mapData.tiles[farY * sim.mapData.width + farX].territoryTeam).toBe(1);
    expect(drained.territoryDelta.length).toBeGreaterThan(0);
  });

  it('applies Ironvale HP, blocks house research, allows TC dragon, refunds knowledge, rejects self-transfer, clears depleted forest (BUG-GP-004/008/020)', () => {
    const sim = createSim({ startingResources: 'deathmatch' });
    const p1 = sim.players.get('p1')!;
    const tc = Array.from(sim.buildings.values()).find((b) => b.ownerId === 'p1' && b.type === 'town_centre')!;
    const p2Tc = Array.from(sim.buildings.values()).find((b) => b.ownerId === 'p2' && b.type === 'town_centre')!;
    expect(p2Tc.maxHp).toBe(Math.round(BUILDING_DEFINITIONS.town_centre.hp * 1.3));

    sim.buildings.set('h_tech', {
      id: 'h_tech', ownerId: 'p1', team: 1, type: 'house', x: tc.x + 6, y: tc.y, width: 2, height: 2,
      hp: 450, maxHp: 450, isConstructed: true, constructionProgress: 100, productionQueue: []
    });
    expect(sim.processCommand('p1', { type: 'RESEARCH_TECH', buildingId: 'h_tech', techId: 'urban_planning' })).toBe(false);

    p1.age = 'Imperial Age';
    expect(sim.processCommand('p1', { type: 'TRAIN_UNIT', buildingId: tc.id, unitType: 'dragon' })).toBe(true);
    const knBeforeDest = p1.resources.knowledge;
    sim.destroyBuilding(tc.id);
    expect(p1.resources.knowledge - knBeforeDest).toBe(UNIT_DEFINITIONS.dragon.cost.knowledge);

    expect(sim.processCommand('p1', { type: 'TRANSFER_RESOURCES', recipientId: 'p1', resource: 'food', amount: 100 })).toBe(false);

    const simF = createSim({ startingResources: 'deathmatch' });
    const fIdx = simF.mapData.tiles.findIndex((t) => t.terrain === 'forest');
    const fx = fIdx % simF.mapData.width;
    const fy = Math.floor(fIdx / simF.mapData.width);
    const w = Array.from(simF.units.values()).find((u) => u.ownerId === 'p1' && u.type === 'worker')!;
    const nid = `res_wood_${fx}_${fy}`;
    expect(simF.processCommand('p1', { type: 'GATHER', unitIds: [w.id], resourceNodeId: nid })).toBe(true);
    simF.resourceNodes.get(nid)!.amount = 1;
    w.x = fx + 0.5;
    w.y = fy + 0.5;
    w.gatherCooldown = 0;
    w.path = undefined;
    for (let i = 0; i < 40; i++) simF.tick(0.05);
    expect(simF.mapData.tiles[fIdx].terrain).toBe('grass');
    expect(simF.getAllClearedWoodTiles().some(([x, y]) => x === fx && y === fy)).toBe(true);
  });

  it('fixes cheats, technology & territorial victories, rebuilding TC survival, unitIds cap, seed=0, and determinism', () => {
    const sim = createSim({ victoryCondition: 'technology', startingResources: 'standard' });
    const p1 = sim.players.get('p1')!;
    const tc = Array.from(sim.buildings.values()).find((b) => b.ownerId === 'p1' && b.type === 'town_centre')!;
    sim.applyCheat('p1', 'cheat tech all');
    const hp1 = tc.maxHp;
    sim.applyCheat('p1', 'cheat tech all');
    expect(tc.maxHp).toBe(hp1);
    expect(p1.researchedTechs).toContain('urban_planning');

    const f0 = p1.resources.food;
    sim.applyCheat('p1', 'cheat resource food 0');
    expect(p1.resources.food).toBe(f0);
    expect(sim.applyCheat('p1', 'cheat resource food -500').success).toBe(false);

    p1.age = 'Industrial Age';
    for (let i = 0; i < 30; i++) sim.tick(0.05);
    expect(sim.isGameOver).toBe(true);
    expect(sim.winnerTeam).toBe(1);

    // Territorial victory
    const simTerr = createSim({ victoryCondition: 'territorial' });
    for (const tile of simTerr.mapData.tiles) {
      if (tile.terrain !== 'water' && tile.terrain !== 'mountain') tile.territoryTeam = 1;
    }
    for (let i = 0; i < 25; i++) simTerr.tick(0.05);
    expect(simTerr.isGameOver).toBe(true);
    expect(simTerr.winnerTeam).toBe(1);

    // Rebuilding TC with living workers keeps player alive
    const simReb = createSim({ startingResources: 'high' });
    const tc2 = Array.from(simReb.buildings.values()).find((b) => b.ownerId === 'p2' && b.type === 'town_centre')!;
    simReb.destroyBuilding(tc2.id);
    simReb.buildings.set('p2_rebuild', {
      id: 'p2_rebuild', ownerId: 'p2', team: 2, type: 'town_centre', x: tc2.x, y: tc2.y, width: 4, height: 4,
      hp: 240, maxHp: 2400, isConstructed: false, constructionProgress: 10, productionQueue: []
    });
    for (let i = 0; i < 30; i++) simReb.tick(0.05);
    expect(simReb.players.get('p2')?.isDefeated).toBe(false);

    // unitIds cap <= 200
    const simCap = createSim();
    const ids: string[] = [];
    for (let i = 0; i < 250; i++) {
      const id = `bulk_${i}`;
      simCap.units.set(id, {
        id, ownerId: 'p1', team: 1, type: 'basic_infantry', x: 10 + (i % 15), y: 10 + Math.floor(i / 15),
        hp: 100, maxHp: 100, state: 'idle', attackCooldown: 0, gatherCooldown: 0, facingAngle: 0, carriedResourceAmount: 0
      });
      ids.push(id);
    }
    simCap.processCommand('p1', { type: 'SET_STANCE', unitIds: ids, stance: 'defensive' });
    expect(ids.filter((id) => simCap.units.get(id)!.stance === 'defensive').length).toBe(200);

    // seed=0 distinct from seed=123456789
    const m0 = generateMap('green_frontier', 60, 0, 2);
    const mDef = generateMap('green_frontier', 60, 123456789, 2);
    expect(m0.tiles.every((t, i) => t.terrain === mDef.tiles[i].terrain)).toBe(false);

    // Deterministic IDs & state checksum
    const simA = createSim({ seed: 777 });
    const simB = createSim({ seed: 777 });
    const tcA = Array.from(simA.buildings.values()).find((b) => b.ownerId === 'p1')!;
    const tcB = Array.from(simB.buildings.values()).find((b) => b.ownerId === 'p1')!;
    simA.processCommand('p1', { type: 'TRAIN_UNIT', buildingId: tcA.id, unitType: 'worker' });
    simB.processCommand('p1', { type: 'TRAIN_UNIT', buildingId: tcB.id, unitType: 'worker' });
    expect(tcA.productionQueue[0].id).toBe(tcB.productionQueue[0].id);
    for (let i = 0; i < 40; i++) {
      simA.tick(0.05);
      simB.tick(0.05);
    }
    const hash = (s: SimulationEngine) =>
      crypto.createHash('sha256').update(JSON.stringify(s.getSnapshot())).digest('hex');
    expect(hash(simA)).toBe(hash(simB));

    // cheat defeat (p1 surrenders -> enemy team 2 wins)
    simCap.applyCheat('p1', 'cheat defeat');
    expect(simCap.isGameOver).toBe(true);
    expect(simCap.winnerTeam).toBe(2);
  });

  it('verifies trade cart corners, forestry_axes 20%, spawn .5 coords, stand_ground hold, refugee HP=45, and tough AI aging', () => {
    const sim = createSim({ startingResources: 'high' });
    const p1 = sim.players.get('p1')!;
    const tc1 = Array.from(sim.buildings.values()).find((b) => b.ownerId === 'p1' && b.type === 'town_centre')!;
    sim.buildings.set('m_ext', {
      id: 'm_ext', ownerId: 'p1', team: 1, type: 'market', x: tc1.x + 12, y: tc1.y, width: 3, height: 3,
      hp: 850, maxHp: 850, isConstructed: true, constructionProgress: 100, productionQueue: []
    });
    const gold0 = p1.resources.metal;
    sim.units.set('cart_edge', {
      id: 'cart_edge', ownerId: 'p1', team: 1, type: 'trade_cart', x: tc1.x - 0.1, y: tc1.y - 0.1,
      hp: 100, maxHp: 100, state: 'trading', tradeSourceId: 'm_ext', tradeTargetId: tc1.id,
      tradeGoldYield: 35, carriedResourceAmount: 0, attackCooldown: 0, gatherCooldown: 0, facingAngle: 0
    });
    sim.tick(0.05);
    expect(p1.resources.metal).toBeGreaterThan(gold0);

    // forestry_axes 20% + Veyran 15% = round(10 * 1.15 * 1.2) = 14
    p1.researchedTechs.push('forestry_axes');
    const w = Array.from(sim.units.values()).find((u) => u.ownerId === 'p1' && u.type === 'worker')!;
    const wood0 = p1.resources.wood;
    w.state = 'returning_resources';
    w.carriedResourceType = 'wood';
    w.carriedResourceAmount = 10;
    w.x = tc1.x + 2;
    w.y = tc1.y + 4.2;
    w.path = undefined;
    sim.tick(0.05);
    expect(p1.resources.wood - wood0).toBe(14);

    // Spawn .5 coords
    p1.age = 'Industrial Age';
    const beforeIds = new Set(sim.units.keys());
    sim.processCommand('p1', { type: 'TRAIN_UNIT', buildingId: tc1.id, unitType: 'worker' });
    const spawned = Array.from(sim.units.values()).find((u) => !beforeIds.has(u.id))!;
    expect(Math.abs((spawned.x % 1) - 0.5)).toBeLessThan(0.001);
    expect(Math.abs((spawned.y % 1) - 0.5)).toBeLessThan(0.001);

    // stand_ground holds post under ranged fire
    const sg = {
      id: 'sg_u', ownerId: 'p1', team: 1, type: 'basic_infantry' as const, x: 30, y: 30,
      hp: 110, maxHp: 110, state: 'idle' as const, stance: 'stand_ground' as const, guardX: 30, guardY: 30,
      attackCooldown: 0, gatherCooldown: 0, facingAngle: 0, carriedResourceAmount: 0
    };
    const rAtk = {
      id: 'r_atk', ownerId: 'p2', team: 2, type: 'ranged_infantry' as const, x: 35, y: 30,
      hp: 70, maxHp: 70, state: 'attacking' as const, targetEntityId: 'sg_u',
      attackCooldown: 0, gatherCooldown: 0, facingAngle: 0, carriedResourceAmount: 0
    };
    sim.units.set('sg_u', sg);
    sim.units.set('r_atk', rAtk);
    for (let i = 0; i < 10; i++) sim.tick(0.05);
    expect(sg.x).toBe(30);
    expect(sg.y).toBe(30);

    // Refugee HP === UNIT_DEFINITIONS.worker.hp (45)
    const simR = createSim({ startingResources: 'standard' });
    const p2Tc = Array.from(simR.buildings.values()).find((b) => b.ownerId === 'p2' && b.type === 'town_centre')!;
    simR.buildings.set('p2_house', {
      id: 'p2_house', ownerId: 'p2', team: 2, type: 'house', x: p2Tc.x + 6, y: p2Tc.y, width: 2, height: 2,
      hp: 450, maxHp: 450, isConstructed: true, constructionProgress: 100, productionQueue: []
    });
    simR.units.forEach((u) => {
      if (u.ownerId === 'p2') { u.hp = 0; u.state = 'dead'; }
    });
    for (let k = 0; k < 2; k++) {
      simR.units.set(`p2_surv_${k}`, {
        id: `p2_surv_${k}`, ownerId: 'p2', team: 2, type: 'basic_infantry', x: p2Tc.x + 8 + k, y: p2Tc.y,
        hp: 110, maxHp: 110, state: 'idle', attackCooldown: 0, gatherCooldown: 0, facingAngle: 0, carriedResourceAmount: 0
      });
    }
    simR.buildings.delete(p2Tc.id);
    for (let i = 0; i < 20; i++) simR.tick(0.05);
    const refugee = Array.from(simR.units.values()).find((u) => u.ownerId === 'p2' && u.state !== 'dead' && u.type === 'worker');
    expect(refugee?.hp).toBe(UNIT_DEFINITIONS.worker.hp);

    // Tough AI advances past Founding Age over 2000 ticks
    const simAi = createSim({ mapSize: 120, seed: 42, aiDifficulty: 'tough', startingResources: 'standard' }, [
      { id: 'ai1', name: 'AI1', team: 1, civ: 'Solari Dominion', color: '#2563eb', isAi: true, difficulty: 'tough' },
      { id: 'ai2', name: 'AI2', team: 2, civ: 'Ironvale Kingdom', color: '#dc2626', isAi: true, difficulty: 'tough' }
    ]);
    for (let t = 0; t < 2000; t++) simAi.tick(0.05);
    expect(simAi.players.get('ai1')!.age).not.toBe('Founding Age');
  });

  it('passes 50-map sweep (badNodes=0, dupCoords=0, disconnected=0) and 500u tick perf budget', () => {
    const biomes: MapType[] = ['green_frontier', 'highland_kingdom', 'riverlands', 'desert_oasis', 'black_forest'];
    let badNodes = 0;
    let dupCoords = 0;
    let disconnected = 0;
    for (const biome of biomes) {
      for (let seed = 1; seed <= 10; seed++) {
        const map = generateMap(biome, 160, seed * 1337, 4);
        const pf = new GridPathfinder(160, 160, map.tiles.map((t) => t.walkable));
        const seen = new Set<string>();
        for (const n of map.resourceNodes) {
          const k = `${n.x},${n.y}`;
          if (seen.has(k)) dupCoords++;
          seen.add(k);
          const t = map.tiles[n.y * 160 + n.x];
          if (!t || t.terrain === 'water' || t.terrain === 'mountain') badNodes++;
        }
        for (let i = 0; i < map.startPositions.length; i++) {
          const a = map.startPositions[i];
          const b = map.startPositions[(i + 1) % map.startPositions.length];
          if (pf.findPath(a.x, a.y, b.x, b.y).length === 0) disconnected++;
        }
      }
    }
    expect(badNodes).toBe(0);
    expect(dupCoords).toBe(0);
    expect(disconnected).toBe(0);

    // 500-unit tick benchmark
    const sim = createSim({ mapSize: 200, seed: 101, aiDifficulty: 'standard' });
    for (let i = 0; i < 500; i++) {
      const team = i % 2 === 0 ? 1 : 2;
      sim.units.set(`bench_${i}`, {
        id: `bench_${i}`, ownerId: team === 1 ? 'p1' : 'p2', team,
        type: i % 3 === 0 ? 'basic_infantry' : i % 3 === 1 ? 'ranged_infantry' : 'worker',
        x: 60 + (i % 40) * 1.5, y: 60 + Math.floor(i / 40) * 1.5,
        hp: 100, maxHp: 100, state: 'idle', attackCooldown: 0, gatherCooldown: 0, facingAngle: 0, carriedResourceAmount: 0
      });
    }
    const durations: number[] = [];
    for (let t = 0; t < 40; t++) {
      const t0 = performance.now();
      sim.tick(0.05);
      durations.push(performance.now() - t0);
    }
    durations.sort((a, b) => a - b);
    const p95 = durations[Math.floor(durations.length * 0.95)];
    console.log(`[REGRESSION-PERF] 500u p95=${p95.toFixed(2)}ms`);
    expect(p95).toBeLessThan(25);
  });
});
