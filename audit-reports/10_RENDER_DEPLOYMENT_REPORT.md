# 10 — Render Deployment & Reliability Report

**Public Deployment URL:** `https://agefront-nations-at-war.onrender.com/` (NOT load-tested, per audit rules)  
**Config File:** `render.yaml:1-17`

---

## 1. Official Render Free-Tier Limits (Verified via `render.com/docs/free` & `render.com/pricing`)

| Resource | Render Free Web Service Limit | Agefront Requirement / Fit |
| :--- | :--- | :--- |
| RAM | **512 MB** | **HIGH RISK:** 400×400 map + multiple rooms + retained dead units + JSON snapshot buffers can spike memory quickly |
| CPU | **Shared (< 1 vCPU, ~0.1 CPU)** | **HIGH RISK:** Local modern CPU hit `205 ms` p95 at 500 units (`46.8–50.5 ms` @ 100 units); ~0.1 vCPU will stall ticks well below 100 units! |
| Outbound Bandwidth | **5 GB / month** (Hobby workspace) | **FAIL:** Current `game:start` is **`4.21 MB`/client** (280×280) and steady snapshots are **`2.80–45.1 MB/s`** for 4 players — exhausts **5 GB/month in 1.85–30 minutes of a SINGLE 4-player match!** |
| Idle Spin-Down | **15 minutes** without inbound traffic | Free instances sleep; cold start takes **~1 minute** with interstitial loading page |
| Free Hours | **750 hours / month** | Sufficient for 1 always-available service |
| Filesystem | **Ephemeral** (wiped on spin-down/restart) | Matches are stored in RAM `Map` (`lobbyManager.ts:62`); **zero persistence** |
| Region | `singapore` (`render.yaml:5`) | Adds RTT latency for players outside SE/South Asia |

---

## 2. Deployment & Production Findings

### BUG-DEP-001 — No Real `/health` Endpoint & SPA Wildcard Swallows `/api/*` 404s
1. **ID:** `BUG-DEP-001` | **Severity:** **P2 — MEDIUM** | **Status:** `CONFIRMED BY RUNTIME TEST`
2. **Affected Feature:** Cloud Health Check & API Routing
3. **Affected Mode:** Render / Production Server
4. **Files / Lines:** `apps/server/src/index.ts:99-101`
5. **Repro:** `GET http://127.0.0.1:3199/health` and `GET /api/does-not-exist`.
6. **Expected:** `/health` returns `200 JSON { status: 'ok', rooms, uptime }`; unknown `/api/*` returns `404 JSON`.
7. **Actual:** Both return `200 OK` with `text/html` (`index.html`).
8. **Root Cause:** `app.get('*', ...)` registered without excluding `/api/*` or defining `/health`.
9. **Evidence:** HTTP probe output: `{"path":"/health","status":200,"type":"text/html; charset=UTF-8",...}` and `{"path":"/api/does-not-exist","status":200,"type":"text/html; charset=UTF-8",...}`.
10. **Fix:** Add `app.get('/health', ...)` and `app.all('/api/*', (_, res) => res.status(404).json({ error: 'Not found' }))` before the SPA fallback.
11. **Complexity:** Small | **Side Effects:** None.
12. **Regression Test:** Assert `GET /health` is JSON 200 and `GET /api/missing` is 404.

---

### BUG-DEP-002 — `@types/express` v5 Paired With `express` v4 Runtime
1. **ID:** `BUG-DEP-002` | **Severity:** **P2 — MEDIUM** | **Status:** `CONFIRMED BY CODE INSPECTION`
2. **Affected Feature:** Dependency & Type Safety
3. **Affected Mode:** Build / Maintenance
4. **Files / Lines:** `apps/server/package.json:15,18`
5. **Repro:** Inspect `apps/server/package.json`.
6. **Expected:** `@types/express: ^4.17.21` matching `express: ^4.21.2` (or upgrade Express to v5 and fix `app.get('*')` syntax!).
7. **Actual:** `"@types/express": "^5.0.0"` with `"express": "^4.21.2"`. Express 5 changes route wildcard semantics (`*` fails in Express 5!).
8. **Root Cause:** Major version skew in `@types/express`.
9. **Evidence:** `apps/server/package.json:15,18`.
10. **Fix:** Pin `@types/express` to `^4.17.21` (or move to Express 5 with `/{*splat}` intentionally).
11. **Complexity:** Small | **Side Effects:** None if pinning v4 types.
12. **Regression Test:** `npm run build` succeeds cleanly.

