# 07 — Graphics, Three.js, Camera, Input & UI/UX Audit Report

Note on `THREE.WebGLRenderer: Error creating WebGL context`: During the local browser smoke check of `http://localhost:3000` (with WebGL available), **no WebGL error occurred** and `<canvas id="render-canvas">` initialized cleanly with zero console errors. However, **code inspection confirms** that `GameRenderer` lacks any fallback or context-loss recovery when WebGL IS unavailable on a user's browser/device (`BUG-UI-001`).

---

## 1. Graphics & Three.js Rendering Findings

### BUG-UI-001 — No WebGL Error Handling, Fallback Screen, or Context-Loss Recovery
1. **ID:** `BUG-UI-001` | **Severity:** **P1 — HIGH** | **Status:** `CONFIRMED BY CODE INSPECTION`
2. **Affected Feature:** WebGL Initialization & Recovery
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `apps/client/src/rendering/renderer.ts:213`
5. **Repro:** Open the game on a device/browser with WebGL disabled or trigger `webglcontextlost`.
6. **Expected:** Catch initialization failure and render a clear user-facing banner explaining hardware acceleration/WebGL requirements; handle `webglcontextlost` (`preventDefault`) and `webglcontextrestored`.
7. **Actual:** `new THREE.WebGLRenderer(...)` runs bare with no `try/catch` and zero context-loss listeners, crashing app boot to a blank/broken screen on unsupported environments.
8. **Root Cause:** Missing WebGL capability guard and context event handlers.
9. **Evidence:** `apps/client/src/rendering/renderer.ts:213-221`.
10. **Fix:** Wrap renderer creation in `try/catch`, show a styled fallback modal, and register `webglcontextlost`/`webglcontextrestored` handlers on `canvas`.
11. **Complexity:** Small | **Side Effects:** None.
12. **Regression Test:** Stub throwing `THREE.WebGLRenderer` and assert fallback message renders.

---

### BUG-UI-002 — Fog of War Flat Plane at `y = 0.25` Lets Mountains Poke Through Shroud
1. **ID:** `BUG-UI-002` | **Severity:** **P2 — MEDIUM** | **Status:** `CONFIRMED BY CODE INSPECTION`
2. **Affected Feature:** Fog of War Shroud
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `apps/client/src/rendering/fogOfWar.ts:50-58`
5. **Repro:** Start any map containing mountains (`elevation` 1.4–6.6) in unexplored regions.
6. **Expected:** Unexplored shroud completely conceals mountain summits and silhouettes (`y` above highest peaks or depth-tested / terrain-conforming mesh).
7. **Actual:** Shroud plane sits flat at `y = 0.25` (`:52`), so every mountain, tree canopy, and tall structure pokes up through the black unexplored layer! Also `:125` grants full vision from **unconstructed** friendly building foundations.
8. **Root Cause:** Flat plane geometry ignoring terrain heightfield; missing `b.isConstructed` check.
9. **Evidence:** `apps/client/src/rendering/fogOfWar.ts:52, 125`.
10. **Fix:** Raise/conform fog plane or disable `depthTest` with proper renderOrder (or sample fog texture directly inside terrain + entity shaders), and gate building vision on `b.isConstructed`.
11. **Complexity:** Medium | **Side Effects:** Raising a flat plane creates parallax offset unless shader-projected.
12. **Regression Test:** Verify unexplored mountain tiles are completely occluded visually.

---

### BUG-UI-003 — `clearGameScene()` Leaves Previous Match Remains & Scorch Marks Behind
1. **ID:** `BUG-UI-003` | **Severity:** **P2 — MEDIUM** | **Status:** `CONFIRMED BY CODE INSPECTION`
2. **Affected Feature:** Match Reset / Scene Hygiene
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `apps/client/src/rendering/renderer.ts:254-347`
5. **Repro:** Play a match leaving scorch craters and skeletons, return to menu, start a second match.
6. **Expected:** Scene starts completely clean with zero scars, skeletons, or timers from Match 1.
7. **Actual:** `clearGameScene()` omits `this.groundScars`, `this.battlefieldRemains`, `this.lastDragonBreathTime`, and `this.currentGhostType` reset. Old scars and skeletons remain visible for 45–60s in Match 2!
8. **Root Cause:** Missing loops in `clearGameScene()`.
9. **Evidence:** `apps/client/src/rendering/renderer.ts:254-347`.
10. **Fix:** Remove/dispose `groundScars` and `battlefieldRemains`, clear `lastDragonBreathTime`, reset `currentGhostType = null`.
11. **Complexity:** Small | **Side Effects:** None.
12. **Regression Test:** Spawn scar + skeleton, call `clearGameScene()`, assert both arrays are empty and removed from `scene`.

