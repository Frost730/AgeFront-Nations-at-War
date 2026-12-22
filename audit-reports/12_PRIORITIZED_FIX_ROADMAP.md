# 12 — Prioritized Repair Roadmap (Stages 1–12)

Each stage lists exact target files, dependencies, and verification tests. No production code was modified during this audit.

---

### Stage 1 — Critical Crashes & Startup Safety
- **Fixes:** `BUG-MP-016`, `BUG-UI-001`, `BUG-DEP-004`, `BUG-DEP-001`, `BUG-DEP-002`
- **Files:** `apps/server/src/network/socketHandler.ts`, `apps/server/src/index.ts`, `apps/server/package.json`, `apps/client/src/rendering/renderer.ts`
- **Actions:** Wrap `tick()`/`getSnapshot()` in `try/catch`; add `SIGTERM`/`SIGINT` cleanup; add `/health` + `/api/*` 404; align `@types/express` to `^4.17.21`; wrap `THREE.WebGLRenderer` in `try/catch` + context-loss handlers + fallback UI.
- **Dependencies:** None.
- **Verification:** Fault-injection tick test; `GET /health` JSON 200; simulated WebGL failure shows fallback screen.

### Stage 2 — LAN Connectivity & Lobby Security/UX (Highest User Priority)
- **Fixes:** `BUG-MP-001` (**P0**), `BUG-MP-002` (**P0**), `BUG-MP-003` (**P0**), `BUG-MP-004`, `BUG-MP-005`, `BUG-MP-006`, `BUG-MP-007`, `BUG-MP-008`, `BUG-MP-009`, `BUG-MP-010`, `BUG-MP-011`, `BUG-MP-012`, `BUG-MP-013`, `BUG-MP-014`, `BUG-DEP-003`
- **Files:** `apps/server/src/network/socketHandler.ts`, `apps/server/src/lobby/lobbyManager.ts`, `apps/server/src/utils/ipHelper.ts`, `apps/server/src/index.ts`, `apps/client/src/networking/networkClient.ts`, `apps/client/src/ui/mainMenuView.ts`, `apps/client/src/ui/lobbyView.ts`, `apps/client/index.html`
- **Actions:** Bind `playerId` on `socket.data` inside `lobby:approveJoin`; enforce cap/in-game/approval on `lobby:join`; token-based reconnect (no name-collision hijack); restore `#join-address`/`#btn-manual-join` UI; wire Socket.IO error/disconnect/reconnect banners; stop leaked `tickInterval` & add host migration; guard double `startGame` & in-game lobby mutations; unique 8-color palette; strip `pendingRequests` from guest broadcasts; rank physical NICs in `ipHelper`; strict IPv4 regex origin check; fix `RENDER_EXTERNAL_HOSTNAME` room URL; self-host fonts for true offline LAN; fix `LobbyView` host fallback & add missing selectors.
- **Dependencies:** Stage 1.
- **Verification:** Extend `tests/lan_approval.test.ts` (approved guest executes `MOVE`/`BUILD`/`TRAIN`); run 2-device physical LAN test (Wi-Fi, Ethernet, mixed, offline, firewall).

### Stage 3 — Multiplayer Synchronization & Determinism
- **Fixes:** `BUG-MP-015`, `BUG-MP-017`, `BUG-GP-001`, `BUG-GP-015`, `BUG-GP-018`
- **Files:** `packages/shared/src/simulation/simulationEngine.ts`, `packages/shared/src/simulation/mapGenerator.ts`, `apps/server/src/network/socketHandler.ts`, `apps/client/src/main.ts`
- **Actions:** Prune dead units immediately after `UNIT_DIED`; replace `Date.now()`/`Math.random()` in sim with monotonic counters & seeded `PRNG`; fix `seed=0` collision; send deterministic `seed` instead of 4.2 MB tile array; strip `path`, filter snapshots by team fog-of-war, redact opponent private economy, move to 10 Hz + delta/interpolation; record commands inside sim for `.afr` replay export.
- **Dependencies:** Stage 2.
- **Verification:** Two identical `SimulationEngine` runs yield identical SHA-256 checksum over 1,000 ticks; 4P 280×280 `game:start < 100 KB` & snapshot `< 10 KB/s` per client.

