# 04 — Real-Time Synchronization & Determinism Report

## 1. Authoritative State Ownership

- **Server owns authoritative simulation state** in multiplayer (`apps/server/src/network/socketHandler.ts:285-297`).
- Every 50ms (20 TPS), the server executes `currentRoom.simulation.tick(0.05)` and broadcasts the full serialized `ServerSnapshot` via `io.to(currentRoom.roomCode).emit('game:snapshot', snapshot)`.
- **No client-side prediction or rollback** is used, meaning state divergence from competing physics does **not** occur on connected clients — EXCEPT:
  1. **Optimistic Client UI Mutations:** `hud.ts:1740-1748` pushes an age-up item and deducts resources locally before server ack, and `inputHandler.ts:507,518,535,545` mutates `bldg.rallyPoint` locally; `main.ts:114-135` plays SFX before server ack. If the server rejects a command, clients briefly see incorrect queue/resources/rally/audio until the next snapshot.
  2. **Unsynced Clocks & Visuals:** Match timer (`main.ts:461,551`) uses local `performance.now()` rather than `snapshot.tick * 0.05`, and diurnal day/night cycle (`renderer.ts:2710-2712`) uses local `performance.now()`.
  3. **Non-Deterministic `SimulationEngine`:** Replay determinism (`MatchReplayRecorder`/`MatchReplayPlayer`) fails because `SimulationEngine` uses `Date.now()` and `Math.random()`.

---

## 2. Synchronization Findings