---

### BUG-UI-004 — Highland Snow Formula Hardcodes `3.6`, Skirt Always Green, Trees Never Hide on Depletion
1. **ID:** `BUG-UI-004` | **Severity:** **P3 — LOW** | **Status:** `CONFIRMED BY CODE INSPECTION`
2. **Affected Feature:** Biome Visual Fidelity & Elevation Alignment
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `apps/client/src/rendering/terrainMesh.ts:321, 481, 725, 1365-1369, 1458, 1503-1549`
5. **Repro:** Inspect Highland Kingdom elevations `2.6–3.6`, Desert Oasis horizon skirt, forest tree heights, resource deposit Y, and territory borders.
6. **Expected:** Snow ramps smoothly from `biomeSnowMinElev` (`2.6`), skirt matches biome, trees/deposits sit at `computeElevationAtPoint` / `getElevationAt`, harvested trees vanish, territory borders use player colors + all 4 edges + terrain height.
7. **Actual:**
   - `:321` computes `(vy - 3.6) / 0.85` (ignoring `biomeSnowMinElev = 2.6`!) — zero snow between 2.6 and 3.6!
   - `:481` horizon skirt is always green `0x22351f` (even on `desert_oasis`).
   - `:725` trees use `t.elevation * 0.85` instead of `computeElevationAtPoint` (`0.12 + microNoise`).
   - `:1458` non-wood resource nodes float at flat `y = 0.35`.
   - `:1365-1369` allocates 5 unused tree geometries/materials every map load.
   - `:1511-1548` territory borders omit north/west outer edges, hardcode `team === 1 ? 0x38bdf8 : 0xef4444`, draw at flat `y = 0.08`, and leak old `LineSegments`.
8. **Root Cause:** Hardcoded constants and omitted height queries.
9. **Evidence:** Verified verbatim lines in `terrainMesh.ts`.
10. **Fix:** Use `biomeSnowMinElev`, biome skirt color, `getElevationAt()`, player colors, full 4-neighbor edge check, and dispose old borders.
11. **Complexity:** Small–Medium | **Side Effects:** None.
12. **Regression Test:** Unit-test Highland snow weight at `vy = 3.0` is `> 0`.

---

### BUG-UI-005 — Static Shadow Frustum Drops Shadows on Large Maps + Flat Overlays & Missing `unitType`
1. **ID:** `BUG-UI-005` | **Severity:** **P3 — LOW** | **Status:** `CONFIRMED BY CODE INSPECTION`
2. **Affected Feature:** Shadows, Visual FX, Raycasting
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `apps/client/src/rendering/renderer.ts:234-237, 381, 410-411, 502-506, 518, 560, 567, 814-815, 889, 1535, 2244`
5. **Repro:** Pan camera to far corner `(350, 350)` on a `400×400` map; kill a `spearman`; resize canvas within non-fullscreen container.
6. **Expected:** Sun shadow frustum follows `cameraController.target`; raycasts use `canvas.getBoundingClientRect()`; `mesh.userData.unitType` set for spearman remains; `cloudShadowMesh`/`rallyLine`/explosion ring conform to terrain height; `animateUnitActions` uses `performance.now()` (not `Date.now()`).
7. **Actual:** Shadow camera stays fixed around `(0, 0)` with `[-140, 140]` (far side of `280–400` maps gets no shadows!). `raycastInteractive`/`raycastGround` use `window.innerWidth/innerHeight` (`:410-411, :440-441`). `mesh.userData.unitType` is never set (`:502-506`), so spearman remains never render. `Date.now()` passed at `:518,560`. `maxRange` hardcoded at `:1535` instead of reading `UNIT_DEFINITIONS`.
8. **Root Cause:** Static initialization and missing `userData` field.
9. **Evidence:** Verified verbatim lines in `renderer.ts`.
10. **Fix:** Center `sunLight` shadow camera on `cameraController.target` (texel-snapped); read `getBoundingClientRect()`; set `group.userData.unitType = unit.type`; unify clock on `performance.now()`; use `getElevationAt()`.
11. **Complexity:** Small–Medium | **Side Effects:** None.
12. **Regression Test:** Verify `unitMeshes.get(id).userData.unitType === 'spearman'`.

