# 05 — Gameplay Bug Report (Economy, Buildings, Combat, Progression, Maps & Replay)

Every finding below includes all 17 required audit fields and exact verified line numbers against commit `d59402e`.

---

### BUG-GP-001 — Dead Units Never Deleted From `SimulationEngine.units` or Snapshots
1. **ID:** `BUG-GP-001` | **Severity:** **P1 — HIGH** | **Status:** `CONFIRMED BY RUNTIME TEST`
2. **Affected Feature:** Entity Lifecycle / Memory & Network Scalability
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `packages/shared/src/simulation/simulationEngine.ts` (`this.units.delete`: **0 hits**; `:3981`, `:4022`)
5. **Repro:** Kill any unit (set `hp = 0; state = 'dead'`), advance 100 ticks, inspect `sim.units` and `sim.getSnapshot().units`.
6. **Expected:** Dead units pruned from `this.units` after emitting `UNIT_DIED` (or short corpse TTL).
7. **Actual:** Dead units persist permanently in `this.units` and every 20-TPS snapshot. In the 19.24-min 1v1 AI test, **238/290 (82.1%)** units were dead; in the 14.76-min 2v2 AI test, **320/606 (52.8%)** units were dead (`snapKB: 564.3 KB`).
8. **Root Cause:** No `this.units.delete(unit.id)` call anywhere in `SimulationEngine`.
9. **Evidence:** Runtime tests `tests/audit_verification.test.ts` + 19.24-min / 14.76-min AI matches.
10. **Fix:** Delete dead units immediately after emitting `UNIT_DIED` (renderer already spawns `battlefieldRemains` on disappearance at `renderer.ts:565-573`).
11. **Complexity:** Small | **Side Effects:** Verify `hud.ts` scoreboard/worker counts don't rely on dead units (they shouldn't!).
12. **Regression Test:** Kill 100 units, tick 5 times, assert `sim.units.size` excludes dead units and snapshot shrinks.

---

### BUG-GP-002 — Infinite Resource Exploit via Market `TRADE_COMMODITY` (and Buying `knowledge`)
1. **ID:** `BUG-GP-002` | **Severity:** **P1 — HIGH** | **Status:** `CONFIRMED BY RUNTIME TEST`
2. **Affected Feature:** Commercial Market Exchange
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `packages/shared/src/simulation/simulationEngine.ts:487-508`
5. **Repro:** Own a constructed Market, start with `70 wood, 0 food`. Repeatedly trade `70 wood → 100 food`, then `70 food → 100 wood`. Also trade `70 wood → 100 knowledge`.
6. **Expected:** Strict market exchange rates where selling always yields `< 100%` value (preventing arbitrage loops) and `knowledge` is non-tradeable (or strictly priced).
7. **Actual:** Line 501 only validates `if (cmd.sellAmount < cmd.buyAmount * 0.7) return false;`. After 10 round-trips starting from `70 wood, 0 food`, player has **`370 wood, 300 food`**. Trading `70 wood → 100 knowledge` also succeeds.
8. **Root Cause:** Inverted exchange ratio check (`0.7` instead of `>= 1.2` server-side table lookup).
9. **Evidence:** Runtime test output: `[AUDIT] After 10 round-trip trades starting with 70 wood -> wood: 370 food: 300`.
10. **Fix:** Enforce server-side discrete market rate table (matching/stricter than UI ratios), reject `buyResource === sellResource`, and forbid `knowledge` trades.
11. **Complexity:** Small | **Side Effects:** Update tests expecting custom arbitrary ratios.
12. **Regression Test:** Assert `70 wood -> 100 food` and `buyResource: 'knowledge'` return `false`.

---

### BUG-GP-003 — `sharedTeamEconomy` Duplicates Resources by Team Size (4× Inflation)
1. **ID:** `BUG-GP-003` | **Severity:** **P1 — HIGH** | **Status:** `CONFIRMED BY RUNTIME TEST`
2. **Affected Feature:** Cooperative Shared Economy
3. **Affected Mode:** Co-op / Team Games (`sharedTeamEconomy: true`)
4. **Files / Lines:** `packages/shared/src/simulation/simulationEngine.ts:1623-1630`
5. **Repro:** Create 4 players on Team 1 with `sharedTeamEconomy: true`. Have one worker deposit `15 wood`.
6. **Expected:** Either pool into one shared team treasury OR split `totalAdded / teamSize` across teammates (total = `15`).
7. **Actual:** Adds full `15 wood` to the gatherer AND full `15 wood` to each of the 3 teammates (`60 wood` total!).
8. **Root Cause:** Loop copies `totalAdded` instead of pooling or dividing.
9. **Evidence:** Runtime test output: `[AUDIT] sharedTeamEconomy deposit of 15 wood added across 4 teammates: 60`.
10. **Fix:** Implement true shared team treasury object or divide `totalAdded` evenly (with remainder to gatherer).
11. **Complexity:** Small–Medium | **Side Effects:** Rebalance co-op HUD display if using a single treasury.
12. **Regression Test:** 4 teammates depositing `15 wood` increases team sum by exactly `15`.

