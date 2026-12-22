# 03 — LAN Co-op Multiplayer Audit (Highest Priority)

## 1. Classification of Actual Multiplayer Capability

Based on code inspection and local Socket.IO runtime tests, Agefront currently implements:

> **Classification: (2) Centralized Web-Server Multiplayer with Partial Local-Host LAN Support — NOT True Plug-and-Play Offline LAN**

Specifically:
- **When run locally via `npm run lan` (`node apps/server/dist/index.js`):** The host PC binds `0.0.0.0:3000` (`apps/server/src/index.ts:71,134`). Other devices on the same Wi-Fi/Ethernet subnet *could* reach `http://<host-ip>:3000` directly in a browser **if** firewall allows port 3000, the host IP helper picks the right adapter, and they join via the broken approval flow (**which currently drops 100% of approved guest commands!**).
- **No external internet is strictly required for simulation/gameplay packets**, EXCEPT `apps/client/index.html:8-10` and CSP (`apps/server/src/index.ts:54`) reference `https://fonts.googleapis.com` and `https://fonts.gstatic.com`, so pure offline LAN devices lose `Cinzel`/`Inter` webfonts (falling back to generic serif/sans-serif) and may stall font fetches briefly.
- **No LAN subnet discovery exists:** There is no mDNS/Bonjour, SSDP, or UDP broadcast scanner. `GET /api/rooms` and `lobby:listRooms` only list rooms stored in memory on the single server URL the browser already loaded.
- **When deployed on Render (`https://agefront-nations-at-war.onrender.com/`):** Clients on the same Wi-Fi are actually playing **Internet multiplayer through Render's Singapore free-tier server**, not local LAN — and `GET /api/rooms` returns the server's internal container IP (`hostAddress`).
- **Physical-device LAN testing status:** **NOT EXECUTED** (`REQUIRES PHYSICAL DEVICE TEST`). Separate Wi-Fi, Ethernet, mixed Wi-Fi+Ethernet, Windows Firewall blocking, and air-gapped router tests require two or more physical devices.

---

## 2. LAN & Lobby Lifecycle Findings

### BUG-MP-001 — Approved Guests Cannot Execute ANY In-Game Commands
1. **Unique Bug ID:** `BUG-MP-001`
2. **Bug Title:** Approved LAN guest sockets have `currentPlayerId === null`, silently dropping every `game:command`
3. **Severity:** **P0 — CRITICAL**
4. **Affected Feature:** Host Join-Approval Flow / Multiplayer Input Execution
5. **Affected Game Mode:** LAN / Online Multiplayer (default mode, since `requireApproval: true`)
6. **Relevant File Paths:** `apps/server/src/network/socketHandler.ts`
7. **Relevant Function Names & Line Numbers:** `setupSocketHandler`, `lobby:requestJoin` (`:60-114`), `lobby:approveJoin` (`:117-135`), `game:command` (`:301-311`)
8. **Reproduction Steps:**
   1. Host creates room via `lobby:join` (default `requireApproval = true`).
   2. Guest joins via `lobby:requestJoin`.
   3. Host approves guest via `lobby:approveJoin`.
   4. Host starts match via `lobby:startGame`.
   5. Guest issues `MOVE`, `BUILD`, `TRAIN_UNIT`, `ATTACK`, or any other `game:command`.