### Stage 4 — Cooperative Gameplay
- **Fixes:** `BUG-GP-003`, `BUG-GP-020` + Co-op comms
- **Files:** `packages/shared/src/simulation/simulationEngine.ts`, `apps/server/src/network/socketHandler.ts`, `apps/client/src/ui/chatConsole.ts`, `apps/client/src/ui/hud.ts`, `apps/client/src/rendering/minimap.ts`
- **Actions:** Fix `sharedTeamEconomy` 4× duplication; block self/defeated `TRANSFER_RESOURCES`; add Socket.IO team/all chat relay and real minimap signal pings (`pingBtn`).
- **Dependencies:** Stage 2–3.
- **Verification:** 4-player co-op deposit of 15 wood yields exactly 15 total; chat message and ping propagate to teammates only.

### Stage 5 — Core Gameplay Mechanics (Economy, Buildings, Combat, Victory)
- **Fixes:** `BUG-GP-002`, `BUG-GP-004`, `BUG-GP-005`, `BUG-GP-006`, `BUG-GP-007`, `BUG-GP-008`, `BUG-GP-009`, `BUG-GP-010`, `BUG-GP-011`, `BUG-GP-012`, `BUG-GP-016`, `BUG-GP-019`, `BUG-GP-021`, `BUG-GP-022`
- **Files:** `packages/shared/src/simulation/simulationEngine.ts`, `packages/shared/src/constants/units.ts`, `apps/client/src/ui/hud.ts`
- **Actions:** Strict server-side market rate table (no `knowledge`, no arbitrage); flip depleted forest tiles to `'grass'`; scale foundation HP from `10% → 100%`; set `territoryDirty = true` on build completion + sync deltas; gate `maxPopulation` loss on `isConstructed` & refund 100% incl. `knowledge`/`tech`/`age`; validate `RESEARCH_TECH` building type & align `TRAIN_UNIT` `producedAt`; implement `territorial` & `technology` victories; keep rebuilding TC players alive & exclude `trade_cart` from combat; fix `stand_ground` bypass; fix `trade_cart` AABB corner distance; extract `getOwnedUnits(..., 200)` helper; validate building overlaps; add `enemiesDefeated` on tower kills; fix cheat bugs.
- **Dependencies:** Stage 3.
- **Verification:** All repro assertions in `tests/audit_verification.test.ts` inverted to assert bugs are fixed!

### Stage 6 — Pathfinding, Movement & Map Placement
- **Fixes:** `BUG-GP-014`, `BUG-GP-017`, `BUG-PERF-001`
- **Files:** `packages/shared/src/simulation/mapGenerator.ts`, `packages/shared/src/simulation/pathfinding.ts`, `packages/shared/src/simulation/simulationEngine.ts`
- **Actions:** Guard `createNode` bounds/terrain/occupancy; remove double `+0.5` in `spawnTrainedUnit`; eliminate unconditional `% 20` repathing; stagger repaths & add failed-path backoff for unreachable targets; add per-tick A* budget queue.
- **Dependencies:** Stage 5.
- **Verification:** 50-map sweep yields `badNodes === 0, dupCoords === 0`; 500-unit tick benchmark p95 `< 25 ms`.

### Stage 7 — Enemy AI Intelligence & Fairness
- **Fixes:** `BUG-AI-001`, `BUG-AI-002`, `BUG-AI-003`, `BUG-AI-004`, `BUG-AI-005`, `BUG-AI-006`, `BUG-AI-007`
- **Files:** `packages/shared/src/simulation/simulationEngine.ts`
- **Actions:** Fix redundant `isSavingForAge` + reserve lock so AI actually advances past Founding Age under pressure; fix `diffTier` checks (`'hard'`) & inverted wave timers; fix retreat deadlock; use `UNIT_DEFINITIONS`/`BUILDING_DEFINITIONS` `canAfford` helper; fix refugee HP to `45` (document any catch-up grant); add `quarry`, `market`, `trade_cart`; add per-AI discovered-entity memory (remove map-hack).
- **Dependencies:** Stage 5–6.
- **Verification:** 2v2 `tough` Riverlands AI match advances past Founding Age within 400s; AI respects fog in stealth test.

