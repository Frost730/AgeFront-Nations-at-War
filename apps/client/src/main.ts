import {
  UnitData,
  BuildingData,
  ResourceNodeData,
  PlayerState,
  MapTile,
  BuildingType,
  UnitType,
  GameSettings,
  CivName,
  BUILDING_DEFINITIONS,
  TECHNOLOGIES,
  FormationType,
  UnitStance,
  MatchReplayRecorder,
  MatchReplayPlayer,
  MatchReplayData,
  MapType,
  ChatMessagePayload,
  GamePingPayload,
  escapeHtml
} from '@agefront/shared';
import { GameRenderer } from './rendering/renderer.js';
import { SelectionManager } from './controls/selectionManager.js';
import { InputHandler } from './controls/inputHandler.js';
import { Minimap } from './rendering/minimap.js';
import { HudView } from './ui/hud.js';
import { MainMenuView } from './ui/mainMenuView.js';
import { LobbyView } from './ui/lobbyView.js';
import { VictoryView } from './ui/victoryView.js';
import { ChatConsole } from './ui/chatConsole.js';
import { networkClient, GameStartData, SkirmishCommanderConfig } from './networking/networkClient.js';
import { soundManager } from './audio/soundManager.js';

class GameApp {
  private canvas: HTMLCanvasElement;
  private uiLayer: HTMLElement;

  private renderer: GameRenderer;
  private selection: SelectionManager;
  private inputHandler: InputHandler;
  private minimap: Minimap | null = null;
  private activeFormation: FormationType = 'line';
  private replayRecorder: MatchReplayRecorder | null = null;
  private replayPlayer: MatchReplayPlayer | null = null;
  private isReplaying: boolean = false;
  private replayPaused: boolean = false;
  private replaySpeed: number = 1;
  private replayAccumulator: number = 0;

  private hud: HudView;
  private mainMenu: MainMenuView;
  private lobbyView: LobbyView;
  private victoryView: VictoryView;
  private chatConsole: ChatConsole;
  private pauseModalElem: HTMLElement | null = null;

  // Active game state
  private inGame: boolean = false;
  private currentUnits: UnitData[] = [];
  private currentBuildings: BuildingData[] = [];
  private currentResourceNodes: ResourceNodeData[] = [];
  private currentPlayers: PlayerState[] = [];
  private activeMapWidth: number = 240;
  private activeMapHeight: number = 240;
  private activeMapTiles: MapTile[] = [];
  private myPlayerId: string = 'human_player';
  private myTeam: number = 1;
  private idleWorkerCursor: number = 0;
  private lastAlertPos: { x: number; y: number } | null = null;

  private lastTime: number = 0;
  private matchStartTime: number = 0;
  private latestElapsedSec: number = 0;