9. **Expected Behaviour:** Server binds `currentPlayerId` on the applicant socket when approved so guest commands execute authoritatively.
10. **Actual Behaviour:** `lobby:requestJoin` sets `currentRoom = room` (`:88`) while `currentPlayerId` remains `null`. `lobby:approveJoin` emits `lobby:joined` to `result.request.socketId` (`:131`) without ever updating the applicant socket's closure variable `currentPlayerId`. Line 302 (`if (!currentRoom || !currentRoom.simulation || !currentPlayerId) return;`) silently drops every command from every approved guest!
11. **Root Cause:** Mutable closure variable `currentPlayerId` inside `io.on('connection')` instead of storing `playerId` on `applicantSocket.data` or resolving from `room.players.find(p => p.socketId === socket.id)`.
12. **Supporting Evidence:** Runtime test `tests/audit_verification.test.ts` output: `[AUDIT] ApprovedGuest worker targetX after MOVE: undefined expected: 55 state: idle`. Existing `tests/lan_approval.test.ts` stopped at `lobby:joinApproved` and `tests/lan_multiplayer.test.ts` used `lobby:join` (masking the bug).
13. **Recommended Solution:** Replace closure `currentPlayerId` with `socket.data.playerId` (or dynamic lookup by `socket.id` inside `currentRoom.players`), setting it on `applicantSocket.data.playerId = result.player.id` inside `lobby:approveJoin` and emitting `lobby:error` when unmapped.
14. **Estimated Implementation Complexity:** Small (< 30 min)
15. **Potential Side Effects:** Ensure `socket.data.playerId` is cleared on room leave/disconnect so stale IDs cannot carry over.
16. **Regression Test Recommendation:** Extend `tests/lan_approval.test.ts` to start a match and assert an approved guest can `MOVE`, `GATHER`, `BUILD`, and `TRAIN_UNIT`, while still blocked from commanding host units.
17. **Verification Status:** `CONFIRMED BY RUNTIME TEST`

---

### BUG-MP-002 — `lobby:join` Bypasses Approval, 8-Player Cap, and In-Game Lock
1. **Unique Bug ID:** `BUG-MP-002`
2. **Bug Title:** Direct `lobby:join` ignores `requireApproval`, 8-player room cap, and active match lock
3. **Severity:** **P0 — CRITICAL**
4. **Affected Feature:** Lobby Admission & Security
5. **Affected Game Mode:** Multiplayer
6. **Relevant File Paths:** `apps/server/src/network/socketHandler.ts`
7. **Relevant Function Names & Line Numbers:** `lobby:join` (`:178-193`)
8. **Reproduction Steps:** Connect 9+ Socket.IO clients emitting `lobby:join`, start the game, then connect a 10th client emitting `lobby:join`.
9. **Expected Behaviour:** Enforce `requireApproval`, reject when `room.players.length >= 8`, reject new players when `room.simulation !== null`, and accept `roomCode`.
10. **Actual Behaviour:** Hardcodes `'MAIN'`, adds players past 8 (`9`), and admits late players into a running match (`10`).
11. **Root Cause:** Missing guard checks in `lobby:join` compared to `lobby:requestJoin` (`:66-76`).
12. **Supporting Evidence:** Runtime test output: `[AUDIT] lobby:join player count after 9 joins (cap=8): 9` and `[AUDIT] lobby:join player count after startGame + late join: 10`.
13. **Recommended Solution:** Share a unified admission helper checking `roomCode`, `players.length < 8`, `!room.simulation`, and `requireApproval` (except when creating an empty room or authenticating a valid reconnect token).
14. **Estimated Implementation Complexity:** Small
15. **Potential Side Effects:** Update `tests/lan_multiplayer.test.ts` if approval is enabled before test joins.
16. **Regression Test Recommendation:** Assert 9th `lobby:join` fails with `lobby:error`, late join during match fails, and `requireApproval: true` redirects to pending queue.
17. **Verification Status:** `CONFIRMED BY RUNTIME TEST`

---