### BUG-MP-015 — Unfiltered Full-Snapshot Broadcast Leaks Private Data & Exhausts Bandwidth
1. **Unique Bug ID:** `BUG-MP-015`
2. **Bug Title:** Server broadcasts entire `ServerSnapshot` (all enemies' private resources/techs/stats, dead units, full `path` arrays) at 20 TPS to every client
3. **Severity:** **P1 — HIGH**
4. **Affected Feature:** Snapshot Broadcasting / Anti-Cheat / Bandwidth
5. **Affected Game Mode:** Multiplayer
6. **Relevant File Paths:** `packages/shared/src/simulation/simulationEngine.ts`, `apps/server/src/network/socketHandler.ts`
7. **Relevant Function Names & Line Numbers:** `SimulationEngine.getSnapshot` (`:4016-4035`), `socketHandler.ts:289-290`
8. **Reproduction Steps:** Start a 4H vs 1AI 280×280 match via Socket.IO; inspect serialized `game:start` and `game:snapshot` payloads received by any client.
9. **Expected Behaviour:** Filter snapshots per-team (hide unspotted enemy units, mask enemy private resources/techs/queues), omit dead units and raw `path` arrays, and send delta updates (or gzip/binary at 10 Hz + interpolation).
10. **Actual Behaviour:**
    - `game:start` (280×280 map, 4H vs 1AI): **`4,309,837 bytes` (`4,208.8 KB`) per client** = **`16.8 MB` burst for 4 players**.
    - Opening `game:snapshot` (280×280, 4H vs 1AI): **`36.6 KB` / snapshot** → **`2.80 MB/s` outbound** for 4 clients at 20 TPS.
    - `500` units benchmark snapshot: **`217.3 KB` / snapshot** → **`17.4 MB/s` outbound** for 4 clients at 20 TPS.
    - `1000` units benchmark snapshot: **`399.9 KB` / snapshot** → **`31.2 MB/s` outbound** for 4 clients at 20 TPS.
    - `19.24 min` AI vs AI (52 living + 238 dead units): **`508.6 KB` / snapshot** → **`40.7 MB/s` outbound** for 4 clients at 20 TPS!
    - Every client also receives every enemy's exact `resources`, `researchedTechs`, `productionQueue`, and hidden unit coordinates (trivial maphack via DevTools).
11. **Root Cause:** Single room-wide `io.to(roomCode).emit('game:snapshot', snapshot)` with zero per-player projection, delta encoding, or dead-unit pruning.
12. **Supporting Evidence:** Runtime tests `tests/audit_verification.test.ts` + 19.24-min AI match output (`snapKB: 508.6`).
13. **Recommended Solution:** Strip `path`, prune dead units, send map tiles as compact RLE/Uint8Array (or seed + deterministic generation!), emit per-team fog-filtered snapshots at 10 Hz with delta compression & client-side interpolation, and redact opponent `resources`/`productionQueue`.
14. **Estimated Implementation Complexity:** Large
15. **Potential Side Effects:** Update `FogOfWar` and `hud.ts` scoreboard to work cleanly with fog-filtered/masked enemy fields.
16. **Regression Test Recommendation:** Assert Client A's snapshot never contains hidden Team 2 units or Team 2's resource totals, and payload stays `< 10 KB/s` per idle client.
17. **Verification Status:** `CONFIRMED BY RUNTIME TEST`

---

### BUG-MP-016 — Uncaught Exception in 20 TPS `setInterval` Loop Crashes Entire Node Server
1. **Unique Bug ID:** `BUG-MP-016`
2. **Bug Title:** `currentRoom.simulation.tick(0.05)` and `getSnapshot()` run inside `setInterval` without `try/catch`
3. **Severity:** **P1 — HIGH**
4. **Affected Feature:** Server Crash Immunity
5. **Affected Game Mode:** Multiplayer
6. **Relevant File Paths:** `apps/server/src/network/socketHandler.ts`
7. **Relevant Function Names & Line Numbers:** `lobby:startGame` tick interval (`:285-297`)
8. **Reproduction Steps:** Any runtime exception inside `SimulationEngine.tick()` or `getSnapshot()` terminates the Node.js process and kills ALL rooms on the server.
9. **Expected Behaviour:** Wrap tick + snapshot emission in `try/catch`, log error, pause/abort only the affected room cleanly.
10. **Actual Behaviour:** `processCommand` has a `try/catch` (`:306-310`), but `tick()` (`:288`) and `getSnapshot()` (`:289`) do not. Also no `process.on('unhandledRejection')` or `SIGTERM`/`SIGINT` graceful shutdown exists in `apps/server/src/index.ts`.
11. **Root Cause:** Omitted exception boundary around server simulation tick.
12. **Supporting Evidence:** `apps/server/src/network/socketHandler.ts:285-297`.
13. **Recommended Solution:** Wrap interval body in `try/catch`; on fatal error emit `lobby:error`, stop interval, and preserve other rooms. Add `SIGTERM` handler closing HTTP + Socket.IO gracefully.
14. **Estimated Implementation Complexity:** Small
15. **Potential Side Effects:** None.
16. **Regression Test Recommendation:** Mock throwing `tick()` and verify server stays alive and notifies room.
17. **Verification Status:** `CONFIRMED BY CODE INSPECTION`

---

### BUG-MP-017 — Non-Determinism in `SimulationEngine` (`Date.now()` & `Math.random()`)
1. **Unique Bug ID:** `BUG-MP-017`
2. **Bug Title:** `SimulationEngine` uses `Date.now()` and `Math.random()`, breaking deterministic checksums and replay reproducibility
3. **Severity:** **P1 — HIGH**
4. **Affected Feature:** Determinism / Replay / Sync Verification
5. **Affected Game Mode:** Single-Player & Multiplayer & Replays
6. **Relevant File Paths:** `packages/shared/src/simulation/simulationEngine.ts`
7. **Relevant Function Names & Line Numbers:** Queue ID (`:897`), auto-explore target picks (`:2392, 2429, 2437, 2444, 2445`)
8. **Reproduction Steps:** Instantiate two `SimulationEngine` objects with identical `seed: 777`, players, and issue `TRAIN_UNIT` `worker` on tick 0. Compare `tc.productionQueue[0].id`.
9. **Expected Behaviour:** Identical seed + identical commands produce bit-identical state and IDs.
10. **Actual Behaviour:** `prod_1797943448138_q03z` vs `prod_1797943448138_zd71` — immediate state divergence! Auto-explore picks also diverge via `Math.random()`.
11. **Root Cause:** Simulation uses wall-clock `Date.now()` and unseeded `Math.random()` instead of monotonic counters and `this.prng`.
12. **Supporting Evidence:** Runtime test output: `[AUDIT] Queue item ID deterministic across identical sims: false prod_1797943448138_q03z prod_1797943448138_zd71`.
13. **Recommended Solution:** Replace `Date.now()` with monotonic `this.prodIdCounter++` and route all simulation randomness through a seeded `PRNG` instance owned by `SimulationEngine`.
14. **Estimated Implementation Complexity:** Small
15. **Potential Side Effects:** None.
16. **Regression Test Recommendation:** Run two identical engines for 500 ticks with scripted commands; assert identical SHA-256 state checksum.
17. **Verification Status:** `CONFIRMED BY RUNTIME TEST`

---

## 3. Synchronization Coverage Checklist

| System | Owner | Sync Mechanism | Status / Risk |
| :--- | :--- | :--- | :--- |
| Simulation tick & time | Server (`currentTick`) | Included in `game:snapshot` | HUD timer uses local `performance.now()` instead of `tick * 0.05` (drifts on lag/suspend) |
| Map generation & seed | Server | Full `mapTiles` sent in `game:start` (4.2 MB!) | Wastes bandwidth; seed `0` collides with `123456789` |
| Resources & deposits | Server | Full array in every snapshot | `TRADE_COMMODITY` & `sharedTeamEconomy` exploits affect authoritative state |
| Units (pos, HP, owner, dead) | Server | Full array incl. dead units & `path` | Dead units never deleted (`238` zombies in 19-min match) |
| Buildings & construction | Server | Full array incl. full `productionQueue` | Foundation HP drops `45→3` on tick 1; territory not marked dirty |
| Combat & damage | Server | Events in `snapshot.events` | Events emitted once; lost packet/reconnect misses visual/SFX only |
| AI decisions | Server only | Executed once inside server `tick()` | Good — clients do NOT execute duplicate AI! |
| Territory ownership | Server (calc) | **NOT included in `game:snapshot`!** | Client `terrainMesh.updateTerritoryBorders` never receives dynamic updates! |
| Diplomacy / Victory | Server | `GAME_OVER` / `PLAYER_DEFEATED` events | Only conquest/elimination fires; `territorial`/`technology` ignored |
| Camera, selection, fog | Client-local | Excluded by design | Correct separation |

## 4. Network Stability & Latency Tests

| Condition | Result | Verification Status |
| :--- | :--- | :--- |
| Normal loopback Socket.IO | `game:start` + 20 TPS snapshots delivered | `CONFIRMED BY RUNTIME TEST` |
| Simulated 100 ms command delay | `cmd->next snapshot elapsed=102.8ms` (server processes next tick cleanly) | `CONFIRMED BY RUNTIME TEST` |
| 50 / 200 / 500 ms latency, jitter, packet loss | Not injected with real OS traffic shaper (`tc`/Clumsy unavailable in shell) | `BLOCKED BY ENVIRONMENT` |
| Browser refresh mid-match | No `reconnectToken` persistence; drops player permanently after 60s | `CONFIRMED BY CODE INSPECTION` |
| Tab suspension / window minimization | Server keeps ticking; browser reconnects/catches up on latest full snapshot, HUD clock drifts if `elapsedSec` runs | `NOT TESTED` (code inspection only) |
| Server restart mid-match | All rooms live solely in RAM `Map` (`lobbyManager.ts:62`); instant loss of all active matches | `CONFIRMED BY CODE INSPECTION` |
