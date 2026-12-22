import {
  LobbyState,
  CivName,
  CIVILIZATIONS,
  MapType,
  VictoryConditionType,
  AIDifficulty,
  escapeHtml
} from '@agefront/shared';
import { soundManager } from '../audio/soundManager.js';

const PLAYER_COLOR_PALETTE = [
  '#2563eb',
  '#16a34a',
  '#dc2626',
  '#d97706',
  '#9333ea',
  '#06b6d4',
  '#ec4899',
  '#84cc16'
];

export interface LobbyCallbacks {
  onUpdatePlayer: (data: { civ?: CivName; team?: number; color?: string; isReady?: boolean }) => void;
  onUpdateSettings: (settings: any) => void;
  onAddAi: (civ: CivName, team: number, difficulty?: AIDifficulty) => void;
  onRemoveAi: (aiId: string) => void;
  onKickPlayer?: (playerId: string) => void;
  onStartGame: () => void;
  onLeave: () => void;
  onApproveJoin?: (requestId: string) => void;
  onDeclineJoin?: (requestId: string) => void;
  onSetApprovalRequired?: (requireApproval: boolean) => void;
  onSetPrivate?: (isPrivate: boolean) => void;
}

export class LobbyView {
  public rootElem: HTMLElement;
  private callbacks: LobbyCallbacks;
  private currentLobbyState: LobbyState | null = null;
  private myPlayerId: string = '';
  private selectedAiCiv: CivName = 'Ironvale Kingdom';
  private selectedAiDiff: AIDifficulty = 'standard';

  constructor(container: HTMLElement, callbacks: LobbyCallbacks) {
    this.callbacks = callbacks;
    this.rootElem = document.createElement('div');
    this.rootElem.className = 'modal-backdrop interactive aoe-wood-backdrop';
    this.rootElem.addEventListener('wheel', (e) => e.stopPropagation());
    this.rootElem.addEventListener('touchmove', (e) => e.stopPropagation());
    container.appendChild(this.rootElem);
  }

  public setMyPlayerId(id: string): void {
    this.myPlayerId = id;
  }

  public update(state: LobbyState): void {
    this.currentLobbyState = state;
    this.render();
  }

  public show(): void {
    this.rootElem.style.display = 'flex';
  }

  public hide(): void {
    this.rootElem.style.display = 'none';
  }

