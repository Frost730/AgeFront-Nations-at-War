# 06 — Enemy AI Behaviour Audit

## 1. Observed AI Capabilities vs Deficiencies

| Capability | Present? | Runtime / Code Evidence |
| :--- | :---: | :--- |
| Gather resources & assign workers | Yes | Verified across 4 difficulties over 2,000 ticks and 14.76-min 2v2 match |
| Construct base buildings (`barracks`, `farm`, `research_hall`, `house`, TC expansion) | Yes | Built `town_centre`, `barracks`, `farm`, `research_hall` in 2,000-tick test |
| Construct `quarry`, `market`, `wall`, `gate`, or train `trade_cart` | **No** | Zero code paths for these 5 items in AI loop (`simulationEngine.ts:2820-3802`) |
| Research technologies & advance ages | Partial | Advanced to `Imperial Age` in 19.24-min 1v1, **but all 4 AIs stayed in `Founding Age` after 14.76 min in 2v2 `riverlands` (`tough`)!** |
| Explore map legitimately (respecting fog) | **No** | Uses omniscient global scans of `this.units`/`this.buildings` (`BUG-AI-001`) |
| Defend base & assist attacked allies | Yes | Verified in `tests/ai_intelligence.test.ts` + 2,000-tick test (`tactic=defend/counter`) |
| Launch coordinated waves & cavalry harass raids | Yes | Works, though wave thresholds are inverted (`BUG-AI-006`) |
| Replace lost workers / recover after losing TC | Yes (cheats!) | Uses undocumented free `food=50` grant & 100-HP refugee worker (`BUG-AI-002`) |
| Difficulty differentiation | Broken | `tough` & `toughest` rushed `barracks:2` and skipped `research_hall` in 2,000-tick test; `:3529` ignores `'tough'`/`'toughest'` |
| Duplicate AI execution in multiplayer | Safe | AI runs **only** inside authoritative server `tick()` |

### Empirical 2,000-Tick AI Comparison (100s game time, `120×120` `green_frontier`, `standard` resources)

| Difficulty | Age @ 100s | Living Units | Buildings Built | Stockpile (`F/W/S/M/K`) | Tactic |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `easy` | Founding Age | 14 | TC:1, Barracks:1, Farm:4, Academy:1 | `35 / 55 / 380 / 105 / 183` | `defend` |
| `standard` | Founding Age | 17 | TC:1, Barracks:1, Farm:4 | `40 / 105 / 325 / 270 / 200` | `defend` |
| `tough` | Founding Age | 17 | TC:1, Barracks:2, Farm:4 | `45 / 45 / 280 / 295 / 200` | `defend` |
| `toughest` | Founding Age | 21 | TC:1, Barracks:2, Farm:4? (`2` farms) | `55 / 35 / 280 / 185 / 200` | `counter` |

*(Exact 2v2 14.76-min `riverlands` `tough` run: `a1: Founding Age (8 bldgs)`, `a2: Founding Age (9 bldgs)`, `b1: Founding Age (30 bldgs)`, `b2: Founding Age (29 bldgs)` — severe age-up stagnation under continuous combat!)*

---

## 2. Enemy AI Findings

### BUG-AI-001 — Omniscient Map-Hack AI Ignores Fog of War
1. **ID:** `BUG-AI-001` | **Severity:** **P1 — HIGH** | **Status:** `CONFIRMED BY CODE INSPECTION`
2. **Affected Feature:** AI Target Selection & Raiding Fairness
3. **Affected Mode:** Single-Player & Multiplayer (vs AI)
4. **Files / Lines:** `packages/shared/src/simulation/simulationEngine.ts:3544-3566, 3654-3734`
5. **Repro:** Hide a worker or base in unexplored fog; trigger AI harass raid or assault wave.
6. **Expected:** AI scouts the map first and targets discovered/scouted enemy entities.
7. **Actual:** AI iterates globally over ALL enemy `this.units` (`:3544, :3724`) and `this.buildings` (`:3664-3719`) regardless of vision or exploration.
8. **Root Cause:** No per-team `exploredGrid` or scout-memory tracking on server.
9. **Evidence:** `simulationEngine.ts:3544-3566, 3664-3734`.
10. **Fix:** Maintain lightweight per-AI discovered-entity memory updated only when AI/allied units/buildings have line-of-sight; send AI scouts to discover targets.
11. **Complexity:** Large | **Side Effects:** Increases realism; ensure AI doesn't stall if scout dies (auto-train replacement scout).
12. **Regression Test:** Place hidden enemy worker behind walls; assert AI cavalry doesn't target it before sighting.

---