---

### BUG-DEP-003 — `GET /api/rooms` Leaks Server `hostAddress` (Internal Cloud IP)
1. **ID:** `BUG-DEP-003` | **Severity:** **P2 — MEDIUM** | **Status:** `CONFIRMED BY CODE INSPECTION`
2. **Affected Feature:** Cloud Privacy & Room Join URL
3. **Affected Mode:** Render / Cloud Multiplayer
4. **Files / Lines:** `apps/server/src/lobby/lobbyManager.ts:273`, `apps/server/src/index.ts:72-73, 91-93`
5. **Repro:** In Render, `/api/info` blocks non-loopback requests specifically to avoid reconnaissance (`index.ts:79`), **but** `/api/rooms` publicly returns `hostAddress: http://<container-internal-ip>:10000`!
6. **Expected:** On cloud deployments, return `window.location.origin` (or `https://${RENDER_EXTERNAL_HOSTNAME}`) rather than internal private IP; otherwise clicking "Join Room" tries to connect clients over HTTP to an unreachable container IP (`10.x.x.x:10000`) instead of `wss://agefront-nations-at-war.onrender.com`!
7. **Actual:** `hostAddress` is hardcoded to `http://${localIp}:${PORT}` (`index.ts:73`), which breaks HTTPS/WSS room joining on Render!
8. **Root Cause:** Cloud URL vs local LAN IP not differentiated.
9. **Evidence:** `apps/server/src/index.ts:72-73`, `lobbyManager.ts:273`, `mainMenuView.ts:989,1033` (`data-addr="${room.hostAddress}"`).
10. **Fix:** Prefer `https://${process.env.RENDER_EXTERNAL_HOSTNAME}` (or omit `hostAddress` and let clients use `window.location.origin` on same-origin deployments).
11. **Complexity:** Small | **Side Effects:** Huge fix for Render cloud multiplayer room clicking!
12. **Regression Test:** Set `RENDER_EXTERNAL_HOSTNAME=example.onrender.com`; assert `/api/rooms` returns `https://example.onrender.com` (never private IP).

---

### BUG-DEP-004 — Missing Graceful Shutdown (`SIGTERM`/`SIGINT`) & Unhandled Rejection Handler
1. **ID:** `BUG-DEP-004` | **Severity:** **P3 — LOW** | **Status:** `CONFIRMED BY CODE INSPECTION`
2. **Affected Feature:** Server Restart / Lifecycle
3. **Affected Mode:** Render / Production Server
4. **Files / Lines:** `apps/server/src/index.ts:134-150`
5. **Repro:** Deploy update or restart service on Render while matches are running.
6. **Expected:** Trap `SIGTERM`/`SIGINT`, notify clients of maintenance restart, clear all room intervals, close `io` and `server`.
7. **Actual:** Zero signal handlers; abrupt process termination drops all sockets mid-tick.
8. **Root Cause:** Omitted shutdown handler.
9. **Evidence:** `apps/server/src/index.ts:134-150`.
10. **Fix:** Add `SIGTERM`/`SIGINT` cleanup clearing all room `tickInterval` & grace timers before `server.close()`.
11. **Complexity:** Small | **Side Effects:** None.
12. **Regression Test:** Send `SIGTERM` in local test and verify clean exit code 0.

---