---

### BUG-GP-004 — Depleted Forest Tiles Never Change Terrain & Respawn Infinite 1,500-Wood Nodes
1. **ID:** `BUG-GP-004` | **Severity:** **P1 — HIGH** | **Status:** `CONFIRMED BY RUNTIME TEST`
2. **Affected Feature:** Dynamic Wood Harvesting
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `packages/shared/src/simulation/simulationEngine.ts:630, 1576-1582, 2542`
5. **Repro:** Gather a dynamic `res_wood_x_y` node down to `amount = 0`, then issue `GATHER` on `res_wood_x_y` again.
6. **Expected:** Depleted forest tile becomes `'grass'` (and instanced tree mesh hidden client-side) so wood cannot respawn infinitely.
7. **Actual:** Node is deleted and walkability set `true`, but `tile.terrain` remains `'forest'`. Subsequent `GATHER` commands recreate a fresh `1500`-wood node on the same tile! Also `parseInt` on non-strict IDs like `res_wood_10abc_20` allows malformed aliases on the same tile.
8. **Root Cause:** Depletion branch never mutates `this.mapData.tiles[y*w + x].terrain = 'grass'`.
9. **Evidence:** Runtime test output: `[AUDIT] Forest tile terrain after depletion: forest node exists: false` followed by `GATHER` recreating `amount === 1500` (passed assertion).
10. **Fix:** Change `tile.terrain = 'grass'` on wood depletion, track cleared tree tiles for client `TerrainMesh` updates, and validate `res_wood_(\d+)_(\d+)$` strictly with regex.
11. **Complexity:** Small–Medium | **Side Effects:** Client `TerrainMesh` needs a rebuild/instance-hide hook for cleared trees.
12. **Regression Test:** Deplete wood tile, assert `terrain === 'grass'` and re-`GATHER` returns `false`.

---

### BUG-GP-005 — Foundation HP Collapses From 45 to 3 on First Construction Tick
1. **ID:** `BUG-GP-005` | **Severity:** **P1 — HIGH** | **Status:** `CONFIRMED BY RUNTIME TEST`
2. **Affected Feature:** Building Construction
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `packages/shared/src/simulation/simulationEngine.ts:756, 1694`
5. **Repro:** Place a House (`maxHp: 450`, initial `hp: 45` = 10%). Advance 1 tick with a worker building it.
6. **Expected:** HP increases smoothly from `10%` (`45`) toward `100%` (`450`) as progress goes `0 → 100%`.
7. **Actual:** Line 1694 overwrites `bldg.hp = Math.min(bldg.maxHp, Math.floor((bldg.constructionProgress / 100) * bldg.maxHp))`, dropping HP from `45` → **`3`** (`progress: 0.833%`) on tick 1! Foundations become 1-shot killable.
8. **Root Cause:** Linear formula ignores the 10% starting HP base (should be `Math.max(bldg.hp, ...)` or `0.10 + 0.90 * progress/100`).
9. **Evidence:** Runtime test output: `House HP on placement: 45`, `House HP after 1 construction tick: 3 progress: 0.8333333333333335`.
10. **Fix:** Scale HP as `Math.floor((0.1 + 0.9 * progress / 100) * bldg.maxHp)` and never decrease current HP on construction ticks (so damaged foundations keep damage).
11. **Complexity:** Small | **Side Effects:** None.
12. **Regression Test:** Assert `house.hp >= 45` after 1 construction tick.

---