### BUG-AI-002 — Undocumented AI Recovery Cheats (`food = 50` & 100-HP Refugee Worker)
1. **ID:** `BUG-AI-002` | **Severity:** **P2 — MEDIUM** | **Status:** `CONFIRMED BY RUNTIME TEST`
2. **Affected Feature:** AI Economic Fairness
3. **Affected Mode:** Single-Player & Multiplayer (vs AI)
4. **Files / Lines:** `packages/shared/src/simulation/simulationEngine.ts:2926-2928, 2944-2960`
5. **Repro:** Starve AI to `0 food`, kill all workers (with TC remaining) → AI sets `food = 50`. Or destroy TC + all workers (leaving 1 house + 2 soldiers) → AI spawns a free `100 HP` worker (normal worker maxHp = `45`).
6. **Expected:** Intentional catch-up advantages documented and scaled to difficulty, using standard `UNIT_DEFINITIONS.worker.hp` (`45`).
7. **Actual:** Silent `food = 50` grant and free **2.22× HP** refugee worker (`100` vs `45`).
8. **Root Cause:** Hardcoded recovery cheat lacking `UNIT_DEFINITIONS.worker.hp` lookup or transparency.
9. **Evidence:** Runtime test output: `[AUDIT-AI] Emergency refugee worker spawned: true HP: 100 (normal worker HP: 45 )`.
10. **Fix:** Use `UNIT_DEFINITIONS.worker.hp` and either remove free grants on `easy`/`standard` or document them as AI recovery assistance.
11. **Complexity:** Small | **Side Effects:** Update `ai_intelligence.test.ts:362` if free `food = 50` removed on low difficulties.
12. **Regression Test:** Assert spawned refugee worker (if retained) has `hp === 45`.

---

### BUG-AI-003 — `isSavingForAge` Logic Blocks Worker Training Forever & Causes Age Stagnation
1. **ID:** `BUG-AI-003` | **Severity:** **P1 — HIGH** | **Status:** `CONFIRMED BY CODE INSPECTION` & `CONFIRMED BY RUNTIME TEST` (14.76-min stagnation)
2. **Affected Feature:** AI Economic Scaling & Age Advancement
3. **Affected Mode:** Single-Player & Multiplayer (vs AI)
4. **Files / Lines:** `packages/shared/src/simulation/simulationEngine.ts:2876-2891, 3029`
5. **Repro:** Let AI reach `minWorkersForAge` (`8` in Founding Age on standard/tough/toughest). Observe worker training & age advancement in contested matches.
6. **Expected:** AI saves food/wood when close to advancing (`>= 70%` cost), without stalling economy permanently during constant combat spending.
7. **Actual:** Line 2886 repeats `workers.length >= minWorkersForAge || (...)` inside an `if` that **already requires** `workers.length >= minWorkersForAge` (`:2884`), making `isSavingForAge` **always `true`** once 8 workers exist! Combined with military buildings spending all wood/food, all 4 `tough` AIs in the 14.76-min 2v2 Riverlands match stayed stuck in **`Founding Age`** despite building 29–30 structures!
8. **Root Cause:** Redundant condition always sets `isSavingForAge = true`; no spending reserve lock blocks barracks/units from draining age-up food/wood.
9. **Evidence:** `simulationEngine.ts:2884-2890`; 14.76-min 2v2 output (`b1: Founding Age b=30`, `b2: Founding Age b=29`).
10. **Fix:** Remove redundant `workers.length >= minWorkersForAge ||`, add a clean resource reservation window when advancing, and cap barracks spam before Kingdom Age.
11. **Complexity:** Small–Medium | **Side Effects:** Substantially stronger/faster mid-game AI pacing.
12. **Regression Test:** Assert all 4 `tough` AIs reach Kingdom Age within 400s in 2v2 Riverlands test.

---

### BUG-AI-004 — AI Never Builds `quarry`, `market`, `wall`, `gate`, or `trade_cart`
1. **ID:** `BUG-AI-004` | **Severity:** **P2 — MEDIUM** | **Status:** `CONFIRMED BY CODE INSPECTION`
2. **Affected Feature:** AI Economy & Fortification Variety
3. **Affected Mode:** Single-Player & Multiplayer (vs AI)
4. **Files / Lines:** `packages/shared/src/simulation/simulationEngine.ts:2820-3802`
5. **Repro:** Inspect AI build logic and 2,000-tick / 14.76-min runs.
6. **Expected:** Mid/late-game AI builds Markets + Trade Caravans for gold, Quarries near stone, and optional Walls/Gates around chokepoints.
7. **Actual:** Never constructs those 4 buildings or trains `trade_cart`.
8. **Root Cause:** Unimplemented AI build branches.
9. **Evidence:** Code inspection + `[AUDIT-AI]` building histograms.
10. **Fix:** Add Quarry (when stone nodes > 10 tiles from TC) and Market + 2–3 Trade Carts (in Kingdom/Imperial Age) to AI economy planner.
11. **Complexity:** Medium | **Side Effects:** Slightly higher late-game gold income for AI.
12. **Regression Test:** Assert AI builds a `market` and trains >=1 `trade_cart` in Kingdom Age when gold is low.

---