### Stage 8 — Economy & Civilization Progression Polish
- **Fixes:** `BUG-GP-013`
- **Files:** `packages/shared/src/simulation/simulationEngine.ts`, `packages/shared/src/constants/civilizations.ts`, `packages/shared/src/constants/technologies.ts`
- **Actions:** Apply `buildingHpMultiplier`, Ironvale infantry bonus, Veyran cheaper camps, Nambara +3 vision, server-side `cartography` +2 vision; read tech bonuses directly from `TECHNOLOGIES[id].effects`.
- **Dependencies:** Stage 5.
- **Verification:** Unit tests verifying every civ trait and tech effect matches description 1:1.

### Stage 9 — Performance & GPU Memory Optimization
- **Fixes:** `BUG-PERF-003`, `BUG-PERF-004`, `BUG-PERF-005`, `BUG-PERF-006`, `BUG-PERF-007`
- **Files:** `apps/client/src/rendering/renderer.ts`, `terrainMesh.ts`, `unitModels.ts`, `buildingModels.ts`, `fogOfWar.ts`, `minimap.ts`, `apps/client/src/ui/hud.ts`
- **Actions:** Implement `disposeObject3D`, `TerrainMesh.dispose()`, `FogOfWar.dispose()`, `Minimap.dispose()`, `AbortController` drag listeners; pool projectiles/smoke/sparks; cache shared unit/building materials; dirty-check HUD DOM updates (4 Hz / on-change); cache vertex `getMountainWeight`; deduplicate `FogOfWar.currVisibleIndices`; cancel dragon `setTimeout`s.
- **Dependencies:** Stage 3, 5.
- **Verification:** `renderer.info.memory` stable across 5 match resets; GTX 1650 Ti profiling on target laptop.

### Stage 10 — Graphics, Camera, Input & UI/UX
- **Fixes:** `BUG-UI-002`, `BUG-UI-003`, `BUG-UI-004`, `BUG-UI-005`, `BUG-UI-006`, `BUG-UI-007`, `BUG-UI-008`, `BUG-UI-009`, `BUG-UI-010`, `BUG-DEP-005`
- **Files:** `fogOfWar.ts`, `terrainMesh.ts`, `renderer.ts`, `cameraController.ts`, `inputHandler.ts`, `hud.ts`, `mainMenuView.ts`, `victoryView.ts`, `soundManager.ts`, `main.ts`, `README.md`
- **Actions:** Fix fog shroud occlusion over mountains; clear `groundScars`/`battlefieldRemains` on reset; fix Highland snow `2.6`, biome skirt, tree elevation/depletion hiding, territory player colors + 4 edges; shadow camera follows camera target; `canvas.getBoundingClientRect()` raycast; call `endGame()` in `onRematch`; fix `CameraController` initial `mousePos` & `blur`; implement `1..9` recall, idle cycling, exclude `trade_cart` from military; replace fake costs/portraits/armor/score in HUD; wire `tactics_matrix`, `delete`, `defend`, pause menu; sync Settings sliders from `localStorage` & remove/wire decorative controls; update `README.md`.
- **Dependencies:** Stage 9.
- **Verification:** Browser E2E checks across `1366×768`, `1920×1080`, `2560×1440` + live in-game HUD verification.

### Stage 11 — Optional High-Value Missing Features
- **Scope:** From `09_MISSING_FEATURES_REPORT.md` — attack-move (`A`), patrol/guard/stop (`S`), shift-queued waypoints, double-click unit selection, save/load/autosave, teammate status widget, wall drag-placement, optional naval gameplay.
- **Dependencies:** Stages 1–10 stable.

### Stage 12 — Final Regression, Typecheck & Extended Soak Testing
- **Fixes:** `BUG-DEP-006`
- **Files:** `tsconfig.test.json`, `tests/*.test.ts`
- **Actions:** Add typechecking across `tests/`; fix stale literals (`'highland_plains'`, `'continental'`, `'Eldori Dominion'`); convert audit repros into permanent passing regression tests; execute full **30-min 4-player co-op LAN physical-device soak test** and target laptop FPS profiling (1920×1080, GTX 1650 Ti).
- **Dependencies:** Stages 1–10.