### BUG-GP-006 — Territory Never Expands When New Buildings Finish Construction
1. **ID:** `BUG-GP-006` | **Severity:** **P1 — HIGH** | **Status:** `CONFIRMED BY RUNTIME TEST`
2. **Affected Feature:** Territory Borders & Expansion
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `packages/shared/src/simulation/simulationEngine.ts:55, 1696-1716, 2299, 2454-2456`
5. **Repro:** Construct a Watchtower 25 tiles away from your TC. Check `tile.territoryTeam` under the completed Watchtower.
6. **Expected:** `territoryDirty = true` triggers recalculation, claiming a 10-tile radius around the Watchtower.
7. **Actual:** `territoryDirty = true` is set ONLY in `destroyBuilding` (`:2299`), never on construction completion! Tile stays `undefined`. Furthermore, `mapTiles`/territory changes are **never broadcast** in `game:snapshot`!
8. **Root Cause:** Missing `this.territoryDirty = true;` in completion branch + missing territory delta in snapshot.
9. **Evidence:** Runtime test (`tests/audit_verification.test.ts` passed `expect(afterTeam).toBeUndefined()`).
10. **Fix:** Set `this.territoryDirty = true` when any building completes and emit changed territory cells to clients.
11. **Complexity:** Small–Medium | **Side Effects:** Triggers `updateTerritoryBorders` redraws on client (needs disposal fix in `terrainMesh.ts`).
12. **Regression Test:** Build far watchtower, complete it, assert tile `territoryTeam === 1`.

---

### BUG-GP-007 — Unfinished House Destruction Permanently Removes `maxPopulation` & Queue Refunds Omit Knowledge/Tech/Age
1. **ID:** `BUG-GP-007` | **Severity:** **P1 — HIGH** | **Status:** `CONFIRMED BY RUNTIME TEST`
2. **Affected Feature:** Building Destruction & Refund Invariant
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `packages/shared/src/simulation/simulationEngine.ts:2278-2294`
5. **Repro:** (A) Place a house (never completed) and destroy it. (B) Queue a War Dragon (`60 knowledge`) or a Tech/Age in a TC, then destroy the TC.
6. **Expected:** Only subtract `def.populationProvided` if `bldg.isConstructed`. Refund 100% of ALL resources (including `knowledge`) for queued units, techs, and ages.
7. **Actual:** (A) `maxPopulation` drops by `5` even though construction never finished (`100%` never granted it!). (B) `Knowledge refunded after TC with queued dragon destroyed: 0 (expected 60)`; `tech` and `age` queue entries are skipped completely.
8. **Root Cause:** Destruction handler lacks `if (bldg.isConstructed)` check and only refunds food/wood/stone/metal for `item.category === 'unit'`.
9. **Evidence:** Runtime test output: `Knowledge refunded after TC with queued dragon destroyed: 0 (expected 60)` and `maxPopulation` drop verified.
10. **Fix:** Gate `maxPopulation -= def.populationProvided` on `bldg.isConstructed`, and share the exact 100% refund helper from `CANCEL_PRODUCTION`.
11. **Complexity:** Small | **Side Effects:** None.
12. **Regression Test:** Destroy unfinished house (maxPop unchanged); destroy TC with queued dragon + age (all 5 resources refunded).

---

### BUG-GP-008 — `RESEARCH_TECH` Allowed Inside Any Building; `TRAIN_UNIT` Mismatches `producedAt`
1. **ID:** `BUG-GP-008` | **Severity:** **P1 — HIGH** | **Status:** `CONFIRMED BY RUNTIME TEST`
2. **Affected Feature:** Production & Research Validation
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `packages/shared/src/simulation/simulationEngine.ts:834-935`, `packages/shared/src/constants/units.ts:168,190`, `apps/client/src/ui/hud.ts:1759,1768`
5. **Repro:** Issue `RESEARCH_TECH` targeting an owned `house` (or `wall`). Issue `TRAIN_UNIT` for `dragon` at `town_centre` or `advanced_unit` at `barracks`.
6. **Expected:** Reject `RESEARCH_TECH` unless `bldg.type === 'research_hall'`. Align `TRAIN_UNIT` building allow-list with `UNIT_DEFINITIONS[unitType].producedAt` (or explicitly update `units.ts` docs if TC/Barracks are intended).
7. **Actual:** `RESEARCH_TECH` succeeds inside a `house` (`true`); `TRAIN_UNIT` allows `dragon` at `town_centre` (`true`) contradicting `units.ts:190` (`producedAt: 'fort'`).
8. **Root Cause:** Server checks ownership/constructed state only, omitting building-type validation.
9. **Evidence:** Runtime test output: `RESEARCH_TECH allowed inside House: true`, `TRAIN_UNIT dragon allowed at Town Centre: true`.
10. **Fix:** Require `bldg.type === 'research_hall'` for `RESEARCH_TECH`; enforce `bldg.type === udef.producedAt` (or define `producedAt: BuildingType[]`).
11. **Complexity:** Small | **Side Effects:** Update `hud.ts:1759,1768` and `ai_difficulty_and_dragons.test.ts` if TC dragon training is removed.
12. **Regression Test:** Assert `RESEARCH_TECH` on `house` returns `false`.

