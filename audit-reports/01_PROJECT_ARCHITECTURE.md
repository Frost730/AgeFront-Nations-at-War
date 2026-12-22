# 01 — Project Architecture Analysis

**Project:** Agefront: Nations at War  
**Audited Commit:** `d59402e` (`fix: remove square block and pillar meshes from mountain tops`)  
**Workspace:** `c:\Users\user\OneDrive\Desktop\vibe_project\AGEFRONT NATIONS AT WAR`  
**Audit Mode:** Read-only code inspection + local dev-only runtime verification (zero production edits)

---

## 1. Repository & Monorepo Topology

Npm workspaces monorepo (`package.json:9-12`) with three packages and one Vitest test directory:

| Workspace | Path | Role | Key Runtime Dependencies | Build Output |
| :--- | :--- | :--- | :--- | :--- |
| `@agefront/shared` | `packages/shared/` | Authoritative deterministic-intended RTS simulation engine, map generator, A* pathfinder, spatial grid, constants, replay system, types, XSS sanitizer | TypeScript | `packages/shared/dist/` (`tsc`) |
| `@agefront/client` | `apps/client/` | Three.js WebGL 3D frontend, isometric camera, marquee/raycast input, procedural canvas textures, Web Audio synthesizer, AoE III-inspired DOM HUD, menus, Socket.IO client & offline SP runner | `three`, `socket.io-client` | `apps/client/dist/` (`tsc && vite build`) |
| `@agefront/server` | `apps/server/` | Express static asset server, `/api/info`, `/api/rooms`, Socket.IO multiplayer server, lobby/room manager, authoritative 20 TPS tick loop | `express@^4.21.2`, `cors@^2.8.5`, `socket.io@^4.8.1`, `@types/express@^5.0.0` (mismatch!) | `apps/server/dist/` (`tsc`) |
| Automated Tests | `tests/` | 12 Vitest test files (95 passing tests) + dev-only `tests/audit_verification.test.ts` (16 passing audit repros) | `vitest@^5.0.3`, `socket.io-client` | Not typechecked by `npm run build` |

### Runtime & Tooling Versions
- **Configured engine (`package.json:6-8`, `render.yaml:10-11`, `.node-version`, `.nvmrc`):** Node `22.23.4` (`>=22.23.4`).
- **Local audit host environment:** Node `v24.22.1`, npm `11.19.1`, Windows PowerShell 5.1.
- **Documentation mismatch:** `README.md:150` claims Node.js `v18.0.0`+; `README.md:132,242` claims `52` tests (actual: `95`).

---

## 2. Networking & Simulation Ownership Architecture

Agefront uses a **client-server authoritative state-snapshot architecture** (NOT lockstep):

```mermaid
flowchart LR
  subgraph Client["@agefront/client (Browser)"]
    UI["DOM Menus / HUD / LobbyView"]
    IH["InputHandler & SelectionManager"]
    NC["NetworkClient"]
    SP["Local SimulationEngine (SP Only)"]
    REN["GameRenderer (Three.js) + Minimap + FogOfWar"]
  end
  subgraph Server["@agefront/server (Node.js)"]
    EXP["Express HTTP (:3000 local / :10000 Render)"]
    SH["SocketHandler (Socket.IO)"]
    LM["LobbyManager (Map<roomCode, Room>)"]
    SIM["Authoritative SimulationEngine (20 TPS)"]
  end
  UI --> NC
  IH --> NC
  NC -- "SP: direct processCommand()" --> SP
  SP -- "20 TPS full snapshot" --> REN
  NC -- "MP: Socket.IO game:command" --> SH
  SH --> LM
  LM --> SIM
  SIM -- "20 TPS full snapshot (unfiltered)" --> SH
  SH -- "io.to(roomCode).emit('game:snapshot')" --> NC
  NC --> REN
  EXP --> UI
```

- **Single-Player Mode:** `NetworkClient.startSinglePlayer` (`apps/client/src/networking/networkClient.ts:175-291`) instantiates `SimulationEngine` inside the browser tab and runs `setInterval(..., 50)` (20 TPS), emitting full `ServerSnapshot` objects locally to `GameClient.handleGameSnapshot`.
- **Multiplayer / LAN Mode:** `apps/server/src/network/socketHandler.ts:285-297` runs one authoritative `SimulationEngine` per `Room` on a `setInterval(..., 50)` loop (20 TPS). Clients transmit `CommandPayload` events via `game:command`, and the server broadcasts the **entire unfiltered `ServerSnapshot`** to every socket in `roomCode`.
- **Key Architectural Distinction:** There is **no** WebRTC peer-to-peer mesh, **no** UDP/mDNS LAN broadcast discovery, **no** delta compression, **no** interest management / fog-of-war snapshot filtering, and **no** client-side prediction or reconciliation.