### BUG-AI-005 — AI Pre-Check Building & Unit Cost Mismatches
1. **ID:** `BUG-AI-005` | **Severity:** **P2 — MEDIUM** | **Status:** `CONFIRMED BY CODE INSPECTION`
2. **Affected Feature:** AI Production & Construction Planning
3. **Affected Mode:** Single-Player & Multiplayer (vs AI)
4. **Files / Lines:** `packages/shared/src/simulation/simulationEngine.ts` (AI planner pre-checks vs `constants/buildings.ts` & `constants/units.ts`)
5. **Repro:** Compare hardcoded AI affordability checks against `BUILDING_DEFINITIONS` and `UNIT_DEFINITIONS`.
6. **Expected:** AI uses `def.cost` and `def.populationCost` directly from shared constants.
7. **Actual:** Hardcoded wrong checks for `watchtower` (`100S` vs `120S`), `research_hall` (`120W/60S` vs `140W/70S/30M`), `mining_camp` (`100W` vs `90W/25S`), and omits wood/knowledge/pop checks on several military units (e.g., `advanced_unit` checks `pop+2` vs `pop+3`), causing repeated rejected `processCommand` calls.
8. **Root Cause:** Duplicated magic numbers instead of referencing shared definitions.
9. **Evidence:** `buildings.ts:105,190,204` vs `simulationEngine.ts` AI planner lines (noted in Phase 2 audit).
10. **Fix:** Create `canAfford(player, def.cost, def.populationCost)` helper used by both AI and `processCommand`.
11. **Complexity:** Small | **Side Effects:** Fewer wasted AI decision attempts.
12. **Regression Test:** Assert AI never attempts unaffordable build/train commands when resources sit between stale and true cost.

---

### BUG-AI-006 — Inverted Timed-Wave Threshold & Broken Difficulty Check (`'hard'` Ignores `'tough'`/`'toughest'`)
1. **ID:** `BUG-AI-006` | **Severity:** **P2 — MEDIUM** | **Status:** `CONFIRMED BY CODE INSPECTION`
2. **Affected Feature:** AI Wave Scheduling & Difficulty Scaling
3. **Affected Mode:** Single-Player & Multiplayer (vs AI)
4. **Files / Lines:** `packages/shared/src/simulation/simulationEngine.ts:3529, 3598`
5. **Repro:** Inspect `minTimerThreshold` (`:3598`) and counter-offensive check (`:3529`).
6. **Expected:** Easier AI waits for fewer/delayed attacks (or longer cooldown) while tougher AI launches earlier/larger coordinated waves consistently across `'tough'` and `'toughest'`.
7. **Actual:** Line 3598 sets `minTimerThreshold`: `toughest ? 5 : tough ? 4 : standard ? 3 : 2` (so `easy` attacks on timer with just 2 units while `toughest` waits for 5!), and line 3529 checks `player.aiDifficulty === 'hard'` instead of `diffTier === 'tough' || diffTier === 'toughest'`, causing `'tough'`/`'toughest'` to fall back to the `5` threshold!
8. **Root Cause:** Legacy `'hard'` string comparison and inverted ternary order.
9. **Evidence:** `simulationEngine.ts:3529, 3598`.
10. **Fix:** Use `diffTier` everywhere and align wave timer thresholds intentionally with documented difficulty personalities.
11. **Complexity:** Small | **Side Effects:** Noticeably cleaner difficulty curve.
12. **Regression Test:** Assert `diffTier === 'toughest'` takes the tough counter-offensive branch.

---

### BUG-AI-007 — AI Retreat Deadlock Between `< 2` Enter and `>= 3` Exit
1. **ID:** `BUG-AI-007` | **Severity:** **P2 — MEDIUM** | **Status:** `CONFIRMED BY CODE INSPECTION`
2. **Affected Feature:** AI Tactical State Machine
3. **Affected Mode:** Single-Player & Multiplayer (vs AI)
4. **Files / Lines:** `packages/shared/src/simulation/simulationEngine.ts:3630-3632, 3787-3800`
5. **Repro:** Damage an assaulting AI army down to 1 surviving unit. Keep reinforcements capped at 1 extra (2 total).
6. **Expected:** AI transitions back to `'amassing'` once surviving unit reaches the rally point.
7. **Actual:** Enters `'retreat'` when `mainMilitary.length < 2` (`:3630`), but only exits when `nearRally.length >= 3 || mainMilitary.length === 0` (`:3797`). If AI has 1–2 units sitting at rally, it stays permanently locked in `'retreat'`!
8. **Root Cause:** Asymmetric enter/exit thresholds.
9. **Evidence:** `simulationEngine.ts:3630, 3797`.
10. **Fix:** Exit `'retreat'` when `nearRally.length === mainMilitary.length` (all survivors safe) or after a short timeout.
11. **Complexity:** Small | **Side Effects:** None.
12. **Regression Test:** Put 1 AI unit in `'retreat'` at rally point; assert next AI tick switches to `'amassing'`.