### BUG-MP-003 — Name-Collision Slot / Account Hijacking
1. **Unique Bug ID:** `BUG-MP-003`
2. **Bug Title:** Any client joining with the same player name silently steals another player's slot & `socketId`
3. **Severity:** **P0 — CRITICAL**
4. **Affected Feature:** Reconnection & Player Identity
5. **Affected Game Mode:** Multiplayer
6. **Relevant File Paths:** `apps/server/src/lobby/lobbyManager.ts`
7. **Relevant Function Names & Line Numbers:** `LobbyManager.addPlayer` (`:136-146`)
8. **Reproduction Steps:** Client A joins as `"Alice"`; Client B connects and emits `lobby:join` with `name: "Alice"`.
9. **Expected Behaviour:** Duplicate names rejected or suffixed (`"Alice (2)"`), and reconnection authenticated with a cryptographically random per-session `reconnectToken`.
10. **Actual Behaviour:** `room.players.find(p => p.name === cleanName)` matches the active player and overwrites `existing.socketId = socketId`, returning Alice's `playerId` to Client B.
11. **Root Cause:** Zero secret/token verification and no check that the matched player is actually disconnected.
12. **Supporting Evidence:** Runtime test output: `[AUDIT] Hijacked playerId match: true socketId stolen: true`.
13. **Recommended Solution:** Issue a `crypto.randomUUID()` `reconnectToken` on join, store it client-side in `sessionStorage`, and require exact token match for slot reclamation; otherwise deduplicate display names.
14. **Estimated Implementation Complexity:** Small–Medium
15. **Potential Side Effects:** Clients clearing browser storage will join as a new player instead of reclaiming.
16. **Regression Test Recommendation:** Assert second socket with identical name `"Alice"` (no token) cannot obtain Alice's `playerId` or `socketId`.
17. **Verification Status:** `CONFIRMED BY RUNTIME TEST`

---

### BUG-MP-004 — Missing Manual IP Address Entry UI in Join LAN Modal
1. **Unique Bug ID:** `BUG-MP-004`
2. **Bug Title:** Join LAN modal binds listeners to nonexistent `#btn-manual-join` and `#join-address` elements
3. **Severity:** **P1 — HIGH**
4. **Affected Feature:** LAN Join Workflow
5. **Affected Game Mode:** LAN Multiplayer
6. **Relevant File Paths:** `apps/client/src/ui/mainMenuView.ts`
7. **Relevant Function Names & Line Numbers:** `renderJoinLan` (`:913-1062`), dead references at `:102`, `:1054-1055`
8. **Reproduction Steps:** Click "Join LAN Game" on main menu and inspect rendered modal DOM.
9. **Expected Behaviour:** Manual host IP/URL input box (`http://192.168.x.x:3000`) + "Connect" button so a friend on another device can connect directly (especially to Private Rooms or across subnets).
10. **Actual Behaviour:** Only room list cards and "Scan / Refresh" appear; `#join-address` and `#btn-manual-join` were removed from the HTML template while their listeners remained. Also clicking a Private Room is impossible because private rooms are hidden from `/api/rooms` (`lobbyManager.ts:259`).
11. **Root Cause:** UI template refactored without restoring the direct-IP form.
12. **Supporting Evidence:** Direct inspection of `mainMenuView.ts:913-1006` (no `<input id="join-address">` or `<button id="btn-manual-join">`) vs lines `:1054-1061`.
13. **Recommended Solution:** Restore the manual host URL input (`#join-address`) + `#btn-manual-join` button with validation and clear error messages for unreachable hosts/firewalls.
14. **Estimated Implementation Complexity:** Small
15. **Potential Side Effects:** Guard `#join-address` null dereference on line 1055.
16. **Regression Test Recommendation:** Browser test entering an invalid IP returns a visible error banner and valid IP connects.
17. **Verification Status:** `CONFIRMED BY CODE INSPECTION`

---

### BUG-MP-005 — Client Lacks Socket Error, Disconnect, and Reconnect Handlers
1. **Unique Bug ID:** `BUG-MP-005`
2. **Bug Title:** `NetworkClient` has no `connect_error`, `disconnect`, `reconnect`, `reconnect_failed`, or timeout UI feedback
3. **Severity:** **P1 — HIGH**
4. **Affected Feature:** Connection Resilience & Error Feedback
5. **Affected Game Mode:** Multiplayer / LAN
6. **Relevant File Paths:** `apps/client/src/networking/networkClient.ts`, `apps/client/src/main.ts`
7. **Relevant Function Names & Line Numbers:** `NetworkClient.connect` (`:59-112`), `stop` (`:293-303`)
8. **Reproduction Steps:** Attempt to connect to an unreachable IP, blocked firewall port, or kill the server mid-match.
9. **Expected Behaviour:** Show connection status indicator, firewall/timeout guidance on `connect_error`, reconnecting banner on `disconnect`, and graceful termination on `reconnect_failed`.
10. **Actual Behaviour:** Zero listeners registered for Socket.IO lifecycle events; client hangs silently on "Scanning..." or freezes on the last snapshot forever. Additionally, `stop()` (`:293-303`) never resets `myPlayerId` or `isSinglePlayer`.
11. **Root Cause:** Only happy-path `lobby:*` and `game:*` events were registered.
12. **Supporting Evidence:** `apps/client/src/networking/networkClient.ts:65-112`.
13. **Recommended Solution:** Wire `connect`, `connect_error`, `disconnect`, `reconnect_attempt`, `reconnect`, `reconnect_failed` handlers to HUD/menu status banners and reset `myPlayerId`/`isSinglePlayer` inside `stop()`.
14. **Estimated Implementation Complexity:** Small–Medium
15. **Potential Side Effects:** None.
16. **Regression Test Recommendation:** Simulate server stop during active Socket.IO session; assert client transitions to visible disconnected/reconnecting banner.
17. **Verification Status:** `CONFIRMED BY CODE INSPECTION`