---

### BUG-GP-009 — `territorial` and `technology` Victory Conditions Completely Ignored
1. **ID:** `BUG-GP-009` | **Severity:** **P1 — HIGH** | **Status:** `CONFIRMED BY RUNTIME TEST`
2. **Affected Feature:** Victory Conditions
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `packages/shared/src/simulation/simulationEngine.ts:3934-4013`
5. **Repro:** Start match with `victoryCondition: 'technology'`, advance to `Industrial Age`, unlock all 16 techs, tick 30 times.
6. **Expected:** Victory triggers for Team 1 with Technology Victory reason; `territorial` checks territory % threshold held.
7. **Actual:** `checkVictoryConditions` never reads `this.settings.victoryCondition` — only conquest/elimination logic runs.
8. **Root Cause:** Unimplemented victory condition branches.
9. **Evidence:** Runtime test output: `technology victory triggered after Industrial Age + all techs: false`.
10. **Fix:** Implement `technology` (e.g., all 16 techs + Industrial Age) and `territorial` (e.g., >=70% map territory held for timer) inside `checkVictoryConditions`.
11. **Complexity:** Medium | **Side Effects:** Requires `BUG-GP-006` territory updates to function properly.
12. **Regression Test:** Assert both `technology` and `territorial` end the match appropriately.

---

### BUG-GP-010 — Player Actively Rebuilding Town Centre With Workers Prematurely Defeated
1. **ID:** `BUG-GP-010` | **Severity:** **P1 — HIGH** | **Status:** `CONFIRMED BY RUNTIME TEST`
2. **Affected Feature:** Elimination / Defeat Logic
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `packages/shared/src/simulation/simulationEngine.ts:3950, 3958-3963`
5. **Repro:** Destroy `p2`'s TC while `p2` has 3+ living workers AND an unfinished rebuilding `town_centre` foundation. Tick 30 times.
6. **Expected:** Player stays alive while workers can finish rebuilding a TC foundation (or military buildings remain).
7. **Actual:** Line 3945 requires `b.isConstructed`, and line 3960 checks `!hasTC && !hasMilitaryBldg && combatUnits.length <= 1`, immediately wiping out the rebuilding player (`isDefeated: true, isGameOver: true`). Meanwhile line 3950 counts `0`-damage `trade_cart`s as `combatUnits`.
8. **Root Cause:** Unconstructed TCs excluded from survival check and `trade_cart` not excluded from combat count.
9. **Evidence:** Runtime test output: `[AUDIT] Player rebuilding TC with workers marked defeated: true isGameOver: true`.
10. **Fix:** Treat `hasWorkers && hasAnyTcFoundation` as alive in `conquest`, and exclude `trade_cart` from `combatUnits`.
11. **Complexity:** Small | **Side Effects:** None.
12. **Regression Test:** Verify player with 3 workers + unfinished TC survives until workers/foundation are destroyed.

---

### BUG-GP-011 — `stand_ground` Stance Bypassed on Receiving Attack Damage
1. **ID:** `BUG-GP-011` | **Severity:** **P1 — HIGH** | **Status:** `CONFIRMED BY RUNTIME TEST`
2. **Affected Feature:** Military Stances & Retaliation
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `packages/shared/src/simulation/simulationEngine.ts:1269-1330, 1916-1957`
5. **Repro:** Set melee infantry at `(30, 30)` to `stand_ground`. Attack it with a ranged archer at `(35, 30)`. Tick 10 times.
6. **Expected:** `stand_ground` unit stays planted at `(30, 30)` and only attacks targets within its own weapon range.
7. **Actual:** Unit switches to `state: 'attacking'`, targets `r_atk`, and chases it across the map (`pos: 31.52, 30.14`). Building auto-aggro fallback and retaliation scan bypass `stand_ground` (and also pull explicitly `moving` units within 25–30 tiles).
8. **Root Cause:** Retaliation handler ignores `unit.stance === 'stand_ground'` and explicit `moving` commands.
9. **Evidence:** Runtime test output: `[AUDIT-EXTRA] stand_ground unit after ranged hit -> state: attacking targetEntityId: r_atk pos: 31.52 30.14`.
10. **Fix:** Gate retaliation and building-scan aggro on `stance !== 'stand_ground'` (unless target within `attackRange`) and do not override explicit `moving` orders.
11. **Complexity:** Small | **Side Effects:** None.
12. **Regression Test:** Hit `stand_ground` unit from range 5; assert position remains `(30, 30)`.

