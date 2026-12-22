# 08 — Performance & Optimization Report

## 1. Benchmark Disclaimer & Target Hardware

- **User Target Laptop Specs:** Intel Core i5-10300H, NVIDIA GTX 1650 Ti 4 GB, 16 GB RAM, 1920×1080, Windows 11.
- **Actual Measurement Environment:** Local Node.js `v24.22.1` headless CPU simulation benchmarks inside this workspace. **NO client FPS / 1% low / GPU / VRAM / draw-call measurements on the target GTX 1650 Ti laptop were fabricated or claimed.** GPU/browser frame-time metrics are marked `BLOCKED BY ENVIRONMENT` / `REQUIRES PHYSICAL DEVICE TEST` unless reported by the local browser check.

---

## 2. Measured Server / Simulation Benchmarks (Actual Node.js Data)

### A. Tick Duration & Snapshot Size vs Active Unit Count (`200×200` map, 40 ticks each)

| Active Units | Avg Tick (ms) | p95 Tick (ms) | Max Tick (ms) | 50ms Budget Status (20 TPS) | Snapshot Size | 4-Client Outbound @ 20 TPS |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| 10 | 0.22 ms | 0.44 ms | 0.46 ms | PASS | 30.2 KB | 2.36 MB/s |
| 50 | 1.31 ms | 13.45 ms | 15.30 ms | PASS | 45.6 KB | 3.56 MB/s |
| 100 | 5.77 ms | **46.79 ms** | 47.61 ms | **BORDERLINE (94% of budget)** | 63.7 KB | 4.98 MB/s |
| 250 | 12.33 ms | **120.99 ms** | 124.70 ms | **FAIL (2.4× over budget)** | 121.1 KB | 9.46 MB/s |
| 500 | 18.65 ms | **204.86 ms** | 207.14 ms | **FAIL (4.1× over budget)** | 217.3 KB | **16.98 MB/s** |
| 1000 | 23.70 ms | **240.65 ms** | 260.32 ms | **FAIL (4.8× over budget)** | 399.9 KB | **31.24 MB/s** |

*(First run also measured `100` units p95 at **`50.54 ms`** / max `60.12 ms` — crossing the 50 ms real-time tick limit. Note the dramatic p95/avg spike (~10×!) happens every 10–20 ticks when AI & periodic `findPath` recomputations fire simultaneously!)*

### B. Extended Match, Map Init, Pathfinding & Heap Benchmarks