---

### BUG-MP-006 — Broken In-Game Reconnection, Host Disconnect & Leaked `tickInterval`
1. **Unique Bug ID:** `BUG-MP-006`
2. **Bug Title:** Server leaks `tickInterval` after all humans disconnect, never migrates host mid-game, and never resyncs reconnecting clients
3. **Severity:** **P1 — HIGH**
4. **Affected Feature:** Disconnect Recovery & Server Memory Safety
5. **Affected Game Mode:** Multiplayer
6. **Relevant File Paths:** `apps/server/src/lobby/lobbyManager.ts`, `apps/server/src/network/socketHandler.ts`
7. **Relevant Function Names & Line Numbers:** `LobbyManager.removePlayer` (`:203-225`), `socketHandler.ts` `disconnect` (`:314-321`)
8. **Reproduction Steps:** Start a multiplayer match, then disconnect all human clients (or the host).
9. **Expected Behaviour:** Pause or terminate `tickInterval` when zero connected humans remain; migrate host if host leaves; send full `game:start` resync upon token-verified reconnect; remove player from `sim.players` or mark defeated after grace timeout.
10. **Actual Behaviour:** 60-second timer only filters `room.players` (`:210`), never clears `room.tickInterval`, never updates `sim.players`, never emits `lobby:state` after expiry, and never transfers `isHost`.
11. **Root Cause:** In-game disconnect branch omitted simulation lifecycle and room cleanup logic.
12. **Supporting Evidence:** Runtime test output: `[AUDIT] tickInterval leaked after all humans disconnected: 0 -> 4 active: true`.
13. **Recommended Solution:** Track `connected` flag per player; stop/dispose `tickInterval` and prune abandoned match when 0 connected humans remain past grace period; transfer host immediately on disconnect; emit `game:start` resync on valid reconnect token.
14. **Estimated Implementation Complexity:** Medium
15. **Potential Side Effects:** Ensure grace timer handles reconnection race cleanly with `clearTimeout`.
16. **Regression Test Recommendation:** Disconnect all clients in a running match; assert `room.tickInterval === null` after timeout and host reconnect receives full snapshot.
17. **Verification Status:** `CONFIRMED BY RUNTIME TEST`

---

### BUG-MP-007 — Double `lobby:startGame` Overwrites Live Match
1. **Unique Bug ID:** `BUG-MP-007`
2. **Bug Title:** Host emitting `lobby:startGame` twice replaces the running `SimulationEngine` and wipes match progress
3. **Severity:** **P1 — HIGH**
4. **Affected Feature:** Match Initialization
5. **Affected Game Mode:** Multiplayer
6. **Relevant File Paths:** `apps/server/src/network/socketHandler.ts`, `apps/server/src/lobby/lobbyManager.ts`
7. **Relevant Function Names & Line Numbers:** `lobby:startGame` (`:247-298`), `startMatch` (`:340-358`)
8. **Reproduction Steps:** Start a match via `lobby:startGame`, wait for snapshots, then emit `lobby:startGame` again.
9. **Expected Behaviour:** Reject with `lobby:error` if `currentRoom.simulation !== null` (and optionally require all connected humans ready).
10. **Actual Behaviour:** Creates a brand-new `SimulationEngine` and re-emits `game:start` to everyone, discarding all progress.
11. **Root Cause:** Missing `if (currentRoom.simulation) return;` guard.
12. **Supporting Evidence:** Runtime test output: `[AUDIT] Double startGame replaced sim instance: true`.
13. **Recommended Solution:** Reject `lobby:startGame` when `currentRoom.simulation !== null` and validate connected non-AI player readiness (with optional host force-start).
14. **Estimated Implementation Complexity:** Small
15. **Potential Side Effects:** Rematch flow should explicitly reset/clear `room.simulation` via a dedicated `lobby:endMatch` handler.
16. **Regression Test Recommendation:** Assert second `lobby:startGame` keeps `sim1 === sim2`.
17. **Verification Status:** `CONFIRMED BY RUNTIME TEST`