---

## 3. Source File Inventory & Sizes

### Shared Simulation (`packages/shared/src/`)
- `index.ts` — barrel exports
- `types/game.ts` (178 lines) — `MapType`, `UnitType`, `BuildingType`, `AgeName`, `CivName`, `GameSettings`, `UnitData`, `BuildingData`, `ResourceNodeData`, `PlayerState`, `VictoryConditionType`, `CommandPayload`
- `types/network.ts` (140 lines) — `ClientToServerEvents`, `ServerToClientEvents`, `LobbyState`, `ServerSnapshot`, `ActiveRoomSummary`, `RoomJoinRequest`
- `constants/civilizations.ts` (60 lines) — 4 civilizations
- `constants/units.ts` (226 lines) — 10 unit types (`worker`, `scout`, `basic_infantry`, `spearman`, `ranged_infantry`, `cavalry`, `siege_unit`, `advanced_unit`, `dragon`, `trade_cart`)
- `constants/buildings.ts` (261 lines) — 16 building types
- `constants/technologies.ts` (242 lines) — 16 technologies + 4 age advancement tiers
- `simulation/mapGenerator.ts` (603 lines) — `PRNG`, `generateMap()` across 5 biomes
- `simulation/pathfinding.ts` (397 lines) — `MinBinaryHeap`, `GridPathfinder` (A* with string-pulling smoothing and ranged standoff helper)
- `simulation/spatialGrid.ts` (121 lines) — spatial hash grid for proximity queries
- `simulation/replaySystem.ts` (151 lines) — `MatchReplayRecorder` and `MatchReplayPlayer`
- `simulation/simulationEngine.ts` (4,221 lines) — monolithic engine handling commands, movement, combat, gathering, construction, repair, production queues, trading, territory, exploration, AI (lines 2820–3802), victory conditions, snapshots, and cheats
- `utils/sanitize.ts` (29 lines) — `escapeHtml`, `sanitizeText`

### Server (`apps/server/src/`)
- `index.ts` (150 lines) — Express app, origin validator, CSP/security headers, `/api/info`, `/api/rooms`, static dist serving, Socket.IO bootstrap
- `lobby/lobbyManager.ts` (359 lines) — `Room`, `validateGameSettings`, `LobbyManager` (max 50 rooms, 8-player intended cap, approval queue, 60s grace timer)
- `network/socketHandler.ts` (323 lines) — `SocketRateLimiter` and all `lobby:*` / `game:*` socket handlers
- `utils/ipHelper.ts` (16 lines) — returns first non-internal IPv4 address via `os.networkInterfaces()`

### Client (`apps/client/src/`)
- `main.ts` (765 lines) — `GameClient` orchestrator, render/snapshot loop, menu/lobby/HUD/victory/chat callbacks, replay hooks
- `networking/networkClient.ts` (317 lines) — Socket.IO wrapper + SP simulation runner
- `camera/cameraController.ts` (161 lines) — isometric camera pan/zoom/edge-pan/clamp
- `controls/selectionManager.ts` (63 lines) — selection set + control groups map
- `controls/inputHandler.ts` (684 lines) — mouse drag marquee, single-click raycast, right-click orders, placement ghost, keyboard shortcuts
- `rendering/renderer.ts` (2,790 lines) — `GameRenderer` (Three.js scene, lighting, diurnal cycle, entities, skeletal animations, projectiles, explosions, debris, scorch, cloud shadows, dust motes)
- `rendering/terrainMesh.ts` (1,550 lines) — biome heightfield, vertex coloring, `onBeforeCompile` rock shader decoupling, continuous water/caustics/foam, instanced biome trees, resource deposits, territory borders
- `rendering/proceduralTextures.ts` (1,018 lines) — cached 512×512 procedural `CanvasTexture` generators
- `rendering/buildingModels.ts` (1,356 lines) — procedural 3D meshes for all 16 buildings + scaffolding
- `rendering/unitModels.ts` (2,769 lines) — articulated procedural 3D meshes for all 10 unit types
- `rendering/fogOfWar.ts` (181 lines) — 2D canvas-backed fog grid (`0`/`1`/`2`) overlaid as a flat plane at `y = 0.25`
- `rendering/minimap.ts` (222 lines) — 190×190 circular offscreen-buffered minimap + frustum trapezoid
- `audio/soundManager.ts` (785 lines) — procedural Web Audio SFX & ambient music
- `ui/mainMenuView.ts` (1,611 lines) — title screen, SP skirmish setup, Host/Join LAN modals, How To Play, Replay modal, Settings modal
- `ui/lobbyView.ts` (387 lines) — LAN War Room lobby
- `ui/hud.ts` (3,195 lines) — AoE III-styled top bar, worker pills, scoreboard, objectives, command matrix, entity inspector, Tech Tree Codex, Age Advancement modal
- `ui/chatConsole.ts` (315 lines) — Enter-triggered chat/cheat console (note: cheats disabled in MP; chat not networked across MP clients — local only!)
- `ui/victoryView.ts` (201 lines) — Victory/Defeat summary + replay download + rematch

