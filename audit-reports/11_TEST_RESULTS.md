# 11 — Automated & Manual Test Results

All tests were executed **strictly locally** (zero load testing against `https://agefront-nations-at-war.onrender.com/`).

---

## 1. Existing Workspace Build & Test Suite

| Command | Duration | Result | Details |
| :--- | :---: | :---: | :--- |
| `cmd.exe /c "npm run build"` | 15s | **PASS** | `@agefront/shared` (`tsc`), `@agefront/client` (`tsc && vite build`), `@agefront/server` (`tsc`) exited `0`. Output chunks: `three-DdqvAyPW.js` `518.11 kB`, `index-B5COHe1R.js` `534.30 kB`, `vendor-DKZIMiAD.js` `41.70 kB`. |
| `cmd.exe /c "npm test"` | 5.01s | **PASS** | **12/12 test files passed, 95/95 tests passed.** |

### Why Critical Bugs Slipped Through Existing Tests
- `tests/lan_approval.test.ts` (1 test): stops at `lobby:joinApproved` (line 134) — never starts a match or sends a `game:command` from the approved guest (`BUG-MP-001` hidden!).
- `tests/lan_multiplayer.test.ts` (1 test): uses `lobby:join` (which sets `currentPlayerId` on line 187 and bypasses approval) instead of `lobby:requestJoin` + `lobby:approveJoin`!
- `tests/security_hardening.test.ts` (11 tests): tests `buyAmount: 10000, sellAmount: 1`, never testing the `70 → 100` round-trip arbitrage loop (`BUG-GP-002`); `pruneEmptyRooms` test only asserts `room.players.length === 0` rather than room deletion.
- `tests/large_map_performance.test.ts` (2 tests): tests 160 units on 360×360 for 100 ticks (`1169 ms` total, passing `< 1500 ms`), masking the `p95` spike at 100/250/500/1000 units; uses invalid enum literals `'continental'` and `'Eldori Dominion'` (un-typechecked).
- `tests/simulation.test.ts` (34 tests): uses invalid `'highland_plains'` (`:469`); tests replay recorder in isolation rather than via `GameClient`.

---

## 2. Dev-Only Audit Verification Suite (`tests/audit_verification.test.ts`)

Command: `cmd.exe /c "npx vitest run tests/audit_verification.test.ts --reporter=verbose"`  
Result: **16/16 reproduction tests executed and PASSED (9.05s)** — confirming each targeted defect or benchmark empirically:

| Test Name | Result | Captured Output Evidence |
| :--- | :---: | :--- |
| Approved guest `game:command` silently dropped | **CONFIRMED** | `ApprovedGuest worker targetX after MOVE: undefined expected: 55 state: idle` |
| `lobby:join` bypasses approval, 8-cap, in-game lock | **CONFIRMED** | `9 joins -> 9 players`; `+ startGame + late join -> 10 players` |
| Name-collision hijack | **CONFIRMED** | `Hijacked playerId match: true socketId stolen: true` |
| `pendingRequests` leak, in-game settings mutation, double `startGame`, leaked `tickInterval` | **CONFIRMED** | `Guest sees pendingRequests: 1`; `desert_oasis 120` mid-game; `replaced sim instance: true`; `tickInterval leaked: 0 -> 4 active: true` *(Note: applicant disconnect did remove pending request before race approval: `[ 'Host', 'Guest' ]`)* |
| 4H vs 1AI co-op, duplicate colors, 280×280 bandwidth | **CONFIRMED** | `Colors: ['#16a34a', '#16a34a']`; `startBytes=4309837 (4208.8 KB)`, `snapshotBytes=36646 (35.8 KB)`, `20TPS/4clients=2.80 MB/s`; `100ms delay cmd->snap=102.8ms` |
| Dead units retained forever | **CONFIRMED** | `Dead unit retained in sim.units: true in snapshot: true` |
| Market `70→100` exploit + buy `knowledge` | **CONFIRMED** | `70 wood -> 370 wood, 300 food` after 10 cycles; `knowledge` purchase succeeded |
| `sharedTeamEconomy` 4× duplication | **CONFIRMED** | Deposit of `15 wood` added `60 wood` across 4 teammates |
| Foundation HP drop, territory not dirty, unfinished house maxPop loss | **CONFIRMED** | `45 -> 3 HP` on tick 1 (`0.83%`); watchtower territory stayed `undefined`; unfinished house `-5 maxPopulation` |
| Ironvale HP missing, `RESEARCH_TECH` in house, `dragon` in TC, refunds missing, self-transfer, wood respawn | **CONFIRMED** | `Ironvale TC maxHp: 2400` (expected `3120`); `RESEARCH_TECH in House: true`; `dragon in TC: true`; `knowledge refund: 0/60`; `self transfer: true`; depleted forest stayed `'forest'` & respawned `1500` wood |
| Cheat bugs, `technology` victory ignored, `seed=0` collision, non-determinism | **CONFIRMED** | `maxHp: 2400->3000->3750`; `food 0` → `+10000`; `-99999` → `-89749`; `tech victory: false`; `seed=0 == 123456789: true`; queue ID mismatch `q03z` vs `zd71` |
| Premature defeat rebuilding TC, `unitIds > 200` uncapped | **CONFIRMED** | Rebuilding TC with workers → `isDefeated: true, isGameOver: true`; `SET_STANCE applied to 250 / 250` |
| 2000-tick AI comparison (4 tiers), refugee HP, extra sim bugs | **CONFIRMED** | All 4 AIs stayed `Founding Age` at 100s (`tough`/`toughest` skipped `research_hall`); refugee HP `100` vs `45`; `trade_cart` corner dist `2.97` failed; `forestry_axes` gave `15` vs `14`; spawn coords `64, 61` (`.0`); `stand_ground` chased to `31.52, 30.14` |
| 50-map seed sweep (10 seeds × 5 biomes, 160×160, 4P) | **CONFIRMED** | `badNodes=693`, `dupCoords=34`, `disconnected=0` |
| Tick & snapshot scaling (10–1000 units) | **CONFIRMED** | `p95`: `0.44ms` (10), `13.45ms` (50), `46.79ms` (100; run 1: `50.54ms`), `120.99ms` (250), `204.86ms` (500), `240.65ms` (1000) |
| 400×400 init, unreachable A*, 20× heap delta | **CONFIRMED** | `139.4ms` init; `100ms / 20 ticks` unreachable A*; `-5.01 MB` heap delta |