---

## 2. Controls, Camera & Lifecycle Findings

### BUG-UI-006 — Control Group Recall (`1..9`), Idle Cycle (`Z`/`.`), Military (`V`), Attack-Move (`A`), Stop (`S`), Pause (`F10`) Unimplemented
1. **ID:** `BUG-UI-006` | **Severity:** **P2 — MEDIUM** | **Status:** `CONFIRMED BY CODE INSPECTION`
2. **Affected Feature:** RTS Keyboard Shortcuts & Controls
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `apps/client/src/controls/inputHandler.ts:363-385`, `apps/client/src/main.ts:649-659`, `apps/client/src/ui/mainMenuView.ts:1349-1416`
5. **Repro:** Press `Ctrl+1` to assign a control group, deselect, press `1`. Press `.`, `V`, `Z`, `F10`.
6. **Expected:** `1..9` recalls assigned control group; `.`/`Z` cycles through idle workers; `V` selects military (excluding `trade_cart`); `F10` toggles pause menu.
7. **Actual:** `inputHandler.ts:378-383` handles `if (e.ctrlKey) assignControlGroup(num)` with **zero `else` recall branch**! `selectNextIdleWorker()` (`main.ts:654`) always picks `idleWorkers[0]` (never cycles). `onSelectAllMilitary` (`main.ts:141`) selects `trade_cart`s! `onAssignWorkersToBuild` (`main.ts:169`) steals ALL living workers across the entire map!
8. **Root Cause:** Missing event branches and incomplete helper logic.
9. **Evidence:** Verified verbatim at `inputHandler.ts:377-383`, `main.ts:141, 169, 654`.
10. **Fix:** Implement `1..9` recall (+ double-tap camera jump), idle cycling index, exclude `trade_cart` from military, pick nearby idle/closest workers for repair, and add pause menu.
11. **Complexity:** Small–Medium | **Side Effects:** Check `WASD` camera conflict with `A`/`S` hotkeys before adding attack-move/stop!
12. **Regression Test:** Assign group 1, clear selection, press `1`, assert group restored.

---

### BUG-UI-007 — `onRematch` Leaks Entire Active Match, `CameraController` Pans Top-Left Immediately & Ignores Modals
1. **ID:** `BUG-UI-007` | **Severity:** **P1 — HIGH** | **Status:** `CONFIRMED BY CODE INSPECTION`
2. **Affected Feature:** Match Teardown & Camera Controls
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `apps/client/src/main.ts:259-262`, `apps/client/src/camera/cameraController.ts:13, 126-132`, `apps/client/src/controls/inputHandler.ts:448-456, 585-600`
5. **Repro:** Finish a match and click "Rematch" — observe old sim interval/music/scene. Start a match without moving mouse — camera pans top-left (`mousePos` defaults to `{0, 0}`).
6. **Expected:** `onRematch` calls `this.endGame()` first; `CameraController` disables edge-pan until first `mousemove` inside canvas, pauses behind modals, and clears stuck keys on `window.blur`; `inputHandler` ignores clicks behind open modals and doesn't send `REPAIR` when right-clicking undamaged friendly barracks/houses.
7. **Actual:** `onRematch` only calls `victoryView.hide(); mainMenu.show();` (`:260-261`) — leaving old sim, socket, music, and meshes running! `mousePos` starts at `{0, 0}` (`cameraController.ts:13`), instantly triggering edge pan top-left. `inputHandler.ts:448-456` fallback allows selecting enemy units; `:596` sends `REPAIR` on undamaged non-camp friendly buildings.
8. **Root Cause:** Missing teardown call and uninitialized pointer state.
9. **Evidence:** Verified verbatim at `main.ts:259-262`, `cameraController.ts:13,126-132`, `inputHandler.ts:448-456,596`.
10. **Fix:** Call `this.endGame()` in `onRematch`; initialize `mousePos` to screen center or wait for `pointerenter`; clear keys on `blur`; check modal-open state in `inputHandler` & `cameraController`.
11. **Complexity:** Small | **Side Effects:** None.
12. **Regression Test:** Click Rematch and verify `networkClient` interval is null and `renderer.unitMeshes.size === 0`.