  constructor() {
    this.canvas = document.getElementById('render-canvas') as HTMLCanvasElement;
    this.uiLayer = document.getElementById('ui-layer') as HTMLElement;

    this.renderer = new GameRenderer(this.canvas);
    this.applySavedPreferences();
    this.selection = new SelectionManager();

    this.inputHandler = new InputHandler(this.canvas, this.renderer, this.selection, {
      dispatchMove: (unitIds, target) => {
        networkClient.sendCommand({ type: 'MOVE', unitIds, target, formation: this.activeFormation });
      },
      dispatchAttack: (unitIds, targetEntityId) => {
        networkClient.sendCommand({ type: 'ATTACK', unitIds, targetEntityId });
      },
      dispatchGather: (unitIds, resourceNodeId) => {
        networkClient.sendCommand({ type: 'GATHER', unitIds, resourceNodeId });
      },
      dispatchBuild: (unitIds, buildingType, position) => {
        networkClient.sendCommand({ type: 'BUILD', unitIds, buildingType, position });
      },
      dispatchRepair: (unitIds, buildingId) => {
        networkClient.sendCommand({ type: 'REPAIR', unitIds, buildingId });
      },
      dispatchSetRallyPoint: (buildingId, point, targetEntityId, targetType) => {
        networkClient.sendCommand({ type: 'SET_RALLY_POINT', buildingId, point, targetEntityId, targetType });
      }
    });

    this.inputHandler.onPlacementChanged = (type) => {
      this.hud.setPlacementActive(type);
    };
    this.inputHandler.onPlacementError = (msg) => {
      this.hud.showNotification(msg);
    };
    this.inputHandler.onRallyPointSet = (bldg, _pt, desc) => {
      const bdef = BUILDING_DEFINITIONS[bldg.type];
      this.hud.showNotification(`🚩 Checkpoint set for ${bdef?.name || 'Building'} (${desc})`);
    };
    this.inputHandler.onCycleIdleWorker = () => {
      this.selectNextIdleWorker();
    };
    this.inputHandler.onSelectAllMilitary = () => {
      this.selectAllCombatMilitary();
    };
    this.inputHandler.onTogglePause = () => {
      this.togglePauseModal();
    };
    this.inputHandler.onDeleteSelected = () => {
      this.deleteSelectedEntities();
    };

    this.hud = new HudView(this.uiLayer, {
      onStartPlacement: (type: BuildingType) => {
        this.inputHandler.startPlacement(type);
      },
      onCancelPlacement: () => {
        this.inputHandler.cancelPlacement();
      },
      onTrainUnit: (buildingId: string, unitType: UnitType) => {
        networkClient.sendCommand({ type: 'TRAIN_UNIT', buildingId, unitType });
        soundManager.playTrainUnit();
      },
      onResearchTech: (buildingId: string, techId: string) => {
        networkClient.sendCommand({ type: 'RESEARCH_TECH', buildingId, techId });
        soundManager.playClick();
      },
      onTradeCommodity: (buyResource, sellResource, buyAmount, sellAmount) => {
        networkClient.sendCommand({
          type: 'TRADE_COMMODITY',
          buyResource,
          sellResource,
          buyAmount,
          sellAmount
        });
      },
      onAdvanceAge: (buildingId: string) => {
        networkClient.sendCommand({ type: 'ADVANCE_AGE', buildingId });
        soundManager.playAgeUp();
      },
      onCancelProduction: (buildingId: string, queueIndex: number) => {
        networkClient.sendCommand({ type: 'CANCEL_PRODUCTION', buildingId, queueIndex });
        soundManager.playClick();
      },
      onSelectIdleWorker: () => {
        this.selectNextIdleWorker();
      },
      onSelectAllMilitary: () => {
        this.selectAllCombatMilitary();
      },
      onSetStance: (stance: UnitStance) => {
        const militaryIds = this.currentUnits
          .filter(u => this.selection.selectedIds.has(u.id) && u.ownerId === this.myPlayerId && u.type !== 'worker' && u.state !== 'dead')
          .map(u => u.id);
        if (militaryIds.length > 0) {
          networkClient.sendCommand({ type: 'SET_STANCE', unitIds: militaryIds, stance });
          soundManager.playClick();
        }
      },
      onSetFormation: (formation: FormationType) => {
        this.activeFormation = formation;
        soundManager.playClick();
      },
      onToggleAutoExplore: (unitIds: string[], enabled?: boolean) => {
        networkClient.sendCommand({ type: 'TOGGLE_AUTO_EXPLORE', unitIds, enabled });
        soundManager.playClick();
      },
      onAssignWorkersToBuild: (buildingId: string) => {
        const target = this.currentBuildings.find(b => b.id === buildingId);
        const candidates = this.currentUnits
          .filter(u => u.ownerId === this.myPlayerId && u.type === 'worker' && u.state !== 'dead' && (u.state === 'idle' || u.state === 'gathering'))
          .sort((a, b) => {
            if (!target) return 0;
            const tx = target.x + target.width / 2;
            const ty = target.y + target.height / 2;
            return Math.hypot(a.x - tx, a.y - ty) - Math.hypot(b.x - tx, b.y - ty);
          })
          .slice(0, 3);
        const fallback = candidates.length > 0
          ? candidates
          : this.currentUnits
              .filter(u => u.ownerId === this.myPlayerId && u.type === 'worker' && u.state !== 'dead')
              .slice(0, 3);
        const workerIds = fallback.map(w => w.id);
        if (workerIds.length > 0) {
          networkClient.sendCommand({ type: 'REPAIR', unitIds: workerIds, buildingId });
        }
      },
      onOpenMenu: () => {
        this.togglePauseModal();
      },
      onTransferResources: (recipientId, resource, amount) => {
        networkClient.sendCommand({ type: 'TRANSFER_RESOURCES', recipientId, resource, amount });
      },
      onDeleteSelected: () => {
        this.deleteSelectedEntities();
      },
      onSendPing: () => {
        const tx = this.renderer.cameraController.target.x;
        const tz = this.renderer.cameraController.target.z;
        const me = this.currentPlayers.find(p => p.id === this.myPlayerId);
        this.minimap?.addPing(tx, tz, me?.color || '#facc15');
        networkClient.sendPing(tx, tz);
      },
      onJumpToAlert: () => {
        if (this.lastAlertPos) {
          this.renderer.cameraController.jumpTo(this.lastAlertPos.x, this.lastAlertPos.y);
        } else {
          this.hud.showNotification('ℹ️ No active combat alerts.');
        }
      }
    });

    this.inputHandler.onResourceHover = (x, y, node) => this.hud.showResourceHoverTooltip(x, y, node);
    this.inputHandler.onResourceHoverEnd = () => this.hud.hideResourceHoverTooltip();
    this.inputHandler.onResourceSelect = (node) => this.hud.showResourceDetails(node);

    this.mainMenu = new MainMenuView(this.uiLayer, {
      onPlayReplay: (data: MatchReplayData) => {
        this.startReplayMode(data);
      },
      onStartSinglePlayer: (roster, settings) => {
        this.startSinglePlayerGame(roster, settings);
      },
      onHostLan: (name, civ) => {
        this.hostLanGame(name, civ);
      },
      onJoinLan: (serverAddress, name, civ) => {
        this.joinLanGame(serverAddress, name, civ);
      },
      onRequestJoinLan: (serverAddress, name, civ, roomCode) => {
        this.requestJoinLanGame(serverAddress, name, civ, roomCode);
      },
      onCancelJoinRequest: (requestId) => {
        networkClient.cancelJoinRequest(requestId);
      },
      onSettingsChanged: (prefs) => {
        this.renderer.setQuality(prefs.quality);
        this.renderer.setShadowsEnabled(prefs.shadowsEnabled);
        this.renderer.cameraController.setEdgePanEnabled(prefs.edgePanEnabled);
        this.renderer.cameraController.setPanSpeed(prefs.panSpeed);
      }
    });

    this.lobbyView = new LobbyView(this.uiLayer, {
      onUpdatePlayer: (data) => {
        networkClient.updatePlayer(data);
      },
      onUpdateSettings: (settings) => {
        networkClient.updateLobbySettings(settings);
      },
      onAddAi: (civ, team, difficulty) => {
        networkClient.addAi(civ, team, difficulty);
      },
      onRemoveAi: (aiId) => {
        networkClient.removeAi(aiId);
      },
      onKickPlayer: (playerId) => {
        networkClient.kickPlayer(playerId);
      },
      onStartGame: () => {
        networkClient.startGame();
      },
      onLeave: () => {
        networkClient.stop();
        this.lobbyView.hide();
        this.mainMenu.show();
      },
      onApproveJoin: (requestId) => {
        networkClient.approveJoin(requestId);
      },
      onDeclineJoin: (requestId) => {
        networkClient.declineJoin(requestId);
      },
      onSetApprovalRequired: (requireApproval) => {
        networkClient.setApprovalRequired(requireApproval);
      },
      onSetPrivate: (isPrivate) => {
        networkClient.setPrivate(isPrivate);
      }
    });
    this.lobbyView.hide();

    this.victoryView = new VictoryView(this.uiLayer, {
      onDownloadReplay: () => {
        let json: string | null = null;
        if (this.replayRecorder && networkClient.isSinglePlayer) {
          const recorded = networkClient.getLocalReplayCommands();
          if (recorded.length > 0 && this.replayRecorder.getReplayData().commands.length === 0) {
            for (const c of recorded) {
              this.replayRecorder.recordCommand(c.tick, c.playerId, c.command);
            }
          }
          json = this.replayRecorder.exportToJson();
        }
        if (!json) {
          json = this.replayRecorder?.exportToJson() || localStorage.getItem('last_afr_replay');
        }
        if (!json) {
          this.hud.showNotification('⚠️ No recorded replay available for this match.');
          return;
        }
        const blob = new Blob([json], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `AgeFront_Match_${Date.now()}.afr`;
        a.click();
        URL.revokeObjectURL(url);
      },
      onRematch: () => {
        this.victoryView.hide();
        this.endGame();
      },
      onMainMenu: () => {
        this.victoryView.hide();
        this.endGame();
      }
    });

    this.chatConsole = new ChatConsole(this.uiLayer, {
      onSubmit: (text) => {
        const result = networkClient.executeCheat(text);
        if (result.success && result.effect === 'reveal_map') {
          if (this.renderer.fogOfWar) {
            this.renderer.fogOfWar.revealAll();
          }
        }
        return result;
      },
      onSendChat: (channel, text) => {
        networkClient.sendChat(channel, text);
      },
      onNotification: (msg) => {
        this.hud.showNotification(msg, 4000);
      },
      onOpen: () => {
        this.renderer.cameraController.clearKeys();
      }
    });

    this.setupNetworkCallbacks();

    this.lastTime = performance.now();
    requestAnimationFrame((t) => this.loop(t));
  }

  private applySavedPreferences(): void {
    try {
      const q = localStorage.getItem('agefront_gfx_quality');
      if (q === 'low' || q === 'medium' || q === 'high') {
        this.renderer.setQuality(q);
      }
      const sh = localStorage.getItem('agefront_gfx_shadows');
      if (sh !== null) {
        this.renderer.setShadowsEnabled(sh !== 'false');
      }
    } catch {}
  }

  private selectAllCombatMilitary(): void {
    const military = this.currentUnits.filter(
      u => u.ownerId === this.myPlayerId && u.type !== 'worker' && u.type !== 'trade_cart' && u.state !== 'dead'
    );
    if (military.length > 0) {
      this.selection.selectMultiple(military.map(u => u.id));
      this.hud.showNotification(`📯 Selected ${military.length} combat units!`);
    } else {
      this.hud.showNotification('ℹ️ No active combat units in your regiment.');
    }
  }

  private deleteSelectedEntities(): void {
    const ids = Array.from(this.selection.selectedIds);
    if (ids.length === 0) return;
    const ownedIds = ids.filter(id => {
      const u = this.currentUnits.find(unit => unit.id === id);
      if (u) return u.ownerId === this.myPlayerId && u.state !== 'dead';
      const b = this.currentBuildings.find(bldg => bldg.id === id);
      if (b) return b.ownerId === this.myPlayerId;
      return false;
    });
    if (ownedIds.length === 0) return;
    networkClient.sendCommand({ type: 'DELETE_ENTITIES', entityIds: ownedIds });
    this.selection.clear();
    this.hud.showNotification(`Disbanded ${ownedIds.length} selected entity(s).`);
  }

  private togglePauseModal(): void {
    if (!this.inGame) return;
    if (this.pauseModalElem) {
      this.pauseModalElem.remove();
      this.pauseModalElem = null;
      return;
    }

    const modal = document.createElement('div');
    modal.className = 'modal-backdrop interactive aoe-wood-backdrop';
    modal.style.cssText = 'position: fixed; inset: 0; display: flex; align-items: center; justify-content: center; z-index: 2200; background: rgba(10, 6, 3, 0.72);';
    modal.innerHTML = `
      <div class="aoe-parchment-card" style="width: 380px; max-width: 92vw; padding: 26px; text-align: center; display: flex; flex-direction: column; gap: 14px;">
        <h2 class="cinzel" style="font-size: 20px; color: #451a03; margin: 0; font-weight: 800;">MATCH MENU</h2>
        <div style="font-size: 12px; color: #5c3a1e;">
          ${networkClient.isSinglePlayer ? 'Single-player skirmish controls' : 'Multiplayer matches continue running while this menu is open.'}
        </div>
        <button id="btn-pause-resume" class="aoe-btn-crimson" style="padding: 10px; font-size: 13px;">Resume Match</button>
        <button id="btn-pause-leave" class="aoe-btn-crimson" style="padding: 10px; font-size: 13px;">Return to Main Menu</button>
      </div>
    `;
    modal.addEventListener('wheel', (e) => e.stopPropagation());
    modal.addEventListener('click', (e) => {
      if (e.target === modal) this.togglePauseModal();
    });
    modal.querySelector('#btn-pause-resume')?.addEventListener('click', () => {
      soundManager.playClick();
      this.togglePauseModal();
    });
    modal.querySelector('#btn-pause-leave')?.addEventListener('click', () => {
      soundManager.playClick();
      this.togglePauseModal();
      this.endGame();
    });
    this.uiLayer.appendChild(modal);
    this.pauseModalElem = modal;
  }

  private setupNetworkCallbacks(): void {
    networkClient.onLobbyState = (state) => {
      if (networkClient.myPlayerId) {
        this.lobbyView.setMyPlayerId(networkClient.myPlayerId);
      }
      this.lobbyView.update(state);
    };

    networkClient.onRoomList = (rooms) => {
      this.mainMenu.setDiscoveredRooms(rooms);
    };

    networkClient.onJoinPending = (data) => {
      this.mainMenu.setJoinPending(data.requestId, data.hostName, data.roomCode);
    };

    networkClient.onJoinApproved = (_data) => {
      soundManager.playOrder();
      this.mainMenu.hide();
      if (networkClient.myPlayerId) {
        this.lobbyView.setMyPlayerId(networkClient.myPlayerId);
      }
      this.lobbyView.show();
    };

    networkClient.onJoinDeclined = (data) => {
      this.mainMenu.setJoinDeclined(data.reason || 'Host declined your request to join the match.');
    };

    networkClient.onJoinRequested = (_request) => {
      soundManager.playOrder();
    };

    networkClient.onLobbyError = (msg) => {
      this.hud.showNotification(`⚠️ ${escapeHtml(msg)}`, 5000);
      this.mainMenu.setJoinDeclined(msg);
    };

    networkClient.onKicked = (reason) => {
      this.endGame();
      this.mainMenu.setConnectionStatus('disconnected', reason || 'You were removed from the lobby by the host.');
    };

    networkClient.onServerNotice = (msg) => {
      if (this.inGame) {
        this.hud.showNotification(`ℹ️ ${msg}`, 4500);
        this.chatConsole.addLogMessage('system', msg);
      } else {
        this.mainMenu.setConnectionStatus('notice', msg);
      }
    };

    networkClient.onConnectionStatus = (status, detail) => {
      if (this.inGame) {
        if (status === 'disconnected' || status === 'reconnecting' || status === 'error' || status === 'failed') {
          this.hud.showNotification(`🔌 ${detail || status}`, 5000);
        } else if (status === 'connected' && detail) {
          this.hud.showNotification(`✅ ${detail}`, 3000);
        }
      } else {
        this.mainMenu.setConnectionStatus(status, detail);
      }
    };

    networkClient.onChatMessage = (msg: ChatMessagePayload) => {
      this.chatConsole.addChatMessage(msg);
      if (msg.senderId !== this.myPlayerId) {
        this.hud.showNotification(`💬 ${msg.senderName}: ${msg.text}`, 3500);
      }
    };

    networkClient.onGamePing = (ping: GamePingPayload) => {
      this.minimap?.addPing(ping.x, ping.y, ping.color || '#facc15');
      this.lastAlertPos = { x: ping.x, y: ping.y };
      this.hud.showNotification(`📯 ${ping.senderName} pinged the map!`, 3000);
    };

    networkClient.onGameStart = (data: GameStartData) => {
      this.handleGameStart(data);
    };

    networkClient.onGameSnapshot = (snapshot) => {
      this.handleGameSnapshot(snapshot);
    };
  }

  private startSinglePlayerGame(
    roster: SkirmishCommanderConfig[],
    settings: GameSettings
  ): void {
    this.mainMenu.hide();
    const human = roster.find(p => !p.isAi) || roster[0];
    this.myPlayerId = human.id || 'human_player';
    this.myTeam = human.team || 1;
    this.inputHandler.setPlayerInfo(this.myPlayerId, this.myTeam);
    networkClient.startSinglePlayer(roster, settings);
  }

  private hostLanGame(name: string, civ: CivName): void {
    this.mainMenu.hide();
    const serverUrl = window.location.origin;
    networkClient.connect(serverUrl);
    networkClient.joinLobby(name, civ, 1);
    this.lobbyView.show();
  }

  private joinLanGame(serverAddress: string, name: string, civ: CivName): void {
    this.mainMenu.hide();
    networkClient.connect(serverAddress);
    networkClient.joinLobby(name, civ, 1);
    this.lobbyView.show();
  }

  private requestJoinLanGame(serverAddress: string, name: string, civ: CivName, roomCode: string): void {
    networkClient.connect(serverAddress);
    networkClient.requestJoin(name, civ, 1, roomCode);
  }

  private disposeMinimap(): void {
    if (this.minimap) {
      this.minimap.dispose();
      this.minimap = null;
    }
    const minimapContainer = this.hud.getMinimapContainer();
    minimapContainer.innerHTML = '';
  }

  private startReplayMode(replayData: MatchReplayData): void {
    this.mainMenu.hide();
    this.lobbyView.hide();
    this.victoryView.hide();
    this.hud.show();
    this.selection.clear();
    this.inGame = true;
    this.isReplaying = true;
    this.replayPaused = false;
    this.replaySpeed = 1;
    this.replayAccumulator = 0;
    this.replayPlayer = new MatchReplayPlayer(replayData);
    this.chatConsole.setGameState(false, false);

    const firstPlayer = replayData.initialPlayers[0];
    this.myPlayerId = firstPlayer.id;
    this.myTeam = firstPlayer.team;
    this.inputHandler.setPlayerInfo(this.myPlayerId, this.myTeam);

    const snap = this.replayPlayer.sim.getSnapshot();
    this.currentUnits = snap.units;
    this.currentBuildings = snap.buildings;
    this.currentResourceNodes = snap.resourceNodes;
    this.currentPlayers = snap.players;
    this.activeMapWidth = this.replayPlayer.sim.mapData.width;
    this.activeMapHeight = this.replayPlayer.sim.mapData.height;
    this.activeMapTiles = this.replayPlayer.sim.mapData.tiles;
    this.inputHandler.activeUnitsForSelection = this.currentUnits;
    this.inputHandler.activeBuildingsForSelection = this.currentBuildings;
    this.inputHandler.activeResourcesForSelection = this.currentResourceNodes;
    this.inputHandler.setMapData(this.activeMapWidth, this.activeMapHeight, this.activeMapTiles);

    const replayMapType: MapType = (this.replayPlayer.sim.settings?.mapType as MapType) || 'green_frontier';
    this.renderer.initMap(
      this.activeMapWidth,
      this.activeMapHeight,
      this.activeMapTiles,
      this.currentResourceNodes,
      this.myTeam,
      replayMapType
    );

    this.disposeMinimap();
    this.minimap = new Minimap(
      this.hud.getMinimapContainer(),
      this.activeMapWidth,
      this.activeMapHeight,
      this.activeMapTiles,
      (worldX, worldZ) => this.renderer.cameraController.jumpTo(worldX, worldZ),
      replayMapType
    );

    this.hud.showReplayControls(
      (isPaused) => {
        this.replayPaused = isPaused;
        if (!isPaused && this.replayPlayer && this.replayPlayer.isFinished) {
          this.replayPlayer.reset();
          this.syncReplaySnapshot();
        }
      },
      (speed) => {
        this.replaySpeed = speed;
      },
      (fraction) => {
        if (!this.replayPlayer) return;
        const targetTick = Math.round(fraction * this.replayPlayer.replayData.totalTicks);
        this.replayPlayer.seek(targetTick);
        this.syncReplaySnapshot();
      },
      () => {
        if (!this.replayPlayer) return;
        this.replayPlayer.reset();
        this.replayPaused = false;
        this.syncReplaySnapshot();
        this.hud.showNotification('⏮ Replay restarted from beginning.');
      },
      () => {
        this.endGame();
      }
    );
    this.hud.showNotification('Match Replay Mode Loaded (.afr)');
  }

  private syncReplaySnapshot(): void {
    if (!this.replayPlayer) return;
    const snap = this.replayPlayer.sim.getSnapshot();
    this.currentUnits = snap.units;
    this.currentBuildings = snap.buildings;
    this.currentPlayers = snap.players;
    this.inputHandler.activeUnitsForSelection = this.currentUnits;
    this.inputHandler.activeBuildingsForSelection = this.currentBuildings;
    this.hud.updateReplayTime(
      this.replayPlayer.currentTick * 0.05,
      this.replayPlayer.replayData.totalTicks * 0.05,
      this.replayPaused
    );
  }

  private applyTerritoryGrid(grid?: number[]): void {
    if (!grid || this.activeMapTiles.length === 0) return;
    const len = Math.min(grid.length, this.activeMapTiles.length);
    for (let i = 0; i < len; i++) {
      const team = grid[i];
      this.activeMapTiles[i].territoryTeam = team > 0 ? team : undefined;
    }
    this.renderer.updateTerritory(this.activeMapTiles, this.currentPlayers);
  }

  private handleGameStart(data: GameStartData): void {
    this.mainMenu.hide();
    this.lobbyView.hide();
    this.victoryView.hide();
    this.hud.show();
    this.selection.clear();
    this.isReplaying = false;
    this.replayPlayer = null;
    this.hud.hideReplayControls();
    this.inGame = true;
    this.matchStartTime = performance.now();
    this.latestElapsedSec = 0;
    this.lastAlertPos = null;
    this.idleWorkerCursor = 0;
    this.chatConsole.setGameState(true, networkClient.isSinglePlayer);
    this.replayRecorder = new MatchReplayRecorder(
      `match_${Date.now()}`,
      data.settings,
      data.players.map(p => ({
        id: p.id,
        name: p.name,
        team: p.team,
        civ: p.civ,
        color: p.color,
        isAi: p.isAi
      }))
    );

    const me = (data.yourPlayerId ? data.players.find(p => p.id === data.yourPlayerId) : null) ||
      (networkClient.myPlayerId ? data.players.find(p => p.id === networkClient.myPlayerId) : null) ||
      data.players.find(p => !p.isAi) ||
      data.players[0];

    this.myPlayerId = me.id;
    this.myTeam = me.team;
    this.inputHandler.setPlayerInfo(this.myPlayerId, this.myTeam);

    const mapData = data.mapTiles;
    if (!mapData) {
      this.hud.showNotification('⚠️ Failed to load map terrain data.');
      return;
    }

    this.activeMapWidth = mapData.width;
    this.activeMapHeight = mapData.height;
    this.activeMapTiles = mapData.tiles;

    this.currentUnits = data.units;
    this.currentBuildings = data.buildings;
    this.currentResourceNodes = data.resourceNodes;
    this.currentPlayers = data.players;
    this.inputHandler.activeUnitsForSelection = this.currentUnits;
    this.inputHandler.activeBuildingsForSelection = this.currentBuildings;
    this.inputHandler.activeResourcesForSelection = this.currentResourceNodes;
    this.inputHandler.setMapData(this.activeMapWidth, this.activeMapHeight, this.activeMapTiles);

    const activeMapType: MapType = (data.settings?.mapType as MapType) || 'green_frontier';

    this.renderer.initMap(
      this.activeMapWidth,
      this.activeMapHeight,
      this.activeMapTiles,
      data.resourceNodes,
      this.myTeam,
      activeMapType
    );

    if (data.clearedWoodTiles) {
      for (const [tx, ty] of data.clearedWoodTiles) {
        const idx = ty * this.activeMapWidth + tx;
        if (this.activeMapTiles[idx]) {
          this.activeMapTiles[idx].terrain = activeMapType === 'desert_oasis' ? 'sand' : 'grass';
        }
        this.renderer.clearWoodTile(tx, ty);
      }
    }
    if (data.territoryGrid) {
      this.applyTerritoryGrid(data.territoryGrid);
    } else if (data.territoryDelta && data.territoryDelta.length > 0) {
      for (const [tx, ty, team] of data.territoryDelta) {
        const idx = ty * this.activeMapWidth + tx;
        if (this.activeMapTiles[idx]) {
          this.activeMapTiles[idx].territoryTeam = team > 0 ? team : undefined;
        }
      }
      this.renderer.updateTerritory(this.activeMapTiles, this.currentPlayers);
    }

    this.disposeMinimap();
    this.minimap = new Minimap(
      this.hud.getMinimapContainer(),
      this.activeMapWidth,
      this.activeMapHeight,
      this.activeMapTiles,
      (worldX, worldZ) => {
        this.renderer.cameraController.jumpTo(worldX, worldZ);
      },
      activeMapType
    );

    const myTC = data.buildings.find(b => b.ownerId === this.myPlayerId && b.type === 'town_centre');
    if (myTC) {
      this.renderer.cameraController.jumpTo(myTC.x + myTC.width / 2, myTC.y + myTC.height / 2);
    }

    soundManager.startAmbientMusic();
    if (data.isResync) {
      this.hud.showNotification('🔄 Reconnected and resynchronized with match!', 3500);
    }
  }

  private handleGameSnapshot(snapshot: any): void {
    this.currentUnits = snapshot.units;
    this.currentBuildings = snapshot.buildings;
    this.currentResourceNodes = snapshot.resourceNodes;
    this.currentPlayers = snapshot.players;

    this.inputHandler.activeUnitsForSelection = this.currentUnits;
    this.inputHandler.activeBuildingsForSelection = this.currentBuildings;
    this.inputHandler.activeResourcesForSelection = this.currentResourceNodes;

    if (snapshot.clearedWoodTiles && snapshot.clearedWoodTiles.length > 0) {
      for (const [tx, ty] of snapshot.clearedWoodTiles as [number, number][]) {
        const idx = ty * this.activeMapWidth + tx;
        if (this.activeMapTiles[idx]) {
          this.activeMapTiles[idx].terrain = 'grass';
        }
        this.renderer.clearWoodTile(tx, ty);
      }
    }

    if (snapshot.territoryGrid) {
      this.applyTerritoryGrid(snapshot.territoryGrid);
    } else if (snapshot.territoryDelta && snapshot.territoryDelta.length > 0) {
      for (const [tx, ty, team] of snapshot.territoryDelta as [number, number, number][]) {
        const idx = ty * this.activeMapWidth + tx;
        if (this.activeMapTiles[idx]) {
          this.activeMapTiles[idx].territoryTeam = team > 0 ? team : undefined;
        }
      }
      this.renderer.updateTerritory(this.activeMapTiles, this.currentPlayers);
    }

    const me = this.currentPlayers.find(p => p.id === this.myPlayerId) || this.currentPlayers[0];

    const idleCount = this.currentUnits.filter(
      u => u.ownerId === this.myPlayerId && u.type === 'worker' && u.state === 'idle'
    ).length;

    const myTC = this.currentBuildings.find(b => b.ownerId === this.myPlayerId && b.type === 'town_centre');

    if (typeof snapshot.tick === 'number' && Number.isFinite(snapshot.tick)) {
      this.latestElapsedSec = snapshot.tick * 0.05;
    } else {
      this.latestElapsedSec = (performance.now() - this.matchStartTime) / 1000;
    }

    if (me) {
      this.hud.updatePlayerStats(
        me,
        idleCount,
        myTC?.id,
        this.currentPlayers,
        this.currentUnits,
        this.currentBuildings,
        this.latestElapsedSec,
        this.currentResourceNodes
      );
    }

    if (snapshot.events) {
      for (const ev of snapshot.events) {
        if (ev.type === 'ATTACK_HIT') {
          const attacker = this.currentUnits.find(u => u.id === ev.attackerId);
          soundManager.playCombatHit(attacker?.type || 'basic_infantry');
          this.renderer.spawnAttackVisual(ev.attackerId, ev.targetId, this.currentUnits, this.currentBuildings);
          const victimUnit = this.currentUnits.find(u => u.id === ev.targetId && u.ownerId === this.myPlayerId);
          const victimBldg = this.currentBuildings.find(b => b.id === ev.targetId && b.ownerId === this.myPlayerId);
          if (victimUnit) {
            this.lastAlertPos = { x: victimUnit.x, y: victimUnit.y };
          } else if (victimBldg) {
            this.lastAlertPos = { x: victimBldg.x + victimBldg.width / 2, y: victimBldg.y + victimBldg.height / 2 };
          }
        } else if (ev.type === 'AGE_ADVANCED') {
          if (ev.playerId === this.myPlayerId) {
            soundManager.playAgeUp();
            this.hud.showNotification(`👑 Civilization advanced to ${ev.newAge}!`);
          } else {
            const advPlayer = this.currentPlayers.find(p => p.id === ev.playerId);
            if (advPlayer) {
              this.hud.showNotification(`ℹ️ ${advPlayer.name} has advanced to ${ev.newAge}.`);
            }
          }
        } else if (ev.type === 'TECH_RESEARCHED') {
          if (ev.playerId === this.myPlayerId) {
            const techName = TECHNOLOGIES[ev.techId]?.name || ev.techId;
            soundManager.playClick();
            this.hud.showNotification(`🔬 Technology Researched: ${techName}!`);
          }
        } else if (ev.type === 'BUILDING_COMPLETED') {
          const b = this.currentBuildings.find(item => item.id === ev.buildingId);
          if (b && b.ownerId === this.myPlayerId) {
            soundManager.playBuild();
            this.hud.showNotification(`🏛️ Construction complete: ${BUILDING_DEFINITIONS[b.type]?.name || 'Building'}!`);
          }
        } else if (ev.type === 'TRADE_COMPLETED') {
          if (ev.ownerId === this.myPlayerId) {
            soundManager.playCoin();
            this.renderer.spawnFloatingText(ev.x, ev.y, `+${ev.goldEarned} 🪙`, '#facc15');
            this.hud.showNotification(`💰 Caravan delivered trade goods: +${ev.goldEarned} Gold Revenue!`);
          }
        }

        if (ev.type === 'UNIT_SPAWNED') {
          if (ev.ownerId === this.myPlayerId) {
            soundManager.playTrainUnit();
            if (ev.unitType === 'worker') {
              this.hud.showNotification(`🧑‍🌾 Citizen Worker ready!`);
            } else if (ev.unitType === 'scout') {
              this.hud.showNotification(`🧭 Pathfinder Scout deployed!`);
            } else {
              const name = ev.unitType.replace(/_/g, ' ').replace(/\b\w/g, (c: string) => c.toUpperCase());
              this.hud.showNotification(`⚔️ ${name} deployed into service!`);
            }
          }
        } else if (ev.type === 'PLAYER_DEFEATED') {
          const isMe = ev.playerId === this.myPlayerId;
          if (isMe) {
            this.hud.showNotification(`⚠️ Your civilization has collapsed!`);
          } else {
            this.hud.showNotification(`🚩 Adversary Defeated: ${ev.playerName} has fallen!`);
          }
        } else if (ev.type === 'GAME_OVER') {
          const isVictory = me ? me.team === ev.winnerTeam : false;
          const durationSec = this.latestElapsedSec;
          if (isVictory) {
            soundManager.playVictory();
            this.hud.showNotification(`🏆 VICTORY! All enemy forces vanquished!`);
          } else {
            soundManager.playDefeat();
            this.hud.showNotification(`💀 DEFEAT! Your civilization was conquered.`);
          }

          if (this.replayRecorder && networkClient.isSinglePlayer) {
            const recorded = networkClient.getLocalReplayCommands();
            for (const c of recorded) {
              this.replayRecorder.recordCommand(c.tick, c.playerId, c.command);
            }
          }
          const replay = this.replayRecorder?.finalize(Math.round(durationSec * 20), ev.winnerTeam, ev.reason);
          if (replay) {
            try {
              localStorage.setItem('last_afr_replay', JSON.stringify(replay));
            } catch {}
          }

          this.victoryView.show(isVictory, ev.reason, me, durationSec);
        }
      }
    }

    const selectedUnits = this.currentUnits.filter(u => this.selection.selectedIds.has(u.id));
    const selectedBuildings = this.currentBuildings.filter(b => this.selection.selectedIds.has(b.id));
    if (me) {
      this.hud.updateSelection(selectedUnits, selectedBuildings, me);
    }
  }

  private selectNextIdleWorker(): void {
    const idleWorkers = this.currentUnits.filter(
      u => u.ownerId === this.myPlayerId && u.type === 'worker' && u.state === 'idle'
    );
    if (idleWorkers.length > 0) {
      const target = idleWorkers[this.idleWorkerCursor % idleWorkers.length];
      this.idleWorkerCursor = (this.idleWorkerCursor + 1) % idleWorkers.length;
      this.selection.selectSingle(target.id, 'unit');
      this.renderer.cameraController.jumpTo(target.x, target.y);
      soundManager.playSelect();
    } else {
      this.hud.showNotification('ℹ️ No idle workers.');
    }
  }

  private endGame(): void {
    this.inGame = false;
    if (this.pauseModalElem) {
      this.pauseModalElem.remove();
      this.pauseModalElem = null;
    }
    this.chatConsole.setGameState(false, false);
    soundManager.stopAmbientMusic();
    networkClient.stop();
    this.selection.clear();
    this.currentUnits = [];
    this.currentBuildings = [];
    this.currentResourceNodes = [];
    this.currentPlayers = [];
    this.activeMapTiles = [];
    this.inputHandler.activeUnitsForSelection = [];
    this.inputHandler.activeBuildingsForSelection = [];
    this.inputHandler.activeResourcesForSelection = [];
    this.hud.hide();
    this.hud.hideReplayControls();
    this.isReplaying = false;
    this.replayPlayer = null;
    this.disposeMinimap();
    this.renderer.clearGameScene();
    this.victoryView.hide();
    this.lobbyView.hide();
    this.mainMenu.show();
  }

  private loop(now: number): void {
    const dt = Math.min(0.1, (now - this.lastTime) / 1000);
    this.lastTime = now;

    if (this.inGame) {
      if (this.isReplaying && this.replayPlayer) {
        if (!this.replayPaused) {
          this.replayAccumulator += dt * this.replaySpeed;
          const tickStep = 0.05;
          let stepsTaken = 0;
          const maxStepsPerFrame = 16;

          while (this.replayAccumulator >= tickStep && stepsTaken < maxStepsPerFrame) {
            const hasMore = this.replayPlayer.step(tickStep);
            this.replayAccumulator -= tickStep;
            stepsTaken++;

            if (!hasMore) {
              this.replayPaused = true;
              this.replayAccumulator = 0;
              this.hud.showNotification('Replay Reached End of Match.');
              break;
            }
          }

          if (this.replayAccumulator > tickStep * 4) {
            this.replayAccumulator = 0;
          }

          if (stepsTaken > 0) {
            this.syncReplaySnapshot();
          }
        } else {
          this.hud.updateReplayTime(
            this.replayPlayer.currentTick * 0.05,
            this.replayPlayer.replayData.totalTicks * 0.05,
            true
          );
        }
      }

      this.renderer.updateEntities(
        this.currentUnits,
        this.currentBuildings,
        this.currentPlayers,
        this.selection.selectedIds,
        this.myPlayerId,
        this.myTeam,
        dt
      );
      this.renderer.render(dt);

      if (this.minimap && this.renderer.fogOfWar) {
        this.minimap.render(
          this.currentUnits,
          this.currentBuildings,
          this.currentResourceNodes,
          this.renderer.fogOfWar,
          this.renderer.cameraController.target.x,
          this.renderer.cameraController.target.z,
          this.myPlayerId,
          this.myTeam
        );
      }
    }

    requestAnimationFrame((t) => this.loop(t));
  }
}

window.addEventListener('DOMContentLoaded', () => {
  new GameApp();
});
