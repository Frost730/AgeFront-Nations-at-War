# 09 — Missing Features & Gameplay Gaps Report

Note: Missing classic RTS features are **classified separately from bugs** — not every missing feature is a defect relative to Agefront's current scope.

| Feature | Status | Notes / Value Assessment |
| :--- | :--- | :--- |
| Civilization selection (4 civs) | Fully implemented | 4 distinct civs selectable in SP and MP |
| Civilization-specific abilities | Partially implemented | Missing Ironvale `+30% Building HP` / `"Stronger Infantry"`, Veyran `"Cheaper Economic Camps"`, Nambara `+3 Vision` (`BUG-GP-013`) |
| Multiple historical ages (4) | Fully implemented | Founding → Kingdom → Imperial → Industrial |
| Technology tree (16 techs) | Partially implemented | Codex modal & prerequisites work; several numeric effects mismatch descriptions; `cartography` server-side missing |
| Resource management (5 resources) | Partially implemented | Food, Wood, Stone, Metal, Knowledge; depleted forest respawns & `sharedTeamEconomy` multiplies |
| Population management | Partially implemented | Houses + TC provide pop cap; unfinished house loss bug (`BUG-GP-007`) |
| Territory borders | Implemented but broken | Never recalculates on new buildings; missing north/west edges & flat `y=0.08` |
| Diplomacy (alliances / peace / war / enemy toggling) | Missing | Fixed integer teams 1–4 only; no in-match diplomacy changes |
| Trading (Market + Trade Caravans) | Implemented but broken | Infinite 70→100 market exploit & TC corner distance bug |
| Military formations | Partially implemented | Line/Box/Staggered/Column in sim, **but UI tactics matrix is unreachable dead code!** |
| Unit counters | Fully implemented | Spearman vs Cavalry (`2.8×`), Cavalry vs Ranged/Siege, etc. |
| Siege warfare | Partially implemented | Bombard Siege Engine exists; no battering ram, trebuchet, or splash damage |
| Naval warfare (docks, ships, fishing) | Missing | River/water exists only as terrain obstacle; quick strip has no functional dock button |
| Air warfare | Partially implemented | Aerial War Dragon flies over terrain & breathes fire (no anti-air counters or other flying units) |
| Defensive structures (walls, gates, towers, forts) | Partially implemented | Auto-opening gates, watchtowers, forts, walls exist; no wall drag-painting |
| Strategic resources / relics | Missing | Standard 4 harvestables + passive knowledge only |
| Wonders | Missing | Classic RoN/AoE feature absent |
| Multiple victory conditions | Partially implemented | Conquest/Elimination only; `territorial` & `technology` ignored (`BUG-GP-009`) |
| AI difficulty settings (4 tiers) | Partially implemented | Tiers exist, `tough`/`toughest` have inverted wave timers & age stagnation |
| Fog of war | Partially implemented | Flat `y=0.25` shroud lets mountains poke through; server doesn't filter snapshots |
| Minimap | Partially implemented | Circular canvas minimap works; hardcoded frustum trapezoid, no pings/alerts |
| Rally points | Fully implemented | Ground/resource/building rally flags & dashed line |
| Unit control groups (`Ctrl+1..9` / `1..9`) | Partially implemented | Assign (`Ctrl+1..9`) exists; recall (`1..9`) is **missing** |
| Command queues (`Shift+Right-Click` waypoints) | Missing | No queued waypoints or shift-queued build/move orders |
| Attack-move, Patrol, Guard, Stop, Hold Position | Missing | Listed in Hotkeys tab (`A`, `S`) but completely unimplemented |
| Cooperative multiplayer | Partially implemented | Tribute + ally assist + shared vision work; broken by `BUG-MP-001` (approved guest drop) and `BUG-GP-003` (4× economy) |
| Team chat / Team pings / Teammate status panel | Missing | Chat is local-only; ping button is local toast only |
| Shared unit control toggle | Missing | Optional co-op enhancement |
| Match customization (game speed, starting resources in MP, color picker) | Partially implemented | Missing in MP Lobby; SP decorative controls (`Game Mode`, `Pop`, `Turbo`, `Sudden Death`) |
| Save / Load / Autosave | Missing | Zero serialization/load support |
| Pause / Resume / Pause Menu | Missing | `F10` listed in Hotkeys tab is unimplemented; Leave uses `confirm()` |
| Interactive Tutorial | Missing | Only static/contextual narrator toast box |
| Sound effects & background music | Fully implemented | Procedural Web Audio SFX + ambient music |
| Graphics settings (shadows, AA, quality, fog) | Visually implemented only | Graphics tab has zero event listeners or persistence |
| Keyboard customization / rebinding | Missing | Hotkeys tab is static display with fake Reset button |
| Accessibility (colorblind mode, UI scale, high contrast) | Missing | Low-contrast dark-parchment / small text in parts of HUD |
| Match statistics & post-game timeline | Partially implemented | `player.stats.score` always `100` on Victory screen; no timeline graphs |
| Replay system (`.afr`) | Implemented but broken | Recorder never records commands (`commands: []`) |
| **Imperial Shipments (AoE III cards)** | Visually implemented only | Hardcoded `1` / `0` badges only |

## Top High-Value Gameplay Additions (Post-Bug-Fix)
1. **Wire Recall Control Groups (`1..9`), Attack-Move (`A`), Stop (`S`), Idle Cycle (`.`), and Double-Click Select** — massive RTS feel upgrade with very low effort.
2. **Real Multiplayer Team Chat & Minimap Signal Pings** — turns co-op from silent side-by-side play into true teamwork (requires small Socket.IO relay).
3. **Wire Existing `renderMilitaryTacticsMatrix()`** — formations and stances are already built in simulation, just unreachable in UI!
4. **Pause Menu (SP Pause + MP Vote/Host Pause + Clean Leave)** — replaces jarring browser `confirm()`.
5. **Teammate Status Widget (Age, Pop, Under-Attack Flare)** — high co-op value for minimal network overhead.