### BUG-DEP-005 — Documentation Drift (`README.md` vs Runtime Reality)
1. **ID:** `BUG-DEP-005` | **Severity:** **P3 — LOW** | **Status:** `CONFIRMED BY CODE INSPECTION`
2. **Affected Feature:** Developer & User Documentation
3. **Affected Mode:** All
4. **Files / Lines:** `README.md:40,76,80,97,132,150,227-231,242`
5. **Repro:** Compare `README.md` claims against code and test runs.
6. **Expected:** Accurate Node version, test count, controls, cheats, and offline/armor claims.
7. **Actual:**
   - Node `v18+` (actual `package.json`: `>=22.23.4`)
   - `52/52` tests (actual: `95/95` in 12 files)
   - `cheat resource all` `+1,000` (actual: `+10,000`)
   - `cheat defeat` documented (does NOT exist)
   - `Z`, `V`, `1..9` recall documented (NOT wired in code)
   - `"100% offline"` (Google Fonts CDN loaded in `index.html:8-10`)
   - `"armor ratings (🛡️ 4, 🎯 20%)"` (static fake UI strings)
   - `"Imperial Shipments"` (static dummy badges)
8. **Root Cause:** README not updated alongside subsequent changes.
9. **Evidence:** Direct comparison of `README.md` with verified source files and `npm test` output.
10. **Fix:** Update `README.md` after bug fixes land so docs reflect real behavior.
11. **Complexity:** Small | **Side Effects:** None.
12. **Regression Test:** Review README against automated test suite and UI controls.

---

### BUG-DEP-006 — `tests/` Excluded From TypeScript Typechecking
1. **ID:** `BUG-DEP-006` | **Severity:** **P3 — LOW** | **Status:** `CONFIRMED BY CODE INSPECTION`
2. **Affected Feature:** CI / Automated Test Hygiene
3. **Affected Mode:** Development
4. **Files / Lines:** `tests/simulation.test.ts:469`, `tests/large_map_performance.test.ts:19,10`
5. **Repro:** Inspect mapType/civ literals in those tests (`'highland_plains'`, `'continental'`, `'Eldori Dominion'`).
6. **Expected:** Type errors caught by `tsc --noEmit` across `tests/`.
7. **Actual:** Invalid enum strings silently fall back to `'green_frontier'` / default civ colors during tests!
8. **Root Cause:** `tsconfig.json` build scripts exclude `tests/`.
9. **Evidence:** `tests/simulation.test.ts:469`, `tests/large_map_performance.test.ts:10,19`, `npm run build` exited 0.
10. **Fix:** Add `tsconfig.test.json` and include in CI check; replace stale literals with valid `MapType` / `CivName` values.
11. **Complexity:** Small | **Side Effects:** Fixes silent fallback tests.
12. **Regression Test:** `tsc -p tsconfig.test.json --noEmit` passes.

---

## 3. Render Deployment Checklist

| Item | Status | Notes |
| :--- | :--- | :--- |
| Build command (`npm ci --include=dev && npm run build`) | PASS | Compiles shared, client, server cleanly (`15s` locally) |
| Start command (`npm run start`) | PASS | Runs `node apps/server/dist/index.js` |
| `PORT` env support (`10000`) | PASS | `apps/server/src/index.ts:70` parses `process.env.PORT` |
| `NODE_VERSION: 22.23.4` matches `.node-version`/`.nvmrc`/`package.json` | PASS | Consistent across all 4 files |
| `wss://` / HTTPS origin compatibility | **FAIL** | `BUG-DEP-003` returns internal `http://<ip>:10000` in `/api/rooms`! |
| Free-tier cold start (~1 min spin-down after 15 min) | **PARTIAL** | No client loading/waking-server UI (`BUG-MP-005`) |
| Free-tier bandwidth (5 GB/mo) | **FAIL** | Exhausted in minutes due to 4.2 MB start + 2.8–45.1 MB/s snapshots (`BUG-PERF-002`) |
| Free-tier RAM (512 MB) & shared CPU (~0.1 vCPU) | **FAIL** | High tick spikes & dead-unit accumulation |
| Offline LAN independence from Render | **PARTIAL** | Core game runs locally without Render; Google Fonts CDN remains (`BUG-MP-013`) |
| `NPM_CONFIG_PRODUCTION=false` in `render.yaml` | OK (minor note) | Redundant with `--include=dev` (harmless) |