  private render(): void {
    if (!this.currentLobbyState) return;
    const state = this.currentLobbyState;
    const me = this.myPlayerId ? state.players.find(p => p.id === this.myPlayerId) : undefined;
    const isHost = Boolean(me && me.isHost);

    if (!me) {
      this.rootElem.innerHTML = `
        <div class="aoe-parchment-card" style="
          width: 480px;
          max-width: 94vw;
          padding: 28px 30px;
          text-align: center;
          display: flex;
          flex-direction: column;
          gap: 14px;
        ">
          <h2 class="cinzel" style="font-size: 20px; font-weight: 800; color: #451a03; margin: 0;">
            SYNCHRONIZING WAR ROOM
          </h2>
          <p style="font-size: 13px; color: #5c3a1e;">
            Waiting for the host server to assign your commander slot...
          </p>
          <div style="display: flex; justify-content: center;">
            <button id="btn-leave-lobby" class="aoe-btn-crimson" style="padding: 8px 22px; font-size: 13px;">
              Cancel & Return
            </button>
          </div>
        </div>
      `;
      this.rootElem.querySelector('#btn-leave-lobby')?.addEventListener('click', () => {
        this.callbacks.onLeave();
        soundManager.playClick();
      });
      return;
    }

    const usedColorsByOthers = new Set(
      state.players.filter(p => p.id !== me.id).map(p => p.color.toLowerCase())
    );

    this.rootElem.innerHTML = `
      <div class="aoe-parchment-card" style="
        width: 920px;
        max-width: 96vw;
        max-height: calc(100vh - 32px);
        padding: 26px 30px;
        display: flex;
        flex-direction: column;
        gap: 14px;
        overflow-y: auto;
      ">
        <div class="aoe-corner-rivet" style="top: 8px; left: 8px;"></div>
        <div class="aoe-corner-rivet" style="top: 8px; right: 8px;"></div>
        <div class="aoe-corner-rivet" style="bottom: 8px; left: 8px;"></div>
        <div class="aoe-corner-rivet" style="bottom: 8px; right: 8px;"></div>

        <!-- Header -->
        <div style="display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #8c6a34; padding-bottom: 10px;">
          <div>
            <h2 class="cinzel" style="font-size: 23px; font-weight: 900; color: #451a03; margin: 0; letter-spacing: 2px;">
              LAN WAR ROOM LOBBY
            </h2>
            <div style="font-size: 12px; color: #78350f; font-weight: 600; margin-top: 2px;">
              Local Network Co-op & Multiplayer Skirmish • Room: <strong>${escapeHtml(state.roomCode)}</strong>
            </div>
          </div>
          <div style="text-align: right; background: rgba(255,255,255,0.45); border: 1.5px solid #a88a53; border-radius: 4px; padding: 4px 12px;">
            <div class="cinzel" style="font-size: 10px; color: #78350f; text-transform: uppercase; font-weight: 700;">Host Network Address</div>
            <div style="font-family: monospace; font-size: 14px; color: #991b1b; font-weight: 700;">${escapeHtml(state.hostAddress)}</div>
          </div>
        </div>

        <!-- Incoming Join Requests (Host Only) -->
        ${isHost && state.pendingRequests && state.pendingRequests.length > 0 ? `
          <div style="background: rgba(180, 83, 9, 0.15); border: 2px solid #b45309; border-radius: 4px; padding: 12px 16px;">
            <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px;">
              <div class="cinzel" style="font-weight: 800; color: #991b1b; font-size: 13px;">
                🔔 INCOMING JOIN REQUESTS (${state.pendingRequests.length})
              </div>
              <span style="font-size: 11px; color: #78350f;">Allied player requesting entry</span>
            </div>
            <div style="display: flex; flex-direction: column; gap: 6px;">
              ${state.pendingRequests.map(req => `
                <div class="aoe-parchment-inner" style="display: flex; align-items: center; justify-content: space-between; padding: 8px 12px;">
                  <div>
                    <div class="cinzel" style="font-weight: 800; font-size: 13px; color: #451a03;">${escapeHtml(req.name)}</div>
                    <div style="font-size: 11px; color: #5c3a1e;">Civilization: <strong>${escapeHtml(req.civ)}</strong> • Preferred Team: <strong>Team ${req.team}</strong></div>
                  </div>
                  <div style="display: flex; gap: 8px;">
                    <button class="btn-approve-join aoe-btn-crimson" data-id="${escapeHtml(req.requestId)}" style="padding: 6px 14px; font-size: 11px;">
                      Approve & Admit
                    </button>
                    <button class="btn-decline-join" data-id="${escapeHtml(req.requestId)}" style="background: transparent; border: 1px solid #991b1b; color: #991b1b; font-family: 'Cinzel', serif; border-radius: 3px; padding: 6px 12px; font-size: 11px; font-weight: 700; cursor: pointer;">
                      Decline
                    </button>
                  </div>
                </div>
              `).join('')}
            </div>
          </div>
        ` : ''}

        <!-- Middle Content: Players Roster & Match Settings -->
        <div style="display: grid; grid-template-columns: 1.35fr 1fr; gap: 18px;">
          <!-- Left: Player Roster -->
          <div class="aoe-parchment-inner" style="padding: 14px; display: flex; flex-direction: column; justify-content: space-between; gap: 12px;">
            <div>
              <div class="cinzel" style="font-weight: 800; font-size: 13px; color: #451a03; border-bottom: 2px solid #8c6a34; padding-bottom: 6px; margin-bottom: 10px; display: flex; justify-content: space-between;">
                <span>ACTIVE COMMANDERS (${state.players.length}/8)</span>
                <span style="font-size: 11px; color: #78350f;">Same Team = Co-op Allies</span>
              </div>
              <div id="roster-list" style="display: flex; flex-direction: column; gap: 6px;">
                ${state.players.map(p => `
                  <div style="
                    display: flex;
                    align-items: center;
                    justify-content: space-between;
                    background: rgba(255, 255, 255, 0.45);
                    border: 1px solid ${p.connected === false ? '#dc2626' : '#b89758'};
                    border-radius: 3px;
                    padding: 8px 10px;
                    ${p.connected === false ? 'opacity: 0.7;' : ''}
                  ">
                    <div style="display: flex; align-items: center; gap: 8px;">
                      <div style="width: 14px; height: 14px; border-radius: 2px; background: ${escapeHtml(p.color)}; border: 1px solid #000;"></div>
                      <div>
                        <div class="cinzel" style="font-weight: 800; font-size: 12px; color: #451a03;">
                          ${escapeHtml(p.name)}
                          ${p.isHost ? '<span style="color: #991b1b; font-size: 10px;">[HOST]</span>' : ''}
                          ${p.isAi ? `<span style="color: #1d4ed8; font-size: 10px;">[AI · ${escapeHtml(p.aiDifficulty || state.settings.aiDifficulty || 'standard')}]</span>` : ''}
                          ${p.connected === false ? '<span style="color: #dc2626; font-size: 10px;">[DISCONNECTED]</span>' : ''}
                        </div>
                        <div style="font-size: 11px; color: #5c3a1e;">${escapeHtml(p.civ)} • Team ${p.team}</div>
                      </div>
                    </div>
                    <div style="display: flex; align-items: center; gap: 8px;">
                      <span class="cinzel" style="font-size: 11px; font-weight: 800; color: ${p.isReady ? '#15803d' : '#991b1b'};">
                        ${p.isReady ? 'READY ✓' : 'NOT READY'}
                      </span>
                      ${isHost && p.isAi ? `<button class="btn-remove-ai" data-id="${escapeHtml(p.id)}" title="Remove AI" style="background: transparent; border: none; color: #991b1b; font-weight: 900; font-size: 13px; cursor: pointer;">✕</button>` : ''}
                      ${isHost && !p.isAi && !p.isHost ? `<button class="btn-kick-player" data-id="${escapeHtml(p.id)}" title="Kick Player" style="background: transparent; border: 1px solid #991b1b; color: #991b1b; border-radius: 3px; padding: 1px 6px; font-weight: 700; font-size: 10px; cursor: pointer;">Kick</button>` : ''}
                    </div>
                  </div>
                `).join('')}
              </div>
            </div>

            <!-- Add AI controls (Host only) -->
            ${isHost && state.players.length < 8 ? `
              <div style="border-top: 1px solid #b89758; padding-top: 10px; display: flex; flex-direction: column; gap: 6px;">
                <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 6px;">
                  <select id="lobby-ai-civ" class="aoe-select" style="width: 100%; font-size: 11px;">
                    ${Object.keys(CIVILIZATIONS).map(c => `<option value="${escapeHtml(c)}" ${c === this.selectedAiCiv ? 'selected' : ''}>${escapeHtml(c)}</option>`).join('')}
                  </select>
                  <select id="lobby-ai-diff" class="aoe-select" style="width: 100%; font-size: 11px;">
                    <option value="easy" ${this.selectedAiDiff === 'easy' ? 'selected' : ''}>Easy AI</option>
                    <option value="standard" ${this.selectedAiDiff === 'standard' ? 'selected' : ''}>Standard AI</option>
                    <option value="tough" ${this.selectedAiDiff === 'tough' ? 'selected' : ''}>Tough AI</option>
                    <option value="toughest" ${this.selectedAiDiff === 'toughest' ? 'selected' : ''}>Toughest AI</option>
                  </select>
                </div>
                <div style="display: flex; gap: 8px;">
                  <button id="btn-add-ai-enemy" class="aoe-btn-crimson" style="flex: 1; padding: 6px; font-size: 11px;">
                    + Add AI Enemy (Team 2)
                  </button>
                  <button id="btn-add-ai-ally" class="aoe-btn-crimson" style="flex: 1; padding: 6px; font-size: 11px;">
                    + Add AI Ally (Team 1)
                  </button>
                </div>
              </div>
            ` : ''}
          </div>

          <!-- Right: Game Settings -->
          <div class="aoe-parchment-inner" style="padding: 14px; display: flex; flex-direction: column; gap: 9px;">
            <div class="cinzel" style="font-weight: 800; font-size: 13px; color: #451a03; border-bottom: 2px solid #8c6a34; padding-bottom: 4px; text-align: center;">
              MATCH CONFIGURATION
            </div>

            <div>
              <label class="cinzel" style="font-size: 11px; font-weight: 700; color: #451a03; display: block; margin-bottom: 2px;">My Civilization</label>
              <select id="select-my-civ" class="aoe-select" style="width: 100%;">
                ${Object.keys(CIVILIZATIONS).map(civ => `
                  <option value="${escapeHtml(civ)}" ${me.civ === civ ? 'selected' : ''}>${escapeHtml(civ)}</option>
                `).join('')}
              </select>
            </div>

            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 8px;">
              <div>
                <label class="cinzel" style="font-size: 11px; font-weight: 700; color: #451a03; display: block; margin-bottom: 2px;">My Team</label>
                <select id="select-my-team" class="aoe-select" style="width: 100%;">
                  <option value="1" ${me.team === 1 ? 'selected' : ''}>Team 1</option>
                  <option value="2" ${me.team === 2 ? 'selected' : ''}>Team 2</option>
                  <option value="3" ${me.team === 3 ? 'selected' : ''}>Team 3</option>
                  <option value="4" ${me.team === 4 ? 'selected' : ''}>Team 4</option>
                </select>
              </div>
              <div>
                <label class="cinzel" style="font-size: 11px; font-weight: 700; color: #451a03; display: block; margin-bottom: 2px;">My Banner Color</label>
                <div style="display: flex; gap: 4px; flex-wrap: wrap; align-items: center; padding-top: 3px;">
                  ${PLAYER_COLOR_PALETTE.map(color => {
                    const taken = usedColorsByOthers.has(color.toLowerCase());
                    const active = me.color.toLowerCase() === color.toLowerCase();
                    return `<button class="btn-pick-color" data-color="${color}" ${taken ? 'disabled' : ''} title="${taken ? 'Taken by another player' : color}" style="width: 18px; height: 18px; border-radius: 3px; background: ${color}; border: ${active ? '2px solid #000' : '1px solid #78350f'}; outline: ${active ? '2px solid #facc15' : 'none'}; opacity: ${taken ? 0.25 : 1}; cursor: ${taken ? 'not-allowed' : 'pointer'};"></button>`;
                  }).join('')}
                </div>
              </div>
            </div>

            <div>
              <label class="cinzel" style="font-size: 11px; font-weight: 700; color: #451a03; display: block; margin-bottom: 2px;">Map Size</label>
              <select id="select-map-size" class="aoe-select" ${!isHost ? 'disabled' : ''} style="width: 100%;">
                <option value="200" ${state.settings.mapSize === 200 ? 'selected' : ''}>Arena (200×200) — Duel</option>
                <option value="240" ${state.settings.mapSize === 240 ? 'selected' : ''}>Small (240×240) — 2–3 Players</option>
                <option value="280" ${state.settings.mapSize === 280 || !state.settings.mapSize ? 'selected' : ''}>Standard (280×280) — 4 Players</option>
                <option value="320" ${state.settings.mapSize === 320 ? 'selected' : ''}>Large (320×320) — 5–6 Players</option>
                <option value="360" ${state.settings.mapSize === 360 ? 'selected' : ''}>Huge (360×360) — 7–8 Players</option>
                <option value="400" ${state.settings.mapSize === 400 ? 'selected' : ''}>Big Huge (400×400) — World War</option>
              </select>
            </div>

            <div>
              <label class="cinzel" style="font-size: 11px; font-weight: 700; color: #451a03; display: block; margin-bottom: 2px;">Battlefield Terrain</label>
              <select id="select-map-type" class="aoe-select" ${!isHost ? 'disabled' : ''} style="width: 100%;">
                <option value="green_frontier" ${state.settings.mapType === 'green_frontier' ? 'selected' : ''}>Green Frontier (Temperate Meadows & Oaks)</option>
                <option value="highland_kingdom" ${state.settings.mapType === 'highland_kingdom' ? 'selected' : ''}>Highland Kingdom (Snowy Peaks & Pines)</option>
                <option value="riverlands" ${state.settings.mapType === 'riverlands' ? 'selected' : ''}>Riverlands (Rivers, Fords & Willows)</option>
                <option value="desert_oasis" ${state.settings.mapType === 'desert_oasis' ? 'selected' : ''}>Desert Oasis (Dunes, Palms & Mesas)</option>
                <option value="black_forest" ${state.settings.mapType === 'black_forest' ? 'selected' : ''}>Black Forest (Dense Woods & Chokepoints)</option>
              </select>
            </div>

            <div>
              <label class="cinzel" style="font-size: 11px; font-weight: 700; color: #451a03; display: block; margin-bottom: 2px;">Starting Resources</label>
              <select id="select-starting-res" class="aoe-select" ${!isHost ? 'disabled' : ''} style="width: 100%;">
                <option value="standard" ${state.settings.startingResources === 'standard' ? 'selected' : ''}>Standard Stockpile</option>
                <option value="high" ${state.settings.startingResources === 'high' ? 'selected' : ''}>High Resources</option>
                <option value="deathmatch" ${state.settings.startingResources === 'deathmatch' ? 'selected' : ''}>Deathmatch Stockpile</option>
              </select>
            </div>

            <div>
              <label class="cinzel" style="font-size: 11px; font-weight: 700; color: #451a03; display: block; margin-bottom: 2px;">Default AI Difficulty</label>
              <select id="select-ai-diff" class="aoe-select" ${!isHost ? 'disabled' : ''} style="width: 100%;">
                <option value="easy" ${state.settings.aiDifficulty === 'easy' ? 'selected' : ''}>Easy (Relaxed)</option>
                <option value="standard" ${state.settings.aiDifficulty === 'standard' || state.settings.aiDifficulty === 'medium' ? 'selected' : ''}>Standard (Balanced Tactical)</option>
                <option value="tough" ${state.settings.aiDifficulty === 'tough' || state.settings.aiDifficulty === 'hard' ? 'selected' : ''}>Tough (Aggressive & Fortresses)</option>
                <option value="toughest" ${state.settings.aiDifficulty === 'toughest' ? 'selected' : ''}>Toughest (Relentless & Dragons)</option>
              </select>
            </div>

            <div>
              <label class="cinzel" style="font-size: 11px; font-weight: 700; color: #451a03; display: block; margin-bottom: 2px;">Victory Condition</label>
              <select id="select-victory" class="aoe-select" ${!isHost ? 'disabled' : ''} style="width: 100%;">
                <option value="conquest" ${state.settings.victoryCondition === 'conquest' ? 'selected' : ''}>Conquest</option>
                <option value="territorial" ${state.settings.victoryCondition === 'territorial' ? 'selected' : ''}>Territorial Control (70% Land)</option>
                <option value="technology" ${state.settings.victoryCondition === 'technology' ? 'selected' : ''}>Technology Victory (All 16 Techs)</option>
                <option value="elimination" ${state.settings.victoryCondition === 'elimination' ? 'selected' : ''}>Total Elimination</option>
              </select>
            </div>

            <div style="display: flex; flex-direction: column; gap: 4px; margin-top: 2px; font-size: 11px; color: #451a03;">
              <label><input type="checkbox" id="check-shared-economy" ${state.settings.sharedTeamEconomy ? 'checked' : ''} ${!isHost ? 'disabled' : ''} /> Shared Team Economy (Split Gathered Resources)</label>
              ${isHost ? `
                <label><input type="checkbox" id="check-require-approval" ${state.requireApproval !== false ? 'checked' : ''} /> Require Host Approval to Join</label>
                <label><input type="checkbox" id="check-room-private" ${state.isPrivate ? 'checked' : ''} /> Private Room (Direct IP Only)</label>
              ` : ''}
            </div>
          </div>
        </div>

        <!-- Footer Buttons -->
        <div style="display: flex; justify-content: space-between; align-items: center; border-top: 2px solid #8c6a34; padding-top: 14px;">
          <button id="btn-leave-lobby" class="aoe-btn-crimson" style="padding: 10px 22px; font-size: 13px;">
            Leave Lobby
          </button>

          <div style="display: flex; gap: 12px;">
            ${!isHost ? `
              <button id="btn-toggle-ready" class="aoe-btn-crimson" style="padding: 10px 26px; font-size: 14px;">
                ${me.isReady ? 'READY ✓' : 'READY UP'}
              </button>
            ` : `
              <button id="btn-start-match" class="aoe-btn-crimson" style="padding: 12px 36px; font-size: 15px;">
                START MATCH ⚔️
              </button>
            `}
          </div>
        </div>
      </div>
    `;

    this.attachEventListeners(isHost, me);
  }