---

### BUG-GP-012 — `trade_cart` Fails to Complete Trade at 4×4 Town Centre Corners
1. **ID:** `BUG-GP-012` | **Severity:** **P1 — HIGH** | **Status:** `CONFIRMED BY RUNTIME TEST`
2. **Affected Feature:** Trade Caravans Gold Economy
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `packages/shared/src/simulation/simulationEngine.ts:1368`
5. **Repro:** Place a `trade_cart` adjacent to a 4×4 TC corner (`tc.x - 0.1, tc.y - 0.1`, distance `2.97` from TC center). Tick simulation.
6. **Expected:** Trade completes whenever cart reaches the perimeter of the 4×4 TC.
7. **Actual:** Hardcoded center-distance check `<= 2.2` rejects arrival (diagonal corner of a 4×4 building is `sqrt(2^2+2^2) = 2.83`!).
8. **Root Cause:** Uses fixed center radius `2.2` instead of edge-to-point distance.
9. **Evidence:** Runtime test output: `[AUDIT-EXTRA] trade_cart at TC corner (dist= 2.97 ) completed trade: false`.
10. **Fix:** Compute distance to clamped building AABB (`Math.hypot(x - clampX, y - clampY) <= 1.8`).
11. **Complexity:** Small | **Side Effects:** None.
12. **Regression Test:** Place cart at all 4 TC corners and assert trade completes.

---

### BUG-GP-013 — Missing Civilization Bonuses & Tech Description Mismatches
1. **ID:** `BUG-GP-013` | **Severity:** **P2 — MEDIUM** | **Status:** `CONFIRMED BY RUNTIME TEST` (`Ironvale` HP, `forestry_axes`) / `CONFIRMED BY CODE INSPECTION` (others)
2. **Affected Feature:** Civilization Identity & Tech Balance
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `packages/shared/src/constants/civilizations.ts:25,45-47,57-58`, `technologies.ts:70,81,92,103,194`, `simulationEngine.ts:1247,1511,1615-1617,2336,2355`, `fogOfWar.ts:110`
5. **Repro:** Spawn Ironvale TC (`maxHp = 2400`, not `3120`). Deposit 10 wood as Veyran (`1.15x`) with `forestry_axes` (text says `20%` → expected `14`, actual `15` = `30%`).
6. **Expected:** Implemented multipliers match displayed tooltips and civ traits.
7. **Actual:**
   - **Ironvale Kingdom:** `+30% Building HP` NOT applied (`buildingHpMultiplier`: 0 hits in `simulationEngine.ts`!); `"Stronger Infantry"` NOT implemented; undocumented `-5%` speed penalty hits workers too (`:1247`).
   - **Veyran Confederacy:** `"Cheaper Economic Camps"` NOT implemented.
   - **Nambara Alliance:** `"+3 Extra Vision Range"` NOT implemented; `+20%` speed hits workers & siege too (`:1247`).
   - **`cartography`:** `+2` vision only applied client-side in `fogOfWar.ts:110`, NOT server-side (`0` hits in `simulationEngine.ts`).
   - **`forestry_axes`:** Says `+20%`, applies `+30%` (`:1615`).
   - **`crop_rotation`:** Says `+25%` farms only, applies `+30%` all food (`:1616`).
   - **`deep_shaft_mining`:** Says `+25%`, applies `+30%` (`:1617`).
   - **`logistics_caravans`:** Says `+5` carry, applies `+10` (`15 → 25`, `:1511`).
8. **Root Cause:** Hardcoded numbers in `simulationEngine.ts` drifted from `constants/*.ts`.
9. **Evidence:** Runtime output: `Ironvale TC maxHp: 2400 expected with +30%: 3120`, `forestry_axes deposit (10 wood, Veyran 1.15x): 15 (expected 14 @ 20%, actual 15 @ 30%)`.
10. **Fix:** Read bonuses directly from `TECHNOLOGIES[id].effects` and `CIVILIZATIONS[civ]` in `simulationEngine.ts`.
11. **Complexity:** Small–Medium | **Side Effects:** Minor balance shifts to match documented values.
12. **Regression Test:** Unit-test each civ bonus and each economic/vision tech against `constants/*.ts`.

---