---

## 4. Architectural Risks & Structural Smells

1. **Monolithic Files:** `simulationEngine.ts` (4,221 lines), `hud.ts` (3,195 lines), `renderer.ts` (2,790 lines), and `unitModels.ts` (2,769 lines) concentrate unrelated concerns (economy, combat, AI, cheats, rendering, DOM generation, event binding), making regressions easy to miss.
2. **Closure-State Desync on Server (`socketHandler.ts:52`):** `currentPlayerId` lives as a mutable closure variable inside each `io.on('connection')` callback rather than on `socket.data` or resolved via `room.players.find(p => p.socketId === socket.id)`. This directly caused the **P0** approved-guest command-drop bug (`BUG-MP-001`).
3. **Dual Client/Server State Truth Gaps:** `hud.ts` and `inputHandler.ts` mutate `player.resources`, `bldg.productionQueue`, and `bldg.rallyPoint` optimistically before server acknowledgment, while `hud.ts` also hardcodes unit costs/armor/vision instead of deriving them from `@agefront/shared` constants.
4. **Zero Resource Disposal Architecture:** Neither `TerrainMesh`, `GameRenderer`, `FogOfWar`, nor `Minimap` implements a `dispose()` teardown lifecycle, leaking Three.js geometries, materials, canvas textures, `setTimeout` timers, and `window` event listeners.
5. **No Typecheck on `tests/`:** `npm run build` compiles `shared`, `client`, and `server` only. As a result, invalid enum values (`mapType: 'continental'`, `mapType: 'highland_plains'`, `civ: 'Eldori Dominion'`) persist inside `tests/large_map_performance.test.ts:19` and `tests/simulation.test.ts:469`.
6. **Build Dependency Mismatch:** `apps/server/package.json:15,18` pairs `@types/express: ^5.0.0` with `express: ^4.21.2` (Express 4 runtime with Express 5 types).
7. **Unverified Circular Dependencies:** No circular imports detected in the reviewed module graph (`shared` → none; `server` → `shared`; `client` → `shared`). `build` completes cleanly with `tsc && vite build`.
8. **Bundle Size:** Vite production build outputs `dist/assets/three-DdqvAyPW.js` (`518.11 kB` / `130.62 kB` gzip), `dist/assets/index-B5COHe1R.js` (`534.30 kB` / `128.79 kB` gzip), `dist/assets/vendor-DKZIMiAD.js` (`41.70 kB` / `13.06 kB` gzip).

---

## 5. Build & Static Scan Summary

- `cmd.exe /c "npm run build"`: **PASS** (15s; `shared`, `client`, and `server` compile with exit code 0).
- `cmd.exe /c "npm test"`: **PASS** (12/12 files, **95/95 tests**, 5.01s).
- `TODO` / `FIXME` / `HACK` comments in `apps/*` and `packages/*`: **0 hits**.
- Hardcoded `localhost` / `127.0.0.1` / `onrender.com` references in `src/`: only `apps/server/src/utils/ipHelper.ts:15` fallback `return '127.0.0.1';`.
- `dispose(` calls in `renderer.ts` + `terrainMesh.ts`: **1 hit total** (`renderer.ts:817`).
- `this.units.delete` in `simulationEngine.ts`: **0 hits**.
- `buildingHpMultiplier` in `simulationEngine.ts`: **0 hits**.
- `cartography` in `simulationEngine.ts`: **0 hits**.
- `replayRecorder.recordCommand` in `main.ts`: **0 hits**.