---

### BUG-MP-008 — Unbounded Lobby State Mutations Mid-Game & Missing Guard Checks
1. **Unique Bug ID:** `BUG-MP-008`
2. **Bug Title:** Host/players can mutate lobby settings, civ/team/ready, and AI roster while a match is running; `approveJoin` lacks cap/in-game checks
3. **Severity:** **P1 — HIGH**
4. **Affected Feature:** Lobby State Integrity
5. **Affected Game Mode:** Multiplayer
6. **Relevant File Paths:** `apps/server/src/network/socketHandler.ts`, `apps/server/src/lobby/lobbyManager.ts`
7. **Relevant Function Names & Line Numbers:** `lobby:approveJoin` (`:117-135`), `lobby:updateSettings` (`:196-207`), `lobby:updatePlayer` (`:210-222`), `lobby:addAi` (`:225-234`), `lobby:removeAi` (`:237-244`), `lobbyManager.ts:175`
8. **Reproduction Steps:** Start a match, then emit `lobby:updateSettings({ mapType: 'desert_oasis', mapSize: 120 })`.
9. **Expected Behaviour:** All lobby-mutating handlers reject when `currentRoom.simulation !== null`; `approveJoin` checks `players.length < 8`, `!simulation`, and `applicantSocket?.connected`; `addAi` checks `validTeam === 1`.
10. **Actual Behaviour:** `room.settings` mutates to `desert_oasis / 120` mid-game. `lobby:addAi`, `removeAi`, `approveJoin`, `declineJoin`, `listRooms`, `startGame` lack rate limiting. `lobby:setApprovalRequired` (`:164`) doesn't coerce to boolean. `addAi` (`lobbyManager.ts:175`) checks raw `team === 1` instead of `validTeam === 1`.
11. **Root Cause:** Missing shared `assertInLobby()` guard and inconsistent validation across handlers.
12. **Supporting Evidence:** Runtime test output: `[AUDIT] Settings mutated mid-game: desert_oasis 120`.
13. **Recommended Solution:** Add `if (!currentRoom || currentRoom.simulation) return;` and rate-limiter checks to every lobby mutation event; validate `applicantSocket?.connected` in `approveJoin`.
14. **Estimated Implementation Complexity:** Small
15. **Potential Side Effects:** None.
16. **Regression Test Recommendation:** Assert all lobby mutation events are rejected once match starts.
17. **Verification Status:** `CONFIRMED BY RUNTIME TEST`

---