### BUG-GP-014 — 693 Resource Nodes Overlap Water/Mountain & 34 Duplicate Coords Across 50 Seeds
1. **ID:** `BUG-GP-014` | **Severity:** **P2 — MEDIUM** | **Status:** `CONFIRMED BY RUNTIME TEST`
2. **Affected Feature:** Procedural Map Resource Placement
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `packages/shared/src/simulation/mapGenerator.ts:458-529`
5. **Repro:** Run `generateMap(biome, 160, seed * 1337, 4)` across 10 seeds × 5 biomes (50 maps).
6. **Expected:** Zero resource nodes placed on `'water'` or `'mountain'` tiles, and zero duplicate `(x, y)` coordinates.
7. **Actual:** Across 50 maps: **`693` resource nodes** sit on water/mountain tiles (`desert_oasis: 208`, `highland_kingdom: 191`, `green_frontier: 140`, `black_forest: 96`, `riverlands: 58`) and **`34` duplicate coordinates**. `createNode` flips tiles to `walkable: true` under deposits without checking bounds/terrain/occupancy. (Positive note: **0/200** base-to-base pairs were disconnected!)
8. **Root Cause:** Neutral cluster offsets (`rx+1, ry+1`) bypass terrain and occupancy checks.
9. **Evidence:** Runtime sweep `[AUDIT-MAP] TOTAL badNodes=693, dupCoords=34, disconnected=0`.
10. **Fix:** Validate `tx, ty` in bounds, terrain in `['grass','sand','forest']`, and no existing node at `(tx, ty)` inside `createNode`.
11. **Complexity:** Small | **Side Effects:** Slightly fewer deposits if cluster hits cliff edge (retry nearby offsets).
12. **Regression Test:** Add 50-map sweep asserting `badNodes === 0` and `dupCoords === 0`.

---

### BUG-GP-015 — Replay Recorder Always Saves Empty `commands: []`
1. **ID:** `BUG-GP-015` | **Severity:** **P1 — HIGH** | **Status:** `CONFIRMED BY CODE INSPECTION`
2. **Affected Feature:** Match Replay Recording (`.afr`)
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `apps/client/src/main.ts` (`replayRecorder.recordCommand`: **0 hits**; `:463`, `:629`, `:373`)
5. **Repro:** Play a match, download `.afr` replay on Victory screen, inspect JSON `commands` array.
6. **Expected:** All issued commands recorded with tick timestamps so playback reproduces the match.
7. **Actual:** `replayRecorder.recordCommand(...)` is never called anywhere. Saved `.afr` files always contain `commands: []`. Also `startReplayMode` (`:373`) fails to initialize minimap, `chatConsole.setGameState`, or `inputHandler.setMapData`, and `handleGameStart` does not reset `isReplaying` or `selection`.
8. **Root Cause:** Recording hook was never wired into `networkClient.sendCommand` / `handleGameSnapshot`.
9. **Evidence:** Verified grep of `main.ts` (`replayRecorder` appears only at `:41, :246, :463, :629`).
10. **Fix:** Record commands on tick inside `SimulationEngine` (authoritative for both SP & MP) and export from server/local sim; fix `startReplayMode` teardown/init.
11. **Complexity:** Medium | **Side Effects:** Depends on determinism fix `BUG-MP-017`.
12. **Regression Test:** Play 50 ticks with 3 commands, export `.afr`, assert `commands.length === 3` and playback matches end checksum.

---

### BUG-GP-016 — Missing Armor System, Fake Inspector Stats & Missing `enemiesDefeated` on Tower Kills
1. **ID:** `BUG-GP-016` | **Severity:** **P2 — MEDIUM** | **Status:** `CONFIRMED BY CODE INSPECTION`
2. **Affected Feature:** Combat Mechanics & Stats Accuracy
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `packages/shared/src/simulation/simulationEngine.ts:1870-1888, 2011-2019`, `apps/client/src/ui/hud.ts:1081-1082, 1092, 1100`
5. **Repro:** Select a worker vs a knight; inspect armor/level/vision in HUD. Kill an enemy with a Watchtower and check `stats.enemiesDefeated`.
6. **Expected:** Armor mitigates melee/ranged damage per unit type; HUD reads `udef.visionRange`; defensive structure kills increment `enemiesDefeated`.
7. **Actual:** No armor calculation exists in `simulationEngine.ts`; HUD hardcodes `🛡️ 4`, `🎯 20%`, `LVL 1`, and `Vision: 14` for every unit. Tower/fort/TC kills never increment `enemiesDefeated`.
8. **Root Cause:** Placeholder HUD values and omitted stat increment in `updateBuildings`.
9. **Evidence:** `hud.ts:1081-1082, 1092, 1100`.
10. **Fix:** Add `meleeArmor`/`pierceArmor` to `UNIT_DEFINITIONS` & damage formula (or remove fake HUD icons until added), display `udef.visionRange`, increment `enemiesDefeated` in `updateBuildings`.
11. **Complexity:** Medium | **Side Effects:** Slight combat balance adjustments if armor added.
12. **Regression Test:** Assert Watchtower kill increments `enemiesDefeated` by 1.