  private attachEventListeners(isHost: boolean, me: any): void {
    const civSelect = this.rootElem.querySelector('#select-my-civ') as HTMLSelectElement | null;
    const teamSelect = this.rootElem.querySelector('#select-my-team') as HTMLSelectElement | null;

    civSelect?.addEventListener('change', () => {
      this.callbacks.onUpdatePlayer({
        civ: civSelect.value as CivName,
        team: parseInt(teamSelect?.value || String(me.team), 10),
        isReady: isHost ? true : false
      });
      soundManager.playClick();
    });

    teamSelect?.addEventListener('change', () => {
      this.callbacks.onUpdatePlayer({
        civ: (civSelect?.value as CivName) || me.civ,
        team: parseInt(teamSelect.value, 10),
        isReady: isHost ? true : false
      });
      soundManager.playClick();
    });

    this.rootElem.querySelectorAll('.btn-pick-color').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const color = (e.currentTarget as HTMLElement).getAttribute('data-color');
        if (color) {
          this.callbacks.onUpdatePlayer({ color });
          soundManager.playClick();
        }
      });
    });

    if (isHost) {
      this.rootElem.querySelectorAll('.btn-approve-join').forEach(btn => {
        btn.addEventListener('click', (e) => {
          const reqId = (e.currentTarget as HTMLElement).getAttribute('data-id');
          if (reqId) {
            this.callbacks.onApproveJoin?.(reqId);
            soundManager.playOrder();
          }
        });
      });

      this.rootElem.querySelectorAll('.btn-decline-join').forEach(btn => {
        btn.addEventListener('click', (e) => {
          const reqId = (e.currentTarget as HTMLElement).getAttribute('data-id');
          if (reqId) {
            this.callbacks.onDeclineJoin?.(reqId);
            soundManager.playClick();
          }
        });
      });

      this.rootElem.querySelector('#check-require-approval')?.addEventListener('change', (e) => {
        this.callbacks.onSetApprovalRequired?.((e.target as HTMLInputElement).checked);
        soundManager.playClick();
      });

      this.rootElem.querySelector('#check-room-private')?.addEventListener('change', (e) => {
        this.callbacks.onSetPrivate?.((e.target as HTMLInputElement).checked);
        soundManager.playClick();
      });

      this.rootElem.querySelector('#check-shared-economy')?.addEventListener('change', (e) => {
        this.callbacks.onUpdateSettings({ sharedTeamEconomy: (e.target as HTMLInputElement).checked });
        soundManager.playClick();
      });

      this.rootElem.querySelector('#select-map-size')?.addEventListener('change', (e) => {
        this.callbacks.onUpdateSettings({ mapSize: parseInt((e.target as HTMLSelectElement).value, 10) });
        soundManager.playClick();
      });

      this.rootElem.querySelector('#select-map-type')?.addEventListener('change', (e) => {
        this.callbacks.onUpdateSettings({ mapType: (e.target as HTMLSelectElement).value as MapType });
        soundManager.playClick();
      });

      this.rootElem.querySelector('#select-starting-res')?.addEventListener('change', (e) => {
        this.callbacks.onUpdateSettings({ startingResources: (e.target as HTMLSelectElement).value });
        soundManager.playClick();
      });

      this.rootElem.querySelector('#select-ai-diff')?.addEventListener('change', (e) => {
        this.callbacks.onUpdateSettings({ aiDifficulty: (e.target as HTMLSelectElement).value as AIDifficulty });
        soundManager.playClick();
      });

      this.rootElem.querySelector('#select-victory')?.addEventListener('change', (e) => {
        this.callbacks.onUpdateSettings({ victoryCondition: (e.target as HTMLSelectElement).value as VictoryConditionType });
        soundManager.playClick();
      });

      this.rootElem.querySelector('#lobby-ai-civ')?.addEventListener('change', (e) => {
        this.selectedAiCiv = (e.target as HTMLSelectElement).value as CivName;
      });

      this.rootElem.querySelector('#lobby-ai-diff')?.addEventListener('change', (e) => {
        this.selectedAiDiff = (e.target as HTMLSelectElement).value as AIDifficulty;
      });

      this.rootElem.querySelector('#btn-add-ai-enemy')?.addEventListener('click', () => {
        this.callbacks.onAddAi(this.selectedAiCiv, 2, this.selectedAiDiff);
        soundManager.playClick();
      });

      this.rootElem.querySelector('#btn-add-ai-ally')?.addEventListener('click', () => {
        this.callbacks.onAddAi(this.selectedAiCiv, 1, this.selectedAiDiff);
        soundManager.playClick();
      });

      this.rootElem.querySelectorAll('.btn-remove-ai').forEach(btn => {
        btn.addEventListener('click', (e) => {
          const aiId = (e.currentTarget as HTMLElement).getAttribute('data-id');
          if (aiId) {
            this.callbacks.onRemoveAi(aiId);
            soundManager.playClick();
          }
        });
      });

      this.rootElem.querySelectorAll('.btn-kick-player').forEach(btn => {
        btn.addEventListener('click', (e) => {
          const pid = (e.currentTarget as HTMLElement).getAttribute('data-id');
          if (pid) {
            this.callbacks.onKickPlayer?.(pid);
            soundManager.playClick();
          }
        });
      });

      this.rootElem.querySelector('#btn-start-match')?.addEventListener('click', () => {
        this.callbacks.onStartGame();
        soundManager.playOrder();
      });
    } else {
      this.rootElem.querySelector('#btn-toggle-ready')?.addEventListener('click', () => {
        this.callbacks.onUpdatePlayer({
          civ: (civSelect?.value as CivName) || me.civ,
          team: parseInt(teamSelect?.value || String(me.team), 10),
          isReady: !me.isReady
        });
        soundManager.playClick();
      });
    }

    this.rootElem.querySelector('#btn-leave-lobby')?.addEventListener('click', () => {
      this.callbacks.onLeave();
      soundManager.playClick();
    });
  }
}