### BUG-MP-009 — Duplicate Player Colors After Leave + Rejoin
1. **Unique Bug ID:** `BUG-MP-009`
2. **Bug Title:** Color assignment uses `room.players.length % colors.length`, causing duplicate player colors after leave+join
3. **Severity:** **P2 — MEDIUM**
4. **Affected Feature:** Lobby Color Assignment
5. **Affected Game Mode:** Multiplayer
6. **Relevant File Paths:** `apps/server/src/lobby/lobbyManager.ts`
7. **Relevant Function Names & Line Numbers:** `LobbyManager.addPlayer` (`:149-150`)
8. **Reproduction Steps:** Player 1 joins (blue), Player 2 joins (green), Player 1 leaves, Player 3 joins.
9. **Expected Behaviour:** Assign first unused color from an 8-color palette (note palette only has 6 colors for an 8-player room!).
10. **Actual Behaviour:** Both Player 2 and Player 3 receive `#16a34a` (green).
11. **Root Cause:** Index derived from array length instead of set difference of active colors.
12. **Supporting Evidence:** Runtime test output: `[AUDIT] Colors after leave+join: [ '#16a34a', '#16a34a' ]`.
13. **Recommended Solution:** Expand palette to 8 distinct colors and pick the first color not used by any existing player in `room.players`.
14. **Estimated Implementation Complexity:** Small
15. **Potential Side Effects:** None.
16. **Regression Test Recommendation:** Add P1, P2, remove P1, add P3; assert all colors unique.
17. **Verification Status:** `CONFIRMED BY RUNTIME TEST`

---

### BUG-MP-010 — `pendingRequests` Leaked to Non-Host Guests in `lobby:state`
1. **Unique Bug ID:** `BUG-MP-010`
2. **Bug Title:** `lobby:state` broadcasts pending join request applicant metadata to all guests in the room
3. **Severity:** **P2 — MEDIUM**
4. **Affected Feature:** Lobby Privacy
5. **Affected Game Mode:** Multiplayer
6. **Relevant File Paths:** `apps/server/src/lobby/lobbyManager.ts`, `apps/server/src/network/socketHandler.ts`
7. **Relevant Function Names & Line Numbers:** `LobbyManager.getLobbyState` (`:227-253`)
8. **Reproduction Steps:** Host & Guest join lobby; Applicant sends `lobby:requestJoin`; inspect `lobby:state` received by Guest.
9. **Expected Behaviour:** Only the host receives `pendingRequests`.
10. **Actual Behaviour:** Guest receives `pendingRequests` containing `requestId`, `name`, `civ`, `team`, `requestedAt`.
11. **Root Cause:** Single room-wide broadcast payload includes `pendingRequests`.
12. **Supporting Evidence:** Runtime test output: `[AUDIT] Guest sees pendingRequests: 1`.
13. **Recommended Solution:** Omit `pendingRequests` from room broadcast (set `[]`) and send pending list only to `room.hostSocketId`.
14. **Estimated Implementation Complexity:** Small
15. **Potential Side Effects:** None (`lobbyView.ts:94` already hides the panel for non-hosts).
16. **Regression Test Recommendation:** Assert guest `lobby:state.pendingRequests.length === 0`.
17. **Verification Status:** `CONFIRMED BY RUNTIME TEST`

---

### BUG-MP-011 — `ipHelper.ts` Picks First Non-Internal IPv4 (Virtual Adapters Risk) & Caches Once
1. **Unique Bug ID:** `BUG-MP-011`
2. **Bug Title:** `getLocalIpAddress()` does not filter WSL/Docker/Hyper-V/VPN/APIPA (`169.254.x.x`) adapters and caches at startup
3. **Severity:** **P2 — MEDIUM**
4. **Affected Feature:** LAN IP Display
5. **Affected Game Mode:** LAN Multiplayer
6. **Relevant File Paths:** `apps/server/src/utils/ipHelper.ts`, `apps/server/src/index.ts`
7. **Relevant Function Names & Line Numbers:** `getLocalIpAddress` (`:3-16`), `index.ts:72`
8. **Reproduction Steps:** Host on a Windows 11 laptop with WSL2, Docker Desktop, Hyper-V, or VPN active.
9. **Expected Behaviour:** Prefer RFC1918 physical Wi-Fi/Ethernet interfaces (192.168.x.x / 10.x.x.x / 172.16–31.x.x) and skip virtual/link-local interfaces; refresh dynamically on `/api/info`.
10. **Actual Behaviour:** Returns whichever non-internal IPv4 `os.networkInterfaces()` lists first (happened to return `192.168.1.34` on the audit machine, but fails unpredictably on hosts with virtual switches). Cached once at boot so switching Wi-Fi yields stale URL.
11. **Root Cause:** Naive first-match loop without interface ranking or dynamic lookup.
12. **Supporting Evidence:** `apps/server/src/utils/ipHelper.ts:5-14`, `apps/server/src/index.ts:72`.
13. **Recommended Solution:** Filter out `169.254.*`, `vEthernet`, `Docker`, `WSL`, `VMware`, `VirtualBox`, `Tailscale`, `ZeroTier`, rank `Wi-Fi`/`Ethernet` with `192.168.*` highest, and return all candidate URLs via `/api/info`.
14. **Estimated Implementation Complexity:** Small
15. **Potential Side Effects:** None.
16. **Regression Test Recommendation:** Unit test mocked `os.networkInterfaces()` with WSL + APIPA + Wi-Fi.
17. **Verification Status:** `CONFIRMED BY CODE INSPECTION` (multi-NIC behavior `REQUIRES PHYSICAL DEVICE TEST`)