---

## 3. UI, HUD, Menu & Copy Accuracy Findings

### BUG-UI-008 — Non-Functional / Decorative Controls Across Main Menu & Settings
1. **ID:** `BUG-UI-008` | **Severity:** **P2 — MEDIUM** | **Status:** `CONFIRMED BY CODE INSPECTION` & `CONFIRMED BY RUNTIME TEST` (UI presence)
2. **Affected Feature:** Single-Player Setup & Settings Modal
3. **Affected Mode:** Single-Player & Settings
4. **Files / Lines:** `apps/client/src/ui/mainMenuView.ts:571, 612, 632-642, 1162-1470, 1570-1579`
5. **Repro:** Open SP Skirmish Setup and Settings tabs (`Graphics`, `Audio`, `Game`, `Hotkeys`, `Interface`).
6. **Expected:** Every visible selector/checkbox either changes real runtime state & persists to `localStorage`, or is clearly marked/removed.
7. **Actual:**
   - **SP Skirmish:** `Game Mode` (`:571`), `Population` (`:612`), and all 6 checkboxes (`Lock Teams`, `Team Together`, `Team Positions`, `Allow Cheats`, `Turbo Mode`, `Sudden Death` `:632-642`) have **zero IDs or listeners**.
   - **Settings Tabs:** `Graphics`, `Game`, and `Interface` tabs are **100% decorative** (zero listeners/persistence). `Audio` checkboxes (combat horns, vocals, ambient birds) have no listeners, and volume sliders reset visually to `50`/`30` instead of reading `soundManager` saved values.
   - **Hotkeys Tab:** Static non-editable table + fake `#btn-reset-hotkeys` (`:1570-1579`) that only flashes `"✓ Defaults Restored"` for 1.5s.
8. **Root Cause:** Visual-first mockup controls never connected to simulation/renderer/storage.
9. **Evidence:** Verified code reads + browser smoke test screenshots (`step_8_shot_1.png`, `step_10_shot_1.png`, `step_12_shot_1.png`, `step_12_shot_2.png`, `step_12_shot_3.png`).
10. **Fix:** Wire high-impact controls (edge-pan toggle, shadow toggle, pixel-ratio quality, population cap, audio sliders synced from `localStorage`) and remove/mark unimplemented decorative options.
11. **Complexity:** Medium | **Side Effects:** None.
12. **Regression Test:** Change SFX slider to `80%`, reopen Settings, assert slider initializes at `80`.

---

### BUG-UI-009 — Non-Functional HUD Buttons, Wrong Unit Costs, Wrong Portraits, Fake Worker Counts & Duplicate Hotkey `E`
1. **ID:** `BUG-UI-009` | **Severity:** **P2 — MEDIUM** | **Status:** `CONFIRMED BY CODE INSPECTION`
2. **Affected Feature:** In-Game HUD Command Matrix & Inspector
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `apps/client/src/ui/hud.ts:261-263, 321, 697-704, 745, 762-808, 885-893, 944-951, 1035-1039, 1414-1428, 1533, 1614-1615, 1760-1791`, `apps/client/src/ui/victoryView.ts:33, 119`
5. **Repro:** Inspect command buttons, Market, unit portraits, worker allocation badges, quick strip, and Victory screen.
6. **Expected:** Accurate costs derived from `UNIT_DEFINITIONS`/`BUILDING_DEFINITIONS`, distinct hotkeys, real portraits, accurate worker task counts, functional quick buttons, consistent score between HUD and Victory screen.
7. **Actual:**
   - **Dead/toast-only buttons:** `#quick-btn-formation` (`:321` — `renderMilitaryTacticsMatrix()` is unreachable dead code!), `#aoe3-btn-stance` (`:697`), `#aoe3-btn-delete` (`:701`), `alertBtn` (`:780` — zero click handler!), `pingBtn` (`:805` — local toast only), Imperial Shipments badges (`:263`, `:745`).
   - **Wrong cost labels:** Academy `120W 60S` (actual `140W 70S 30G`, `:1533`); Dragon `250F 250G` (actual `150F 40W 120G 60Kn`, `:1760,1791`); Infantry `60F 20G` (actual `60F 25W 10G`); Spearman `50F 20W` (actual `50F 40W 5G`); Archer `40W 30G` (actual `40F 60W 15G`); Knight `80F 70G` (actual `80F 30W 60G`); Catapult `150W 100S` (actual `140W 50S 90G`); Royal Guard `120F 120G` (actual `120F 40W 120G 20Kn`).
   - **Duplicate hotkey:** Market `Buy Food` (`:1614`) and `Buy Wood` (`:1615`) both use hotkey `E`.
   - **Broken portraits (`:1035-1039`):** Checks `'swordsman'`, `'archer'`, `'knight'`, `'catapult'` instead of `'basic_infantry'`, `'ranged_infantry'`, `'cavalry'`, `'siege_unit'` — all fall back to `'⚔️'`.
   - **Wrong worker counts (`:885-893`):** Counts `u.carriedResourceType` (misses freshly assigned workers) and includes dead workers!
   - **Score mismatch:** HUD computes custom formula counting dead units (`:944-951`); `victoryView.ts:119` shows `player.stats.score` (always **`100`** because sim never updates it!).
   - **Optimistic mutation (`:1740-1748`):** Subtracts age-up resources & pushes queue locally before server ack.