---

## 3. Extended Simulation Runs (Headless Node.js)

| Scenario | Ticks / Game Time | Wall Time | Outcome | Key Metric |
| :--- | :---: | :---: | :--- | :--- |
| 1v1 AI (`160×160`, `standard`) | `23,092` ticks (`19.24 min`) | `5.76s` | `ai1` won (`Imperial Age` vs `Kingdom Age`) | `290` total units (`238` dead retained = `82.1%`), **`508.6 KB` snapshot** |
| 2v2 AI (`280×280`, `riverlands`, `tough`) | `17,716` ticks (`14.76 min`) | `25.0s` (time cap) | Ongoing (all 4 stuck in `Founding Age`!) | `606` total units (`320` dead retained = `52.8%`), **`564.3 KB` snapshot** (`45.1 MB/s` @ 4 clients) |

*(Note: A single 30-minute `36,000`-tick live Socket.IO browser match was **not** completed — headless simulation capped at `14.76 min` / `19.24 min` game time due to 25s safety cap / early victory. Reported accurately as partial/not full 30-min browser run.)*

---

## 4. Local HTTP Server Endpoint Probes (`PORT=3199`)

| Endpoint | Status | Content-Type | Result |
| :--- | :---: | :--- | :--- |
| `GET /api/info` (loopback) | `200` | `application/json` | Returned `{"ip":"192.168.1.34","port":3199,...}` |
| `GET /api/rooms` | `200` | `application/json` | Returned `[]` |
| `GET /health` | `200` | `text/html` | **BUG-DEP-001:** SPA fallback served `index.html` |
| `GET /api/does-not-exist` | `200` | `text/html` | **BUG-DEP-001:** SPA fallback served `index.html` |
| `GET /` | `200` | `text/html` | Served built client; CSP allows Google Fonts + `unsafe-inline` |

---

## 5. Local Browser UI Smoke Test (`http://localhost:3000`, `browser` subagent)

- **Host-verified origin:** `http://localhost:3000` (no external origins visited; zero console errors; WebGL initialized cleanly).
- **Responsive Menu Layouts (`1366×768`, `1920×1080`, `2560×1440`):** **PASS** (zero clipping/overlap).
- **Join LAN War Room:** Confirmed **NO manual IP input field** (`BUG-MP-004`) and `"Host Local LAN Game"` copy mismatch (`BUG-UI-010`).
- **Options & Audio:** Confirmed all 5 tabs render; `Hotkeys` table is static; audio sliders default `50`/`30`.
- **LAN War Room Lobby:** Confirmed `Host Network IP: http://192.168.1.34:3000`, `Private Room (Direct IP Only)` checkbox present despite missing direct IP input, missing color/resources/speed/pop controls.
- **Note on Google Fonts in browser:** Initial two `.woff2` fetches logged transient `status: 0` before succeeding `status: 200` (`BUG-MP-013`).

---

## 6. Blocked / Untested Items

| Test Category | Status | Reason |
| :--- | :---: | :--- |
| Separate physical-device LAN (Wi-Fi / Ethernet / mixed / offline / firewall) | `REQUIRES PHYSICAL DEVICE TEST` | Only single host PC available |
| Target laptop GPU FPS / 1% low / VRAM / draw calls (GTX 1650 Ti) | `REQUIRES PHYSICAL DEVICE TEST` | Headless Node + browser smoke only |
| Real 50/200/500ms latency, jitter & packet-loss shaping | `BLOCKED BY ENVIRONMENT` | No OS traffic shaper (`tc`/Clumsy) installed |
| Full 30-min continuous multi-client browser match | `NOT TESTED` | Headless AI runs covered `14.76–19.24 min` game time |
| Live in-game HUD screenshots @ `1366×768` / `1920×1080` & browser zoom | `NOT TESTED` | Smoke test covered Menu/Join/Settings/Lobby only |
| Public Render deployment load test | `NOT TESTED` (prohibited) | Audit rules forbid load-testing public deployment |