---

### BUG-MP-012 — Loose Origin Validator & Missing Unreachable-LAN Firewall Guidance
1. **Unique Bug ID:** `BUG-MP-012`
2. **Bug Title:** `isAllowedLanOrigin` prefix check accepts attacker domains like `10.evil.com` or `192.168.evil.com`
3. **Severity:** **P2 — MEDIUM**
4. **Affected Feature:** CORS / Socket.IO Origin Security
5. **Affected Game Mode:** LAN / Cloud Multiplayer
6. **Relevant File Paths:** `apps/server/src/index.ts`
7. **Relevant Function Names & Line Numbers:** `isAllowedLanOrigin` (`:20-43`)
8. **Reproduction Steps:** Send request with `Origin: http://10.attacker.com` or `Origin: https://192.168.evil.example`.
9. **Expected Behaviour:** Strictly validate full IPv4 dotted-quad regexes (`^192\.168\.\d{1,3}\.\d{1,3}$`, `^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$`).
10. **Actual Behaviour:** `host.startsWith('192.168.') || host.startsWith('10.')` (`:26`) returns `true` for arbitrary hostnames starting with those prefixes.
11. **Root Cause:** String prefix check instead of IPv4 validation.
12. **Supporting Evidence:** `apps/server/src/index.ts:26`.
13. **Recommended Solution:** Replace prefix checks with strict octet-bounded IPv4 regex checks (0–255).
14. **Estimated Implementation Complexity:** Small
15. **Potential Side Effects:** None.
16. **Regression Test Recommendation:** Assert `http://10.attacker.com` is rejected while `http://192.168.1.34:3000` is allowed.
17. **Verification Status:** `CONFIRMED BY CODE INSPECTION`

---

### BUG-MP-013 — External Google Fonts Break Pure Offline LAN Styling
1. **Unique Bug ID:** `BUG-MP-013`
2. **Bug Title:** `index.html` and CSP load Google Fonts externally despite claiming "100% offline" LAN support
3. **Severity:** **P3 — LOW**
4. **Affected Feature:** Offline LAN Mode
5. **Affected Game Mode:** Offline LAN / Single-Player
6. **Relevant File Paths:** `apps/client/index.html`, `apps/server/src/index.ts`, `README.md`
7. **Relevant Function Names & Line Numbers:** `index.html:8-10`, `apps/server/src/index.ts:54`, `README.md:97`
8. **Reproduction Steps:** Disconnect internet access and open the locally hosted LAN URL.
9. **Expected Behaviour:** Self-hosted `.woff2` fonts (or local fallback stack) with zero external network requests.
10. **Actual Behaviour:** Browser attempts HTTPS fetch to `fonts.googleapis.com` / `fonts.gstatic.com`.
11. **Root Cause:** CDN font link left in `index.html`.
12. **Supporting Evidence:** `apps/client/index.html:8-10`.
13. **Recommended Solution:** Bundle local font files or rely on system serif/sans fallback stack, removing external URLs from CSP.
14. **Estimated Implementation Complexity:** Small
15. **Potential Side Effects:** Slightly larger `client/dist/` if bundling `.woff2`.
16. **Regression Test Recommendation:** Verify zero external requests in offline browser DevTools network tab.
17. **Verification Status:** `CONFIRMED BY CODE INSPECTION`

---