---

### BUG-GP-017 — Spawn Double-Offset Places Trained Units at Integer Tile Edges
1. **ID:** `BUG-GP-017` | **Severity:** **P2 — MEDIUM** | **Status:** `CONFIRMED BY RUNTIME TEST`
2. **Affected Feature:** Unit Spawning
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `packages/shared/src/simulation/simulationEngine.ts:2113-2118`
5. **Repro:** Train a worker from TC at `(59, 59, 4x4)` in Industrial Age. Check spawned `(x, y)`.
6. **Expected:** Tile-center coordinates ending in `.5` (e.g., `63.5, 60.5`).
7. **Actual:** `findAdjacentWalkableToBuilding` already returns `{ x: x + 0.5, y: y + 0.5 }`, and `spawnTrainedUnit` adds `+ 0.5` again → spawns at `64, 61` (corner intersection potentially inside adjacent walls/obstacles!).
8. **Root Cause:** Double center-offset addition.
9. **Evidence:** Runtime test output: `[AUDIT-EXTRA] Spawned unit coords (double +0.5 -> .0 instead of .5!): 64, 61 TC: {"x":59,"y":59,"w":4,"h":4}`.
10. **Fix:** Remove the redundant `+ 0.5` in `spawnTrainedUnit`.
11. **Complexity:** Small | **Side Effects:** None.
12. **Regression Test:** Assert spawned unit coordinates have fractional `.5` and sit on a walkable tile.

---

### BUG-GP-018 — `seed = 0` Silently Collides With `seed = 123456789`
1. **ID:** `BUG-GP-018` | **Severity:** **P3 — LOW** | **Status:** `CONFIRMED BY RUNTIME TEST`
2. **Affected Feature:** Map Seed PRNG
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `packages/shared/src/simulation/mapGenerator.ts:4-12`
5. **Repro:** Compare `generateMap('green_frontier', 60, 0, 2)` and `generateMap('green_frontier', 60, 123456789, 2)`.
6. **Expected:** Distinct deterministic maps for distinct seeds (`0` vs `123456789`).
7. **Actual:** Both produce bit-identical terrain grids (`seed || 123456789` treats falsy `0` as default).
8. **Root Cause:** Falsy `||` fallback instead of nullish check / mixing zero safely.
9. **Evidence:** Runtime test output: `[AUDIT] seed=0 identical to seed=123456789: true`.
10. **Fix:** Use `seed === 0 ? 0x6D2B79F5 : seed >>> 0`.
11. **Complexity:** Small | **Side Effects:** Existing tests using non-zero seeds unaffected.
12. **Regression Test:** Assert `seed=0` differs from `seed=123456789`.

---

### BUG-GP-019 — `unitIds` Array Cap (`<= 200`) Missing on Non-`MOVE` Commands
1. **ID:** `BUG-GP-019` | **Severity:** **P2 — MEDIUM** | **Status:** `CONFIRMED BY RUNTIME TEST`
2. **Affected Feature:** Command Validation (`AGENTS.md` Rule 5)
3. **Affected Mode:** Multiplayer Security / DoS Protection
4. **Files / Lines:** `packages/shared/src/simulation/simulationEngine.ts:454-1102`
5. **Repro:** Send `SET_STANCE` (or `ATTACK`/`GATHER`/`BUILD`/`REPAIR`/`TOGGLE_AUTO_EXPLORE`) with `unitIds.length === 250`.
6. **Expected:** `unitIds` validated as Array and capped to `<= 200` items per `AGENTS.md` Rule 5.
7. **Actual:** All `250 / 250` processed on `SET_STANCE`.
8. **Root Cause:** Cap applied only to `MOVE`, not extracted to a shared helper.
9. **Evidence:** Runtime test output: `[AUDIT] SET_STANCE applied to >200 units: 250 / 250`.
10. **Fix:** Extract `getOwnedUnits(playerId, unitIds, 200)` helper used by every unit command.
11. **Complexity:** Small | **Side Effects:** None.
12. **Regression Test:** Assert >200 `unitIds` truncates to 200 on every unit command.

---