| Benchmark Scenario | Measured Result |
| :--- | :--- |
| `400×400` `riverlands` map init (4 players, 160,000 tiles, 522 resource nodes) | **`139.4 ms`**, initial snapshot `46.0 KB` |
| `280×280` `green_frontier` 4H vs 1AI `game:start` JSON payload | **`4,309,837 bytes` (`4,208.8 KB`) / client** (`16.8 MB` for 4 clients!) |
| `10` infantry attacking walled unreachable target (20 ticks) | **`100.0 ms` (`5.00 ms/tick`)** — `0.5 ms/unit/tick` wasted! |
| `20×` repeated `SimulationEngine` create/destroy (`160×160`) heap delta | **`-5.01 MB`** (GC'd cleanly — server sim itself shows no leak across resets; **GPU/Three.js client leaks severely**, see `BUG-PERF-003`) |
| `19.24 min` 1v1 AI match (`160×160`, `standard`, 23,092 ticks) | `5.76s` wall time, `290` total units (**`238` dead retained!**), **`508.6 KB` snapshot** |
| `14.76 min` 2v2 AI match (`280×280`, `tough`, 17,716 ticks) | `25.0s` wall time, `606` total units (**`320` dead retained!**), **`564.3 KB` snapshot** (`45.1 MB/s` for 4 clients!) |

---

## 3. Performance & Memory Leak Findings

### BUG-PERF-001 — Periodic `findPath` Spike Blows Past 50ms Tick Budget at ≥100 Units
1. **ID:** `BUG-PERF-001` | **Severity:** **P1 — HIGH** | **Status:** `CONFIRMED BY RUNTIME TEST`
2. **Affected Feature:** Simulation Tick Throughput & Pathfinding
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `packages/shared/src/simulation/simulationEngine.ts:1538, 1589, 1660, 1731` (and unreachable attacking/trading units)
5. **Repro:** Run 40 ticks with 100, 250, 500, or 1000 units, or 10 units attacking an unreachable target.
6. **Expected:** Tick p95 `< 25 ms` up to 500 units; unreachable targets fail fast with backoff cooldown.
7. **Actual:** `gathering`/`returning_resources`/`building`/`repairing` workers unconditionally recompute `findPath` every 20 ticks (`% 20 === 0` sync spike!), causing p95 = **`46.8–50.5 ms`** @ 100 units, **`121 ms`** @ 250 units, **`205 ms`** @ 500 units, **`241 ms`** @ 1000 units. Unreachable attackers call `findPath(..., 25000)` every single tick (`5.00 ms/tick` for just 10 units).
8. **Root Cause:** Synchronized modulo `% 20` repathing + zero failed-path backoff + full `25000`-step A* ceiling.
9. **Evidence:** `[AUDIT-PERF]` table above.
10. **Fix:** Re-path only when target moves or path blocks; stagger per-unit repath ticks; add exponential backoff on failed paths; cap per-tick pathfinding budget (e.g., max 8 A* calls/tick via queue) and lower `maxSteps` or use HPA*/flow fields for large armies.
11. **Complexity:** Medium–Large | **Side Effects:** Slight path start delay under 500-unit rush orders (imperceptible).
12. **Regression Test:** Benchmark 500 units + 10 unreachable attackers; assert p95 `< 25 ms`.

---

### BUG-PERF-002 — Massive Uncompressed `game:start` (4.2 MB) & 20 TPS Snapshots (564 KB)
1. **ID:** `BUG-PERF-002` | **Severity:** **P1 — HIGH** | **Status:** `CONFIRMED BY RUNTIME TEST`
2. **Affected Feature:** Network Bandwidth & Render Free-Tier Longevity
3. **Affected Mode:** Multiplayer
4. **Files / Lines:** `apps/server/src/network/socketHandler.ts:260-290`, `packages/shared/src/simulation/simulationEngine.ts:4016-4035`
5. **Repro:** Start 280×280 4H vs 1AI match or run 2v2 AI for 15 min; inspect `JSON.stringify` sizes.
6. **Expected:** `< 200 KB` match start (generate tiles locally from deterministic seed!), `< 10 KB/s` steady-state per client via delta updates + dead-unit pruning + stripping `path`.
7. **Actual:** `game:start` sends `4.21 MB` JSON object array of 78,400 tiles per client (on `400×400`, **~8.6 MB per client!**). Late-game snapshot hits `564.3 KB` (`45.1 MB/s` for 4 clients!).
8. **Root Cause:** Full raw object tile arrays + unfiltered full snapshots at 20 TPS + retained dead units + full `path` arrays.
9. **Evidence:** Runtime tests (`startBytes=4309837`, `snapKB=564.3`).
10. **Fix:** Send only `seed` (or RLE-encoded terrain bytes) at `game:start`; strip `path`; prune dead units; lower snapshot rate to 10 Hz with entity interpolation and delta compression.
11. **Complexity:** Large | **Side Effects:** Requires deterministic `mapGenerator` (`BUG-GP-018`) and minor client interpolation tuning.
12. **Regression Test:** Assert 4-player 280×280 `game:start < 100 KB` and idle snapshot `< 8 KB`.

---

### BUG-PERF-003 — Pervasive Three.js Geometry, Material & Texture Memory Leaks (Zero Disposal)
1. **ID:** `BUG-PERF-003` | **Severity:** **P1 — HIGH** | **Status:** `CONFIRMED BY CODE INSPECTION`
2. **Affected Feature:** GPU/VRAM Lifecycle & Long-Match Stability
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `apps/client/src/rendering/renderer.ts:254-347, 595-600, 822-899, 950-1476, 2166-2548`; `terrainMesh.ts:1503-1549`
5. **Repro:** Inspect `.dispose()` calls across `renderer.ts` and `terrainMesh.ts`.
6. **Expected:** Dispose every ephemeral `BufferGeometry`, `Material`, and `CanvasTexture` on removal and implement `TerrainMesh.dispose()`, `FogOfWar.dispose()`, and `GameRenderer.dispose()`.
7. **Actual:** Only **1** `.dispose()` call exists across 4,340 lines (`renderer.ts:817: this.rallyLine.geometry.dispose()`). Every floating text, scorch decal, skeleton, destruction debris block, arrow, boulder, cannon bolt, fireball, melee slash, smoke puff, spark, health bar, status bar, ghost preview, scaffold replacement, and territory border rebuild leaks GPU memory permanently!
8. **Root Cause:** No disposal helper in `GameRenderer` or `TerrainMesh`.
9. **Evidence:** `Select-String` returned exactly 1 `dispose(` hit across both files.
10. **Fix:** Add `disposeObject3D(obj)` helper called on every `scene.remove(...)`, pool projectile/smoke/spark geometries & materials, and implement `TerrainMesh.dispose()`.
11. **Complexity:** Medium | **Side Effects:** Never dispose shared singleton textures from `proceduralTextures.ts` cache during match reset.
12. **Regression Test:** Check `renderer.info.memory.geometries` / `.textures` stays bounded across 3 match resets and 100 combat bursts.

---

### BUG-PERF-004 — `unitModels.ts` Allocates ~35 Unique `MeshStandardMaterial`s Per Unit Instance
1. **ID:** `BUG-PERF-004` | **Severity:** **P2 — MEDIUM** | **Status:** `CONFIRMED BY CODE INSPECTION`
2. **Affected Feature:** GPU Draw State & Shader Compilation / Memory
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `apps/client/src/rendering/unitModels.ts:18-263`, `apps/client/src/rendering/buildingModels.ts:30-152, 495, 501, 838, 856`
5. **Repro:** Spawn 500 units (`createUnitModel` called 500×).
6. **Expected:** Shared material cache keyed by `(materialName, teamColor)` — ~35 materials total regardless of army size.
7. **Actual:** Every single unit instantiates its own copies of flesh/steel/iron/wood/leather/horse/dragon materials (**~17,500 material objects for 500 units!**), heavily hurting GTX 1650 Ti / browser GC performance and shader cache overhead.
8. **Root Cause:** Materials constructed inline inside `createUnitModel` / `createBuildingModel` instead of module-level cached palette.
9. **Evidence:** `unitModels.ts:18-263`, `buildingModels.ts:30-152`.
10. **Fix:** Cache shared materials once per `teamColor` (and globally for neutral materials like steel/wood/skin/stone).
11. **Complexity:** Medium | **Side Effects:** Must clone only when tinting ghost previews or fading remains!
12. **Regression Test:** Create 100 units of same color; assert `steelMat` reference equality across instances.

---

### BUG-PERF-005 — DOM Event-Listener Leaks (`hud.ts`, `minimap.ts`, `renderer.ts`)
1. **ID:** `BUG-PERF-005` | **Severity:** **P1 — HIGH** | **Status:** `CONFIRMED BY CODE INSPECTION`
2. **Affected Feature:** Event Listener Cleanup & Main-Thread Perf
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `apps/client/src/ui/hud.ts:1876-1883, 3144-3145`, `apps/client/src/rendering/minimap.ts:125-133`, `apps/client/src/rendering/renderer.ts:246`
5. **Repro:** Repeatedly select a Research Hall, toggle Tech Tree modal, or start/end multiple matches.
6. **Expected:** One listener pair with cleanup on teardown (`AbortController` or `dispose()`).
7. **Actual:** Every Research Hall selection and every Tech Tree modal open attaches permanent `window.addEventListener('mousemove' / 'mouseup')` closures retaining detached DOM trees in memory! `Minimap` leaks `window` mouse listeners every match.
8. **Root Cause:** Missing `removeEventListener` / `destroy()`.
9. **Evidence:** Verified verbatim at `hud.ts:1876-1883`, `hud.ts:3144-3145`, `minimap.ts:125-133`.
10. **Fix:** Bind drag handlers with `AbortController` signal aborted on re-render/close/match-end, and add `Minimap.dispose()`.
11. **Complexity:** Small | **Side Effects:** None.
12. **Regression Test:** Open/close Tech Tree 20 times; verify active `window` mouse listeners do not grow.

---

### BUG-PERF-006 — HUD Full DOM Rebuild at 20 TPS & `TerrainMesh` Redundant Vertex Work
1. **ID:** `BUG-PERF-006` | **Severity:** **P2 — MEDIUM** | **Status:** `CONFIRMED BY CODE INSPECTION`
2. **Affected Feature:** Client Frame Time & GC Pressure
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `apps/client/src/main.ts:552, 645`, `apps/client/src/ui/hud.ts:953, 1054`, `apps/client/src/rendering/terrainMesh.ts:171-175, 291, 358`, `apps/client/src/rendering/fogOfWar.ts:162`
5. **Repro:** Select a unit or play on `400×400` map (160,801 vertices).
6. **Expected:** Dirty-check HUD scoreboard/inspector before rebuilding `innerHTML`; cache `getMountainWeight` once per vertex; deduplicate `currVisibleIndices` in `FogOfWar`.
7. **Actual:** `hud.ts` destroys and recreates inspector + scoreboard DOM strings 20 times per second (even when unchanged, resetting CSS hover states & causing GC jitter). `terrainMesh.ts` runs `getMountainWeight` (9 tile lookups) **twice per vertex** (~2.9 million lookups on 400×400!) plus `distToSegment` over `hubNodes`. `fogOfWar.ts:162` pushes duplicate tile indices whenever vision circles overlap.
8. **Root Cause:** Missing dirty checks and index guards.
9. **Evidence:** Verified verbatim at `terrainMesh.ts:291`, `fogOfWar.ts:162`, `hud.ts:953,1054`.
10. **Fix:** Throttle/dirty-check DOM updates to state changes or 4 Hz; cache vertex mountain weight; push to `currVisibleIndices` only with a stamped `Uint32Array` visit tag.
11. **Complexity:** Small–Medium | **Side Effects:** None.
12. **Regression Test:** Profile `FogOfWar.updateVisibility` with 50 overlapping units; confirm `currVisibleIndices.length <= width * height`.

---

### BUG-PERF-007 — `setTimeout` Timers in `renderer.ts` Not Cleared on Match End + `dustMotes` Per-Frame Upload
1. **ID:** `BUG-PERF-007` | **Severity:** **P3 — LOW** | **Status:** `CONFIRMED BY CODE INSPECTION`
2. **Affected Feature:** Visual Effects Lifecycle
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `apps/client/src/rendering/renderer.ts:2328, 2688-2698`
5. **Repro:** Trigger dragon breath attack and immediately call `clearGameScene()`.
6. **Expected:** Pending timeouts canceled so orphan fireball groups aren't added to empty scene.
7. **Actual:** `setTimeout` callbacks still fire 65–130ms later and add meshes to the cleared scene.
8. **Root Cause:** Unmanaged timer handles.
9. **Evidence:** `renderer.ts:2327-2331`.
10. **Fix:** Track effect timers or drive dragon multi-fireball timing inside `render(dt)` using elapsed accumulators.
11. **Complexity:** Small | **Side Effects:** Cleaner pause behavior too.
12. **Regression Test:** Trigger dragon attack, clear scene, wait 200ms, assert `visualProjectiles.length === 0`.

---

## 4. Optimization Priority & Estimated Impact (Evidence-Backed)

| Optimization | Target Bottleneck | Evidence | Expected Impact |
| :--- | :--- | :--- | :--- |
| 1. Prune dead units & strip `path` from snapshots | `BUG-GP-001`, `BUG-PERF-002` | `564 KB` → `< 60 KB` (53–82% dead bloat!) | Massive bandwidth & JSON.stringify savings |
| 2. Send map `seed` instead of 4.2 MB tile array | `BUG-PERF-002` | `4.21 MB/client` on 280×280 | **>98% reduction** in match-start payload |
| 3. Delta / 10 Hz fog-filtered snapshots | `BUG-MP-015`, `BUG-PERF-002` | `45.1 MB/s` @ 4 clients late game | **>90% reduction** in egress bandwidth (critical for Render 5 GB/mo!) |
| 4. Repath staggering + unreachable backoff | `BUG-PERF-001` | p95 `205 ms` @ 500 units, `5 ms/tick` unreachable | Eliminates 10× tick spikes |
| 5. Three.js disposal + shared materials | `BUG-PERF-003`, `BUG-PERF-004` | 1 `dispose()` call; ~35 mats/unit | Fixes GPU/VRAM leak & shader churn |
| 6. Dirty-checked HUD & `FogOfWar` dedupe | `BUG-PERF-006` | 20 Hz full `innerHTML` rebuild | Eliminates UI flicker & GC stalls |