### BUG-MP-014 — Multiplayer Lobby Missing Essential Controls & Host Mis-Display
1. **Unique Bug ID:** `BUG-MP-014`
2. **Bug Title:** `LobbyView` falls back to `players[0]` (Host!) before `myPlayerId` arrives and omits color, starting resources, speed, `sharedTeamEconomy`, kick, and cancel
3. **Severity:** **P2 — MEDIUM**
4. **Affected Feature:** Multiplayer Lobby UX
5. **Affected Game Mode:** Multiplayer
6. **Relevant File Paths:** `apps/client/src/ui/lobbyView.ts`
7. **Relevant Function Names & Line Numbers:** `LobbyView.render` (`:58`, `:176-250`, `:283-291`, `:350-358`)
8. **Reproduction Steps:** Open lobby as guest before `lobby:joined` sets `myPlayerId`; inspect settings panel.
9. **Expected Behaviour:** Guests never see host controls (`me` stays `null` if unmatched); changing civ/team resets `isReady` to `false`; lobby supports starting resources, `sharedTeamEconomy`, color choice, per-AI civ/difficulty, kick player.
10. **Actual Behaviour:** `:58` uses `|| state.players[0]` (which is the Host!); `:284` keeps `isReady` true when changing civ/team; host can only add fixed `Ironvale Kingdom` enemy or `Nambara Alliance` ally (`:351,356`).
11. **Root Cause:** Missing controls and unsafe fallback in `LobbyView`.
12. **Supporting Evidence:** `apps/client/src/ui/lobbyView.ts:58, 176-250, 284, 351-358`.
13. **Recommended Solution:** Remove `|| state.players[0]`, render read-only waiting state until `myPlayerId` arrives, add missing lobby selectors and server handlers.
14. **Estimated Implementation Complexity:** Medium
15. **Potential Side Effects:** Update `ClientToServerEvents` for kick/per-AI settings.
16. **Regression Test Recommendation:** Assert guest sees disabled settings and no Start/Kick/Approve controls even with empty `myPlayerId`.
17. **Verification Status:** `CONFIRMED BY CODE INSPECTION`

---

## 3. Physical-Device LAN Matrix (Status)

| Scenario | Status | Notes |
| :--- | :--- | :--- |
| Host creates room on PC1, PC2 joins via host LAN IP | `REQUIRES PHYSICAL DEVICE TEST` | Also currently blocked by `BUG-MP-001` & `BUG-MP-004` |
| Two devices on same Wi-Fi | `REQUIRES PHYSICAL DEVICE TEST` | — |
| Two devices on Ethernet | `REQUIRES PHYSICAL DEVICE TEST` | — |
| One Ethernet + one Wi-Fi | `REQUIRES PHYSICAL DEVICE TEST` | — |
| LAN without internet access | `REQUIRES PHYSICAL DEVICE TEST` | External font links (`BUG-MP-013`) present |
| Windows Firewall prompt/block error clarity | `REQUIRES PHYSICAL DEVICE TEST` | No client error banner (`BUG-MP-005`) |
| Multiple simultaneous local Socket.IO clients (2v1, 4v1, 9/10 cap test) | `CONFIRMED BY RUNTIME TEST` | Tested via loopback Socket.IO in `tests/audit_verification.test.ts` |

## 4. Cooperative Gameplay Assessment

**Working:** Same-team players spawn on the map, share vision (`fogOfWar.ts:115,125`), cannot friendly-fire, can transfer resources (`TRANSFER_RESOURCES`), can cooperatively build/repair allied buildings, and receive shared team victory. Existing `lan_multiplayer.test.ts` passed 2-client `MOVE`, permission denial, tribute, and allied repair using `lobby:join`.  
**Broken:** `BUG-MP-001` breaks **every** approved guest command; `BUG-GP-003` (`sharedTeamEconomy`) duplicates resources by team size (4× in 4-player co-op!).  
**Missing Co-op Features:** Team chat relay (chat is local-only), network team pings/flares (`pingBtn` is toast-only), teammate status panel (resources/age/under-attack alerts), coordinated attack markers, shared unit control toggle, ping/alert sound for allies.