### BUG-GP-020 — Self-Transfer Allowed in `TRANSFER_RESOURCES` & Free Building Repairs
1. **ID:** `BUG-GP-020` | **Severity:** **P2 — MEDIUM** | **Status:** `CONFIRMED BY RUNTIME TEST` (self-transfer) / `CONFIRMED BY CODE INSPECTION` (free repair)
2. **Affected Feature:** Tribute & Repair Economy
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `packages/shared/src/simulation/simulationEngine.ts:1087-1100, 1719`
5. **Repro:** Call `TRANSFER_RESOURCES` with `recipientId === playerId`. Repair a 1 HP Fort to 3800 HP.
6. **Expected:** Reject self-transfer or transfer to defeated teammate; charge proportional resource cost for repairs (standard RTS rule) or document free repair intentionally.
7. **Actual:** Self-transfer returns `true` (food delta 0); repairs consume 0 resources.
8. **Root Cause:** Missing `cmd.recipientId === playerId || recipient.isDefeated` check; omitted repair resource cost deduction.
9. **Evidence:** Runtime test output: `[AUDIT] Self TRANSFER_RESOURCES allowed: true food delta: 0`.
10. **Fix:** Reject `recipientId === playerId` and `recipient.isDefeated`. Decide & document repair cost policy (e.g., 50% build cost over HP restored).
11. **Complexity:** Small | **Side Effects:** Free repair may be preferred for casual play; document explicitly if kept.
12. **Regression Test:** Assert self-transfer and defeated-ally transfer return `false`.

---

### BUG-GP-021 — Single-Player Cheat Console Bugs (`cheat tech all`, `cheat resource`, Missing `cheat defeat`)
1. **ID:** `BUG-GP-021` | **Severity:** **P2 — MEDIUM** | **Status:** `CONFIRMED BY RUNTIME TEST`
2. **Affected Feature:** Cheat Console (Single-Player)
3. **Affected Mode:** Single-Player
4. **Files / Lines:** `packages/shared/src/simulation/simulationEngine.ts:4040-4220`, `README.md:76,80`
5. **Repro:** Run `cheat tech all` twice; run `cheat resource food 0`; run `cheat resource food -99999`; run `cheat defeat`.
6. **Expected:** Idempotent tech effects (incl. `urban_planning` +15 pop), `0` adds `0`, negative amounts rejected, `cheat defeat` matches README (or removed from README).
7. **Actual:** `cheat tech all` compounds building `maxHp` infinitely (`2400 → 3000 → 3750`) and skips `urban_planning` pop bonus; `food 0` grants `10000` (`amtArg || defaultAmount`); `-99999` drives food to **`-89749`**; `cheat defeat` is unimplemented; README says `cheat resource all` gives `+1,000` (actual `+10,000`).
8. **Root Cause:** Missing idempotency guard, falsy `||`, and missing `>= 0` clamp.
9. **Evidence:** Runtime output: `cheat tech all TC maxHp compounding: 2400 -> 3000 -> 3750`, `cheat resource food 0 delta: 10000 after -99999: -89749`.
10. **Fix:** Skip already-researched techs in `cheat tech all`, parse finite non-negative integers safely, add/remove `cheat defeat` docs to match code.
11. **Complexity:** Small | **Side Effects:** None.
12. **Regression Test:** Run `cheat tech all` twice (same `maxHp`); assert negative amount returns `success: false`.

---

### BUG-GP-022 — Server `isValidBuildingPlacement` Omits Resource/Unit Overlap & Territory Checks
1. **ID:** `BUG-GP-022` | **Severity:** **P2 — MEDIUM** | **Status:** `CONFIRMED BY CODE INSPECTION`
2. **Affected Feature:** Building Placement Validation
3. **Affected Mode:** Single-Player & Multiplayer
4. **Files / Lines:** `packages/shared/src/simulation/simulationEngine.ts:144-212`
5. **Repro:** Issue `BUILD` directly on top of a gold/stone deposit, unit, or inside enemy territory.
6. **Expected:** Reject placements overlapping resource nodes, living units, or hostile territory (if territory rules apply).
7. **Actual:** Server validates bounds, terrain walkability, and building clearance gap only — ignoring resource nodes, units, and territory.
8. **Root Cause:** Missing spatial/node/territory checks in `isValidBuildingPlacement`.
9. **Evidence:** Code inspection of `simulationEngine.ts:144-212` (confirmed during earlier read).
10. **Fix:** Check `this.resourceNodes` overlap against footprint (except farms/camps if intended) and warn/push trapped units to nearest walkable tile; enforce territory rule if enabled.
11. **Complexity:** Small | **Side Effects:** Update `building_placement_and_spawn.test.ts` if any test builds near deposits.
12. **Regression Test:** Assert placing a barracks directly over a metal vein returns `false`.