8. **Root Cause:** Hardcoded display strings instead of reading shared constants and state.
9. **Evidence:** Verified verbatim at every line cited above.
10. **Fix:** Format all costs from `UNIT_DEFINITIONS`/`BUILDING_DEFINITIONS`, map real `UnitType` portraits, wire `tactics_matrix`/`delete`/`defend`/`ping`, compute `player.stats.score` inside `SimulationEngine`, assign unique Market hotkeys (`E`/`R`/`T`/`A`/`S`/`D`).
11. **Complexity:** Medium | **Side Effects:** None.
12. **Regression Test:** Unit-test cost formatter matches `UNIT_DEFINITIONS`, and `player.stats.score > 100` after building/gathering.

---

### BUG-UI-010 — Minor UI Copy Mismatch & Missing `AudioContext`/`localStorage` Error Guards
1. **ID:** `BUG-UI-010` | **Severity:** **P3 — LOW** | **Status:** `CONFIRMED BY RUNTIME TEST` (copy mismatch) / `CONFIRMED BY CODE INSPECTION` (audio guards)
2. **Affected Feature:** Join LAN Copy & Audio Robustness
3. **Affected Mode:** All
4. **Files / Lines:** `apps/client/src/ui/mainMenuView.ts:969`, `apps/client/src/audio/soundManager.ts`
5. **Repro:** Open Join LAN modal when no rooms exist; read empty-state instruction. Also inspect `soundManager.ts` for `try/catch` / `NaN` guards.
6. **Expected:** Copy matches exact Main Menu button text (`"Host LAN Game"`). Audio init/storage wrapped in `try/catch`.
7. **Actual:** Empty state says `"Host Local LAN Game"` while button reads `"Host LAN Game"`. `soundManager.ts` lacks `try/catch` around `AudioContext` / `localStorage` and `NaN` volume clamping.
8. **Root Cause:** Text drift and missing defensive guards.
9. **Evidence:** Browser smoke test (`step_6_shot_1.png`) + `mainMenuView.ts:969`.
10. **Fix:** Align copy to `"Host LAN Game"`; wrap `AudioContext`/`localStorage` safely.
11. **Complexity:** Small | **Side Effects:** None.
12. **Regression Test:** Verify `soundManager` handles throwing `localStorage` gracefully.

---

## 4. Responsive Layout Verification (`http://localhost:3000`, Local Browser Smoke Test)

| Resolution | Main Menu Overlap / Clipping | Status | Evidence |
| :---: | :--- | :---: | :--- |
| `1366×768` | None (centered card `x=463`, 6 buttons 440px wide) | **PASS** | `step_4_shot_1.png` |
| `1920×1080` | None (centered card `x=740`, clean spacing) | **PASS** | `step_4_shot_2.png` |
| `2560×1440` | None (centered card `x=1060`, clean spacing) | **PASS** | `step_4_shot_3.png` |
| In-Game HUD @ `1366×768` / `1920×1080` | Not inspected live inside browser subagent (read-only smoke test stopped at lobby) | `NOT TESTED` | Code review only |
| Browser Zoom (125% / 150%) | Not tested | `NOT TESTED` | — |
