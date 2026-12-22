import {
  GameSettings,
  PlayerState,
  UnitData,
  BuildingData,
  ResourceNodeData,
  Vector2D,
  BuildingType,
  UnitType,
  ResourceType,
  CivName,
  AgeName,
  FormationType,
  UnitStance,
  AIDifficulty
} from '../types/game.js';
import { CommandPayload, ServerSnapshot, GameEvent } from '../types/network.js';
import { UNIT_DEFINITIONS } from '../constants/units.js';
import { BUILDING_DEFINITIONS } from '../constants/buildings.js';
import { CIVILIZATIONS } from '../constants/civilizations.js';
import { TECHNOLOGIES, AGE_ADVANCEMENT_REQUIREMENTS } from '../constants/technologies.js';
import { generateMap, GeneratedMap, PRNG } from './mapGenerator.js';
import { GridPathfinder } from './pathfinding.js';
import { SpatialUnitGrid } from './spatialGrid.js';

const MARKET_VALUE: Record<'food' | 'wood' | 'stone' | 'metal', number> = {
  food: 1.0,
  wood: 1.0,
  stone: 1.2,
  metal: 1.4
};

const WOOD_NODE_REGEX = /^res_wood_(\d+)_(\d+)$/;

export interface AICommanderState {
  playerId: string;
  rallyPoint: Vector2D;
  currentTactic: 'amassing' | 'assault' | 'harass' | 'defend' | 'counter' | 'retreat';
  nextWaveTick: number;
  waveNumber: number;
  assignedTargetId?: string;
  harassUnitIds: string[];
  lastHarassTick: number;
  lastAllyHelpTick: number;
  retreatEnteredTick?: number;
}


export function getAIDifficultyTier(difficulty?: AIDifficulty): 'easy' | 'standard' | 'tough' | 'toughest' {
  if (difficulty === 'toughest') return 'toughest';
  if (difficulty === 'tough' || difficulty === 'hard') return 'tough';
  if (difficulty === 'standard' || difficulty === 'medium') return 'standard';
  return 'easy';
}

export class SimulationEngine {
  public settings: GameSettings;
  public players: Map<string, PlayerState> = new Map();
  public units: Map<string, UnitData> = new Map();
  public buildings: Map<string, BuildingData> = new Map();
  public resourceNodes: Map<string, ResourceNodeData> = new Map();
  public mapData: GeneratedMap;
  public pathfinder: GridPathfinder;
  public spatialGrid: SpatialUnitGrid;
  private territoryDirty: boolean = true;

  public currentTick: number = 0;
  public isGameOver: boolean = false;
  public winnerTeam: number | null = null;
  public victoryReason: string = '';

  private pendingEvents: GameEvent[] = [];
  private unitIdCounter: number = 1000;
  private buildingIdCounter: number = 2000;
  private prodIdCounter: number = 1;
  private prng: PRNG;
  private aiStates: Map<string, AICommanderState> = new Map();
  public teamExploredGrids: Map<number, Uint8Array> = new Map();
  private teamDiscoveredEntities: Map<number, Set<string>> = new Map();
  private clearedWoodTiles: [number, number][] = [];
  private allClearedWoodTiles: [number, number][] = [];
  private prevTerritoryTeam: Uint8Array;
  private pendingTerritoryDelta: [number, number, number][] = [];
  private totalLandTiles: number = 0;
  private pathBackoffUntil: Map<string, number> = new Map();
  private pathBackoffStep: Map<string, number> = new Map();
  private lastPathDest: Map<string, { x: number; y: number }> = new Map();
  private unitTickAStarBudget: number = 12;
  private unitRepairResidue: Map<string, number> = new Map();
  public recordedCommands: { tick: number; playerId: string; command: CommandPayload }[] = [];

  public getAIState(playerId: string): AICommanderState | undefined {
    return this.aiStates.get(playerId);
  }

  public getReplayCommands(): { tick: number; playerId: string; command: CommandPayload }[] {
    return this.recordedCommands;
  }

  public getAllClearedWoodTiles(): [number, number][] {
    return this.allClearedWoodTiles;
  }

  public getTerritoryTeamGrid(): number[] {
    return Array.from(this.prevTerritoryTeam);
  }

  public getTerritoryCells(): [number, number, number][] {
    const w = this.mapData.width;
    const h = this.mapData.height;
    const cells: [number, number, number][] = [];
    for (let y = 0; y < h; y++) {
      const rowOffset = y * w;
      for (let x = 0; x < w; x++) {
        const team = this.prevTerritoryTeam[rowOffset + x];
        if (team > 0) cells.push([x, y, team]);
      }
    }
    return cells;
  }

  constructor(settings: GameSettings, initialPlayers: { id: string; name: string; team: number; civ: CivName; color: string; isAi: boolean; aiDifficulty?: AIDifficulty; difficulty?: AIDifficulty }[]) {
    this.settings = settings;
    this.prng = new PRNG(settings.seed);
    this.mapData = generateMap(settings.mapType, settings.mapSize, settings.seed, initialPlayers.length);
    this.pathfinder = new GridPathfinder(this.mapData.width, this.mapData.height);
    this.spatialGrid = new SpatialUnitGrid(this.mapData.width, this.mapData.height, 4);
    this.prevTerritoryTeam = new Uint8Array(this.mapData.width * this.mapData.height);

    // Initial walkability from map tiles
    for (let y = 0; y < this.mapData.height; y++) {
      for (let x = 0; x < this.mapData.width; x++) {
        const tile = this.mapData.tiles[y * this.mapData.width + x];
        this.pathfinder.setWalkable(x, y, tile.walkable);
        if (tile.terrain !== 'water' && tile.terrain !== 'mountain') {
          this.totalLandTiles++;
        }
      }
    }

    // Populate resource nodes
    for (const node of this.mapData.resourceNodes) {
      this.resourceNodes.set(node.id, { ...node });
      if (node.type === 'wood') {
        this.pathfinder.setWalkable(node.x, node.y, false);
      }
    }

    // Starting resource values based on game settings
    const startingResources = settings.startingResources === 'high'
      ? { food: 600, wood: 600, stone: 400, metal: 300, knowledge: 100 }
      : settings.startingResources === 'deathmatch'
      ? { food: 5000, wood: 5000, stone: 3000, metal: 3000, knowledge: 1000 }
      : { food: 250, wood: 250, stone: 100, metal: 50, knowledge: 0 };

    // Group starting positions by team so teammates start adjacent to each other on the map
    const sortedPlayers = [...initialPlayers].sort((a, b) => a.team - b.team);

    // Initialize players and starting bases
    sortedPlayers.forEach((p, index) => {
      const playerState: PlayerState = {
        id: p.id,
        name: p.name,
        team: p.team,
        civ: p.civ,
        color: p.color,
        isAi: p.isAi,
        aiDifficulty: p.aiDifficulty ?? p.difficulty ?? settings.aiDifficulty,
        age: 'Founding Age',
        resources: { ...startingResources },
        population: 4, // 3 workers + 1 scout
        maxPopulation: 25,
        researchedTechs: [],
        isDefeated: false,
        isVictorious: false,
        stats: {
          score: 100,
          enemiesDefeated: 0,
          buildingsConstructed: 1,
          resourcesGathered: { food: 0, wood: 0, stone: 0, metal: 0, knowledge: 0 },
          technologiesResearched: 0
        }
      };

      this.players.set(p.id, playerState);

      const startPos = this.mapData.startPositions[index % this.mapData.startPositions.length];
      this.spawnInitialBase(p.id, p.team, startPos);
    });

    for (let t = 1; t <= 8; t++) {
      this.teamExploredGrids.set(t, new Uint8Array(this.mapData.width * this.mapData.height));
      this.teamDiscoveredEntities.set(t, new Set());
    }
    this.updateExploration();
    this.recalculateTerritory();
  }

  private getOwnedUnits(playerId: string, unitIds: unknown, maxCount: number = 200): UnitData[] {
    if (!Array.isArray(unitIds)) return [];
    const out: UnitData[] = [];
    const seen = new Set<string>();
    const limit = Math.min(unitIds.length, maxCount);
    for (let i = 0; i < limit; i++) {
      const uid = unitIds[i];
      if (typeof uid !== 'string' || seen.has(uid)) continue;
      seen.add(uid);
      const u = this.units.get(uid);
      if (u && u.ownerId === playerId && u.state !== 'dead') {
        out.push(u);
      }
    }
    return out;
  }

  private canAfford(player: PlayerState, cost: { food: number; wood: number; stone: number; metal: number; knowledge: number }, popCost: number = 0): boolean {
    if (popCost > 0 && player.population + popCost > player.maxPopulation) return false;
    return (
      player.resources.food >= cost.food &&
      player.resources.wood >= cost.wood &&
      player.resources.stone >= cost.stone &&
      player.resources.metal >= cost.metal &&
      player.resources.knowledge >= cost.knowledge
    );
  }

  private spendResources(player: PlayerState, cost: { food: number; wood: number; stone: number; metal: number; knowledge: number }): void {
    player.resources.food -= cost.food;
    player.resources.wood -= cost.wood;
    player.resources.stone -= cost.stone;
    player.resources.metal -= cost.metal;
    player.resources.knowledge -= cost.knowledge;
  }

  private getEffectiveBuildingCost(player: PlayerState, type: BuildingType) {
    const base = BUILDING_DEFINITIONS[type].cost;
    const isEconomicCamp = type === 'lumber_camp' || type === 'quarry' || type === 'mining_camp';
    if (player.civ === 'Veyran Confederacy' && isEconomicCamp) {
      return {
        food: Math.round(base.food * 0.8),
        wood: Math.round(base.wood * 0.8),
        stone: Math.round(base.stone * 0.8),
        metal: Math.round(base.metal * 0.8),
        knowledge: Math.round(base.knowledge * 0.8)
      };
    }
    return base;
  }

  private getBuildingMaxHp(player: PlayerState | undefined, type: BuildingType): number {
    const def = BUILDING_DEFINITIONS[type];
    let hp = def.hp;
    if (player) {
      const civ = CIVILIZATIONS[player.civ];
      hp = Math.round(hp * (civ?.buildingHpMultiplier ?? 1.0));
      if (player.researchedTechs.includes('masonry')) {
        hp = Math.round(hp * (1 + (TECHNOLOGIES.masonry.effects.buildingHpBonus ?? 0.25)));
      }
    }
    return hp;
  }

  private getUnitMaxHp(player: PlayerState | undefined, unitType: UnitType): number {
    const udef = UNIT_DEFINITIONS[unitType];
    let hp = udef.hp;
    if (player) {
      // Ironvale Kingdom: Stronger Infantry (+15% HP)
      if (player.civ === 'Ironvale Kingdom' && (unitType === 'basic_infantry' || unitType === 'spearman' || unitType === 'advanced_unit')) {
        hp = Math.round(hp * 1.15);
      }
      if (unitType === 'cavalry' && player.researchedTechs.includes('barding_stirrups')) {
        hp = Math.round(hp * (1 + (TECHNOLOGIES.barding_stirrups.effects.cavalryHpBonus ?? 0.25)));
      }
    }
    return hp;
  }

  private getVisionBonus(player: PlayerState | undefined): number {
    if (!player) return 0;
    let bonus = 0;
    if (player.civ === 'Nambara Alliance') bonus += 3;
    if (player.researchedTechs.includes('cartography')) {
      bonus += TECHNOLOGIES.cartography.effects.visionBonus ?? 2;
    }
    return bonus;
  }

  private refundQueueItem(player: PlayerState, item: BuildingData['productionQueue'][number]): void {
    if (item.category === 'unit') {
      const udef = UNIT_DEFINITIONS[item.itemType as UnitType];
      if (udef) {
        player.resources.food += udef.cost.food;
        player.resources.wood += udef.cost.wood;
        player.resources.stone += udef.cost.stone;
        player.resources.metal += udef.cost.metal;
        player.resources.knowledge += udef.cost.knowledge;
        player.population = Math.max(0, player.population - udef.populationCost);
      }
    } else if (item.category === 'tech') {
      const tech = TECHNOLOGIES[item.itemType];
      if (tech) {
        player.resources.food += tech.cost.food;
        player.resources.wood += tech.cost.wood;
        player.resources.stone += tech.cost.stone;
        player.resources.metal += tech.cost.metal;
        player.resources.knowledge += tech.cost.knowledge;
      }
    } else if (item.category === 'age') {
      const matchedReq = Object.values(AGE_ADVANCEMENT_REQUIREMENTS).find(r => r.nextAge === item.itemType)
        || AGE_ADVANCEMENT_REQUIREMENTS[player.age];
      if (matchedReq) {
        player.resources.food += matchedReq.cost.food;
        player.resources.wood += matchedReq.cost.wood;
        player.resources.stone += matchedReq.cost.stone;
        player.resources.metal += matchedReq.cost.metal;
        player.resources.knowledge += matchedReq.cost.knowledge;
      }
    }
  }

  private removeDeadUnit(unitId: string): void {
    this.units.delete(unitId);
    this.pathBackoffUntil.delete(unitId);
    this.pathBackoffStep.delete(unitId);
    this.lastPathDest.delete(unitId);
    this.unitRepairResidue.delete(unitId);
  }

  private requestPathWithBackoff(unit: UnitData, destX: number, destY: number, maxSteps: number = 6000): boolean {
    const backoff = this.pathBackoffUntil.get(unit.id) ?? 0;
    const prevDest = this.lastPathDest.get(unit.id);
    const destMoved = !prevDest || Math.hypot(prevDest.x - destX, prevDest.y - destY) > 1.5;

    if (!destMoved && this.currentTick < backoff) {
      return false;
    }
    if (this.unitTickAStarBudget <= 0) {
      return false;
    }
    this.unitTickAStarBudget--;
    this.lastPathDest.set(unit.id, { x: destX, y: destY });
    const path = this.pathfinder.findPath(unit.x, unit.y, destX, destY, maxSteps);
    unit.path = path;
    if (path.length === 0 && Math.hypot(destX - unit.x, destY - unit.y) > 2.5) {
      const prevStep = this.pathBackoffStep.get(unit.id) ?? 20;
      const nextStep = Math.min(160, prevStep * 2);
      this.pathBackoffStep.set(unit.id, nextStep);
      this.pathBackoffUntil.set(unit.id, this.currentTick + nextStep);
    } else {
      this.pathBackoffStep.delete(unit.id);
      this.pathBackoffUntil.delete(unit.id);
    }
    return path.length > 0;
  }

  private updatePlayerScores(): void {
    const ages: AgeName[] = ['Founding Age', 'Kingdom Age', 'Imperial Age', 'Industrial Age'];
    const livingUnitCounts = new Map<string, number>();
    for (const u of this.units.values()) {
      if (u.state !== 'dead') {
        livingUnitCounts.set(u.ownerId, (livingUnitCounts.get(u.ownerId) || 0) + 1);
      }
    }
    for (const p of this.players.values()) {
      const rg = p.stats.resourcesGathered;
      const resTotal = rg.food + rg.wood + rg.stone + rg.metal + rg.knowledge;
      const ageIdx = Math.max(0, ages.indexOf(p.age));
      const unitCount = livingUnitCounts.get(p.id) || 0;
      p.stats.score = Math.round(
        100 +
        resTotal * 0.1 +
        p.stats.buildingsConstructed * 50 +
        p.stats.enemiesDefeated * 30 +
        p.stats.technologiesResearched * 100 +
        unitCount * 15 +
        ageIdx * 250
      );
    }
  }


  public isValidBuildingPlacement(type: BuildingType, px: number, py: number, minGap: number = 1): boolean {
    const def = BUILDING_DEFINITIONS[type];
    if (!def || !Number.isFinite(px) || !Number.isFinite(py)) return false;

    // Bounds check
    if (px < 1 || px + def.width >= this.mapData.width - 1 || py < 1 || py + def.height >= this.mapData.height - 1) {
      return false;
    }

    // Footprint walkability & terrain check (must not be mountain or water)
    for (let dx = 0; dx < def.width; dx++) {
      for (let dy = 0; dy < def.height; dy++) {
        const tx = px + dx;
        const ty = py + dy;
        if (!this.pathfinder.isWalkable(tx, ty)) {
          return false;
        }
        const tile = this.mapData.tiles[ty * this.mapData.width + tx];
        if (!tile || !tile.walkable || tile.terrain === 'mountain' || tile.terrain === 'water') {
          return false;
        }
      }
    }

    // Clearance gap check against existing buildings
    const isWallOrGate = type === 'wall' || type === 'gate';
    for (const b of this.buildings.values()) {
      const otherIsWallOrGate = b.type === 'wall' || b.type === 'gate';
      if (isWallOrGate && otherIsWallOrGate) {
        // Walls and gates can connect directly (gap = 0 allowed), but cannot overlap
        if (
          px < b.x + b.width &&
          px + def.width > b.x &&
          py < b.y + b.height &&
          py + def.height > b.y
        ) {
          return false;
        }
      } else {
        // Mandatory minimum clearance gap (at least minGap tiles between building footprints)
        if (
          px < b.x + b.width + minGap &&
          px + def.width + minGap > b.x &&
          py < b.y + b.height + minGap &&
          py + def.height + minGap > b.y
        ) {
          return false;
        }
      }
    }

    // Prevent building directly over active resource nodes
    for (const node of this.resourceNodes.values()) {
      if (node.amount > 0 && node.x >= px && node.x < px + def.width && node.y >= py && node.y < py + def.height) {
        return false;
      }
    }

    // Non-wall buildings cannot be placed directly adjacent to mountain cliffs or water edges
    if (!isWallOrGate) {
      for (let dx = -minGap; dx < def.width + minGap; dx++) {
        for (let dy = -minGap; dy < def.height + minGap; dy++) {
          const tx = px + dx;
          const ty = py + dy;
          if (tx >= 0 && tx < this.mapData.width && ty >= 0 && ty < this.mapData.height) {
            const tile = this.mapData.tiles[ty * this.mapData.width + tx];
            if (tile && (tile.terrain === 'mountain' || tile.terrain === 'water')) {
              return false;
            }
          }
        }
      }
    }

    return true;
  }

  private findSafeStartingBasePosition(preferredPos: Vector2D): Vector2D {
    const tcDef = BUILDING_DEFINITIONS.town_centre;
    const isSpotOpen = (x: number, y: number): boolean => {
      if (x < 4 || y < 4 || x + tcDef.width >= this.mapData.width - 4 || y + tcDef.height >= this.mapData.height - 4) {
        return false;
      }
      for (let dx = -2; dx < tcDef.width + 2; dx++) {
        for (let dy = -2; dy < tcDef.height + 2; dy++) {
          const tx = x + dx;
          const ty = y + dy;
          const tile = this.mapData.tiles[ty * this.mapData.width + tx];
          if (!tile || !tile.walkable || tile.terrain === 'mountain' || tile.terrain === 'water' || tile.elevation > 1) {
            return false;
          }
        }
      }
      return true;
    };

    if (isSpotOpen(preferredPos.x, preferredPos.y)) {
      return preferredPos;
    }

    for (let r = 1; r <= 20; r++) {
      for (let dx = -r; dx <= r; dx++) {
        for (let dy = -r; dy <= r; dy++) {
          if (Math.abs(dx) === r || Math.abs(dy) === r) {
            const candX = preferredPos.x + dx;
            const candY = preferredPos.y + dy;
            if (isSpotOpen(candX, candY)) {
              return { x: candX, y: candY };
            }
          }
        }
      }
    }
    return preferredPos;
  }

  private spawnInitialBase(ownerId: string, team: number, rawPos: Vector2D): void {
    const pos = this.findSafeStartingBasePosition(rawPos);
    // Spawn Town Centre (4x4)
    const ownerPlayer = this.players.get(ownerId);
    const tcMaxHp = this.getBuildingMaxHp(ownerPlayer, 'town_centre');
    const tcDef = BUILDING_DEFINITIONS.town_centre;
    const tcId = `bldg_${this.buildingIdCounter++}`;
    const tc: BuildingData = {
      id: tcId,
      type: 'town_centre',
      ownerId,
      team,
      x: pos.x,
      y: pos.y,
      width: tcDef.width,
      height: tcDef.height,
      hp: tcMaxHp,
      maxHp: tcMaxHp,
      isConstructed: true,
      constructionProgress: 100,
      productionQueue: [],
      rallyPoint: { x: pos.x + 5, y: pos.y + 2 },
      attackCooldown: 0
    };
    this.buildings.set(tcId, tc);

    // Block pathfinding for TC
    for (let dx = 0; dx < tc.width; dx++) {
      for (let dy = 0; dy < tc.height; dy++) {
        this.pathfinder.setWalkable(pos.x + dx, pos.y + dy, false);
      }
    }

    // Spawn 3 Workers
    for (let i = 0; i < 3; i++) {
      const uid = `unit_${this.unitIdCounter++}`;
      const workerDef = UNIT_DEFINITIONS.worker;
      this.units.set(uid, {
        id: uid,
        type: 'worker',
        ownerId,
        team,
        x: pos.x + 5,
        y: pos.y + i,
        hp: workerDef.hp,
        maxHp: workerDef.hp,
        state: 'idle',
        carriedResourceAmount: 0,
        attackCooldown: 0,
        gatherCooldown: 0,
        facingAngle: 0
      });
    }

    // Spawn 1 Scout
    const scoutId = `unit_${this.unitIdCounter++}`;
    const scoutDef = UNIT_DEFINITIONS.scout;
    this.units.set(scoutId, {
      id: scoutId,
      type: 'scout',
      ownerId,
      team,
      x: pos.x + 5,
      y: pos.y + 3,
      hp: scoutDef.hp,
      maxHp: scoutDef.hp,
      state: 'idle',
      carriedResourceAmount: 0,
      attackCooldown: 0,
      gatherCooldown: 0,
      facingAngle: 0
    });
  }

  // Execute client commands
  
  private calculateFormationPositions(units: UnitData[], target: Vector2D, formation: FormationType = 'line'): Map<string, Vector2D> {
    const result = new Map<string, Vector2D>();
    if (units.length === 0) return result;
    if (units.length === 1) {
      result.set(units[0].id, { x: target.x, y: target.y });
      return result;
    }

    const avgX = units.reduce((acc, u) => acc + u.x, 0) / units.length;
    const avgY = units.reduce((acc, u) => acc + u.y, 0) / units.length;
    let heading = Math.atan2(target.y - avgY, target.x - avgX);
    if (Math.hypot(target.x - avgX, target.y - avgY) < 0.1) {
      heading = 0;
    }
    const perp = heading + Math.PI / 2;
    const fx = Math.cos(heading);
    const fy = Math.sin(heading);
    const px = Math.cos(perp);
    const py = Math.sin(perp);

    const findValidNear = (tx: number, ty: number): Vector2D => {
      const ix = Math.floor(tx);
      const iy = Math.floor(ty);
      if (this.pathfinder.isWalkable(ix, iy)) {
        return { x: ix + 0.5, y: iy + 0.5 };
      }
      for (let r = 1; r <= 3; r++) {
        for (let dx = -r; dx <= r; dx++) {
          for (let dy = -r; dy <= r; dy++) {
            if (this.pathfinder.isWalkable(ix + dx, iy + dy)) {
              return { x: ix + dx + 0.5, y: iy + dy + 0.5 };
            }
          }
        }
      }
      return { x: target.x, y: target.y };
    };

    if (formation === 'line') {
      const rankOrder = (t: UnitType) => {
        if (t === 'spearman' || t === 'basic_infantry' || t === 'advanced_unit') return 0;
        if (t === 'scout' || t === 'cavalry') return 1;
        if (t === 'ranged_infantry') return 2;
        return 3;
      };
      const sorted = [...units].sort((a, b) => rankOrder(a.type) - rankOrder(b.type));
      const ranks: UnitData[][] = [[], [], []];
      for (const u of sorted) {
        const ro = rankOrder(u.type);
        if (ro === 0 || ro === 1) ranks[0].push(u);
        else if (ro === 2) ranks[1].push(u);
        else ranks[2].push(u);
      }
      let rowOffsetF = 0;
      for (const rankUnits of ranks) {
        if (rankUnits.length === 0) continue;
        const maxPerRow = 8;
        const numRows = Math.ceil(rankUnits.length / maxPerRow);
        for (let r = 0; r < numRows; r++) {
          const rowSlice = rankUnits.slice(r * maxPerRow, (r + 1) * maxPerRow);
          const count = rowSlice.length;
          const spacing = 1.4;
          rowSlice.forEach((u, idx) => {
            const offsetP = (idx - (count - 1) / 2) * spacing;
            const candX = target.x + offsetP * px - rowOffsetF * fx;
            const candY = target.y + offsetP * py - rowOffsetF * fy;
            result.set(u.id, findValidNear(candX, candY));
          });
          rowOffsetF += 1.8;
        }
      }
    } else if (formation === 'box') {
      const cols = Math.ceil(Math.sqrt(units.length));
      const rows = Math.ceil(units.length / cols);
      const spacing = 1.4;
      units.forEach((u, i) => {
        const col = i % cols;
        const row = Math.floor(i / cols);
        const offsetP = (col - (cols - 1) / 2) * spacing;
        const offsetF = (row - (rows - 1) / 2) * spacing;
        const candX = target.x + offsetP * px - offsetF * fx;
        const candY = target.y + offsetP * py - offsetF * fy;
        result.set(u.id, findValidNear(candX, candY));
      });
    } else if (formation === 'staggered') {
      const cols = Math.max(3, Math.ceil(Math.sqrt(units.length) * 1.4));
      const spacingP = 2.4;
      const spacingF = 2.0;
      units.forEach((u, i) => {
        const col = i % cols;
        const row = Math.floor(i / cols);
        const stagger = (row % 2 === 1) ? 1.2 : 0;
        const offsetP = (col - (cols - 1) / 2) * spacingP + stagger;
        const offsetF = row * spacingF;
        const candX = target.x + offsetP * px - offsetF * fx;
        const candY = target.y + offsetP * py - offsetF * fy;
        result.set(u.id, findValidNear(candX, candY));
      });
    } else if (formation === 'column') {
      const spacingP = 1.6;
      const spacingF = 1.8;
      units.forEach((u, i) => {
        const col = i % 2;
        const row = Math.floor(i / 2);
        const offsetP = (col - 0.5) * spacingP;
        const offsetF = row * spacingF;
        const candX = target.x + offsetP * px - offsetF * fx;
        const candY = target.y + offsetP * py - offsetF * fy;
        result.set(u.id, findValidNear(candX, candY));
      });
    }

    return result;
  }

  public processCommand(playerId: string, cmd: CommandPayload): boolean {
    const ok = this.processCommandInternal(playerId, cmd);
    if (ok && this.recordedCommands.length < 50000) {
      this.recordedCommands.push({
        tick: this.currentTick,
        playerId,
        command: JSON.parse(JSON.stringify(cmd))
      });
    }
    return ok;
  }

  private processCommandInternal(playerId: string, cmd: CommandPayload): boolean {
    if (!cmd || typeof cmd !== 'object' || typeof cmd.type !== 'string') return false;
    const player = this.players.get(playerId);
    if (!player || player.isDefeated) return false;

    switch (cmd.type) {
      case 'MOVE': {
        if (!Array.isArray(cmd.unitIds) || !cmd.target || !Number.isFinite(cmd.target.x) || !Number.isFinite(cmd.target.y)) {
          return false;
        }
        const tx = Math.max(0, Math.min(this.mapData.width - 1, cmd.target.x));
        const ty = Math.max(0, Math.min(this.mapData.height - 1, cmd.target.y));
        const targetPt = { x: tx, y: ty };
        const validUnits = this.getOwnedUnits(playerId, cmd.unitIds, 200);
        if (validUnits.length === 0) return false;
        for (const u of validUnits) {
          u.autoExploring = false;
        }

        const positions = this.calculateFormationPositions(validUnits, targetPt, cmd.formation || 'line');

        for (const unit of validUnits) {
          unit.state = 'moving';
          unit.targetEntityId = undefined;
          unit.stuckTicks = 0;

          const slot = positions.get(unit.id) || targetPt;
          unit.targetX = slot.x;
          unit.targetY = slot.y;
          unit.guardX = slot.x;
          unit.guardY = slot.y;
          this.pathBackoffUntil.delete(unit.id);
          this.pathBackoffStep.delete(unit.id);

          if (unit.type === 'dragon') {
            unit.path = [{ x: slot.x, y: slot.y }];
          } else {
            unit.path = this.pathfinder.findPath(unit.x, unit.y, slot.x, slot.y, 15000);
          }
        }
        return true;
      }

      case 'TRADE_COMMODITY': {
        if (!Number.isFinite(cmd.buyAmount) || !Number.isFinite(cmd.sellAmount)) return false;
        if (cmd.buyAmount <= 0 || cmd.sellAmount <= 0) return false;
        const tradeable: ('food' | 'wood' | 'stone' | 'metal')[] = ['food', 'wood', 'stone', 'metal'];
        if (!tradeable.includes(cmd.buyResource as any) || !tradeable.includes(cmd.sellResource as any)) return false;
        if (cmd.buyResource === cmd.sellResource) return false;

        // Player must own an operational constructed Market to trade commodities
        const hasMarket = Array.from(this.buildings.values()).some(
          b => b.ownerId === playerId && b.type === 'market' && b.isConstructed && b.hp > 0
        );
        if (!hasMarket) return false;

        // Strict server-side rate table with 35% market spread (no arbitrage loops possible)
        const buyVal = MARKET_VALUE[cmd.buyResource as 'food' | 'wood' | 'stone' | 'metal'];
        const sellVal = MARKET_VALUE[cmd.sellResource as 'food' | 'wood' | 'stone' | 'metal'];
        const minSellRequired = Math.ceil((cmd.buyAmount * (buyVal / sellVal)) * 1.35);
        if (cmd.sellAmount < minSellRequired) return false;

        if (player.resources[cmd.sellResource] < cmd.sellAmount) return false;
        player.resources[cmd.sellResource] -= cmd.sellAmount;
        player.resources[cmd.buyResource] += cmd.buyAmount;
        player.stats.resourcesGathered[cmd.buyResource] += cmd.buyAmount;
        return true;
      }

      case 'SET_STANCE': {
        if (!Array.isArray(cmd.unitIds) || !['aggressive', 'defensive', 'stand_ground'].includes(cmd.stance)) {
          return false;
        }
        const units = this.getOwnedUnits(playerId, cmd.unitIds, 200);
        if (units.length === 0) return false;
        for (const unit of units) {
          unit.autoExploring = false;
          unit.stance = cmd.stance;
          unit.guardX = unit.x;
          unit.guardY = unit.y;
          if (cmd.stance === 'stand_ground' && unit.state === 'moving') {
            unit.state = 'idle';
            unit.path = undefined;
          }
        }
        return true;
      }

      case 'ATTACK': {
        if (!Array.isArray(cmd.unitIds) || typeof cmd.targetEntityId !== 'string') return false;
        const targetUnit = this.units.get(cmd.targetEntityId);
        const targetBuilding = this.buildings.get(cmd.targetEntityId);
        const targetTeam = targetUnit?.team ?? targetBuilding?.team;

        if (targetTeam === undefined || targetTeam === player.team) return false;
        if (targetUnit && targetUnit.state === 'dead') return false;
        if (targetBuilding && targetBuilding.hp <= 0) return false;

        const units = this.getOwnedUnits(playerId, cmd.unitIds, 200);
        if (units.length === 0) return false;

        for (let uIdx = 0; uIdx < units.length; uIdx++) {
          const unit = units[uIdx];
          if (unit.type === 'trade_cart') continue;

          unit.state = 'attacking';
          unit.targetEntityId = cmd.targetEntityId;
          unit.stuckTicks = 0;
          this.pathBackoffUntil.delete(unit.id);
          this.pathBackoffStep.delete(unit.id);

          const udef = UNIT_DEFINITIONS[unit.type];
          let attackRange = udef.attackRange;
          if (unit.type === 'ranged_infantry' && player.researchedTechs.includes('bodkin_arrows')) {
            attackRange += 1.0;
          }

          let targetPos = { x: unit.x, y: unit.y };

          if (targetUnit) {
            const distToUnit = Math.hypot(unit.x - targetUnit.x, unit.y - targetUnit.y);
            if (distToUnit <= attackRange) {
              // Already within firing distance! Keep current position and fire without moving
              unit.targetX = unit.x;
              unit.targetY = unit.y;
              unit.path = undefined;
              continue;
            }

            if (unit.type === 'dragon') {
              // Aerial standoff position along trajectory to target
              const angle = Math.atan2(unit.y - targetUnit.y, unit.x - targetUnit.x);
              const standoff = Math.max(2.0, attackRange * 0.85);
              targetPos = {
                x: targetUnit.x + Math.cos(angle) * standoff,
                y: targetUnit.y + Math.sin(angle) * standoff
              };
            } else {
              targetPos = { x: targetUnit.x, y: targetUnit.y };
            }
          } else if (targetBuilding) {
            // Check if already in firing range
            const clampedX = Math.max(targetBuilding.x, Math.min(targetBuilding.x + targetBuilding.width, unit.x));
            const clampedY = Math.max(targetBuilding.y, Math.min(targetBuilding.y + targetBuilding.height, unit.y));
            const distToBuilding = Math.hypot(unit.x - clampedX, unit.y - clampedY);

            if (distToBuilding <= attackRange) {
              // Already within firing distance! Keep current position and fire without moving
              unit.targetX = unit.x;
              unit.targetY = unit.y;
              unit.path = undefined;
              continue;
            }

            if (unit.type === 'dragon') {
              // Aerial standoff position directly along vector to building edge, flying freely over terrain
              const angle = Math.atan2(unit.y - clampedY, unit.x - clampedX);
              const standoff = Math.max(2.0, attackRange * 0.85);
              targetPos = {
                x: clampedX + Math.cos(angle) * standoff,
                y: clampedY + Math.sin(angle) * standoff
              };
            } else if (attackRange >= 3.0) {
              // Standoff firing position for siege engines and marksmen
              const firingSpot = this.pathfinder.findOptimalRangedAttackTile(
                targetBuilding.x, targetBuilding.y,
                targetBuilding.width, targetBuilding.height,
                unit.x, unit.y,
                3.0, attackRange * 0.85
              );
              if (firingSpot) {
                targetPos = firingSpot;
              } else {
                const adj = this.findAdjacentWalkableToBuilding(targetBuilding.x, targetBuilding.y, targetBuilding.width, targetBuilding.height, unit.x, unit.y, uIdx);
                targetPos = adj || { x: clampedX, y: clampedY };
              }
            } else {
              const adj = this.findAdjacentWalkableToBuilding(targetBuilding.x, targetBuilding.y, targetBuilding.width, targetBuilding.height, unit.x, unit.y, uIdx);
              targetPos = adj || { x: clampedX, y: clampedY };
            }
          }

          unit.targetX = targetPos.x;
          unit.targetY = targetPos.y;
          if (unit.type === 'dragon') {
            unit.path = [{ x: targetPos.x, y: targetPos.y }];
          } else {
            unit.path = this.pathfinder.findPath(unit.x, unit.y, targetPos.x, targetPos.y);
          }
        }
        return true;
      }

      case 'GATHER': {
        if (!Array.isArray(cmd.unitIds) || typeof cmd.resourceNodeId !== 'string') return false;
        let node = this.resourceNodes.get(cmd.resourceNodeId);
        const bldg = this.buildings.get(cmd.resourceNodeId);

        // Dynamic on-demand wood node instantiation for any forest tile (strict ID format)
        if (!node && WOOD_NODE_REGEX.test(cmd.resourceNodeId)) {
          const match = WOOD_NODE_REGEX.exec(cmd.resourceNodeId)!;
          const tx = parseInt(match[1], 10);
          const ty = parseInt(match[2], 10);
          if (tx >= 0 && tx < this.mapData.width && ty >= 0 && ty < this.mapData.height) {
            const tile = this.mapData.tiles[ty * this.mapData.width + tx];
            if (tile && tile.terrain === 'forest') {
              node = {
                id: cmd.resourceNodeId,
                type: 'wood',
                x: tx,
                y: ty,
                amount: 1500,
                maxAmount: 1500
              };
              this.resourceNodes.set(node.id, node);
            }
          }
        }

        if (!node && (!bldg || bldg.ownerId !== playerId || !bldg.isConstructed)) return false;

        let targetId = cmd.resourceNodeId;
        let targetPosX = 0;
        let targetPosY = 0;

        if (node) {
          targetPosX = node.x;
          targetPosY = node.y;
        } else if (bldg) {
          if (bldg.type === 'farm') {
            const adj = this.findAdjacentWalkableToBuilding(bldg.x, bldg.y, bldg.width, bldg.height) || { x: bldg.x, y: bldg.y };
            targetPosX = adj.x;
            targetPosY = adj.y;
          } else if (bldg.type === 'lumber_camp' || bldg.type === 'quarry' || bldg.type === 'mining_camp') {
            const campResType: ResourceType = bldg.type === 'lumber_camp' ? 'wood' : bldg.type === 'quarry' ? 'stone' : 'metal';
            let bestNearNode: ResourceNodeData | null = null;
            let bestNearDist = Infinity;
            for (const rNode of this.resourceNodes.values()) {
              if (rNode.type === campResType && rNode.amount > 0) {
                const d = Math.hypot(rNode.x - bldg.x, rNode.y - bldg.y);
                if (d < bestNearDist) {
                  bestNearDist = d;
                  bestNearNode = rNode;
                }
              }
            }
            if (bestNearNode) {
              targetId = bestNearNode.id;
              targetPosX = bestNearNode.x;
              targetPosY = bestNearNode.y;
            } else {
              const adj = this.findAdjacentWalkableToBuilding(bldg.x, bldg.y, bldg.width, bldg.height) || { x: bldg.x, y: bldg.y };
              targetPosX = adj.x;
              targetPosY = adj.y;
            }
          } else {
            const adj = this.findAdjacentWalkableToBuilding(bldg.x, bldg.y, bldg.width, bldg.height) || { x: bldg.x, y: bldg.y };
            targetPosX = adj.x;
            targetPosY = adj.y;
          }
        }

        const workersToGather = this.getOwnedUnits(playerId, cmd.unitIds, 200).filter(u => u.type === 'worker');
        for (const unit of workersToGather) {
          unit.state = 'gathering';
          unit.targetEntityId = targetId;
          unit.targetX = targetPosX;
          unit.targetY = targetPosY;
          this.pathBackoffUntil.delete(unit.id);
          this.pathBackoffStep.delete(unit.id);
          unit.path = this.pathfinder.findPath(unit.x, unit.y, targetPosX, targetPosY, 15000);
        }
        return true;
      }


      case 'BUILD': {
        if (!cmd.buildingType || !BUILDING_DEFINITIONS[cmd.buildingType]) return false;
        if (!cmd.position || !Number.isFinite(cmd.position.x) || !Number.isFinite(cmd.position.y)) return false;
        const unitIdsInput = Array.isArray(cmd.unitIds) ? cmd.unitIds : [];
        const def = BUILDING_DEFINITIONS[cmd.buildingType];
        if (!def) return false;

        // Check age prerequisite
        const ageRank = (a: AgeName) => ['Founding Age', 'Kingdom Age', 'Imperial Age', 'Industrial Age'].indexOf(a);
        if (ageRank(player.age) < ageRank(def.requiredAge)) {
          return false;
        }

        // Check effective resource cost (applies Veyran cheaper economic camps trait)
        const effCost = this.getEffectiveBuildingCost(player, cmd.buildingType);
        if (!this.canAfford(player, effCost)) {
          return false;
        }

        // Check tile placement validity: clearance gap and open terrain
        const px = Math.floor(cmd.position.x);
        const py = Math.floor(cmd.position.y);
        if (!this.isValidBuildingPlacement(cmd.buildingType, px, py, 1)) {
          return false;
        }

        // Deduct resources
        this.spendResources(player, effCost);

        // Create building site (includes Ironvale buildingHpMultiplier + masonry)
        const maxHp = this.getBuildingMaxHp(player, cmd.buildingType);
        const bldgId = `bldg_${this.buildingIdCounter++}`;
        const newBuilding: BuildingData = {
          id: bldgId,
          type: cmd.buildingType,
          ownerId: playerId,
          team: player.team,
          x: px,
          y: py,
          width: def.width,
          height: def.height,
          hp: Math.max(10, Math.floor(maxHp * 0.1)),
          maxHp,
          isConstructed: false,
          constructionProgress: 0,
          productionQueue: []
        };
        this.buildings.set(bldgId, newBuilding);

        // Mark tiles as non-walkable
        for (let dx = 0; dx < def.width; dx++) {
          for (let dy = 0; dy < def.height; dy++) {
            this.pathfinder.setWalkable(px + dx, py + dy, false);
          }
        }

        // Nudge any living units standing inside the new building footprint to adjacent walkable tiles
        for (const u of this.units.values()) {
          if (u.state !== 'dead' && u.type !== 'dragon' && u.x >= px && u.x < px + def.width && u.y >= py && u.y < py + def.height) {
            const safe = this.findAdjacentWalkableToBuilding(px, py, def.width, def.height, u.x, u.y);
            if (safe) {
              u.x = safe.x;
              u.y = safe.y;
            }
          }
        }

        // Auto-assign workers: use cmd.unitIds if workers provided, otherwise find closest available worker
        let assignedWorkers: UnitData[] = this.getOwnedUnits(playerId, unitIdsInput, 200).filter(u => u.type === 'worker');

        if (assignedWorkers.length === 0) {
          let closestW: UnitData | null = null;
          let minWDist = Infinity;
          for (const u of this.units.values()) {
            if (u.ownerId === playerId && u.type === 'worker' && u.state !== 'dead') {
              const d = Math.hypot(u.x - (px + def.width / 2), u.y - (py + def.height / 2));
              if (d < minWDist) {
                minWDist = d;
                closestW = u;
              }
            }
          }
          if (closestW) {
            assignedWorkers.push(closestW);
          }
        }

        for (const unit of assignedWorkers) {
          unit.state = 'building';
          unit.targetEntityId = bldgId;
          const targetTile = this.findAdjacentWalkableToBuilding(px, py, def.width, def.height) || { x: px, y: py };
          unit.targetX = targetTile.x;
          unit.targetY = targetTile.y;
          unit.path = this.pathfinder.findPath(unit.x, unit.y, targetTile.x, targetTile.y);
        }

        return true;
      }

      case 'REPAIR': {
        if (typeof cmd.buildingId !== 'string' || !Array.isArray(cmd.unitIds)) return false;
        const bldg = this.buildings.get(cmd.buildingId);
        if (!bldg) return false;
        const player = this.players.get(playerId);
        if (!player || bldg.team !== player.team) return false;

        const isUnfinished = !bldg.isConstructed;
        if (!isUnfinished && bldg.hp >= bldg.maxHp) return false;

        const targetTile = this.findAdjacentWalkableToBuilding(bldg.x, bldg.y, bldg.width, bldg.height) || { x: bldg.x, y: bldg.y };

        const repairWorkers = this.getOwnedUnits(playerId, cmd.unitIds, 200).filter(u => u.type === 'worker');
        for (const unit of repairWorkers) {
          unit.state = isUnfinished ? 'building' : 'repairing';
          unit.targetEntityId = cmd.buildingId;
          unit.targetX = targetTile.x;
          unit.targetY = targetTile.y;
          this.pathBackoffUntil.delete(unit.id);
          this.pathBackoffStep.delete(unit.id);
          unit.path = this.pathfinder.findPath(unit.x, unit.y, targetTile.x, targetTile.y, 15000);
        }
        return true;
      }

      case 'TRAIN_UNIT': {
        if (typeof cmd.buildingId !== 'string' || !cmd.unitType || !UNIT_DEFINITIONS[cmd.unitType]) return false;
        const bldg = this.buildings.get(cmd.buildingId);
        if (!bldg || bldg.ownerId !== playerId || !bldg.isConstructed) return false;

        const udef = UNIT_DEFINITIONS[cmd.unitType];
        const isAllowedProducer = udef && (
          udef.producedAt === bldg.type ||
          Boolean(udef.extraProducedAt?.includes(bldg.type))
        );
        if (!udef || !isAllowedProducer) return false;

        // Check age
        const ageRank = (a: AgeName) => ['Founding Age', 'Kingdom Age', 'Imperial Age', 'Industrial Age'].indexOf(a);
        if (ageRank(player.age) < ageRank(udef.requiredAge)) return false;

        // Max queue size check (15 items max like AoE)
        if (bldg.productionQueue.length >= 15) return false;

        // Cap scout units to maximum 3 per player
        if (cmd.unitType === 'scout') {
          const livingScouts = Array.from(this.units.values()).filter(
            u => u.ownerId === playerId && u.type === 'scout' && u.state !== 'dead'
          ).length;
          const queuedScouts = Array.from(this.buildings.values())
            .filter(b => b.ownerId === playerId)
            .reduce((sum, b) => sum + b.productionQueue.filter(q => q.itemType === 'scout').length, 0);
          if (livingScouts + queuedScouts >= 3) {
            return false;
          }
        }

        // Check population cap
        if (player.population + udef.populationCost > player.maxPopulation) return false;

        // Check costs
        if (
          player.resources.food < udef.cost.food ||
          player.resources.wood < udef.cost.wood ||
          player.resources.stone < udef.cost.stone ||
          player.resources.metal < udef.cost.metal ||
          player.resources.knowledge < udef.cost.knowledge
        ) {
          return false;
        }

        // Deduct resources
        player.resources.food -= udef.cost.food;
        player.resources.wood -= udef.cost.wood;
        player.resources.stone -= udef.cost.stone;
        player.resources.metal -= udef.cost.metal;
        player.resources.knowledge -= udef.cost.knowledge;

        player.population += udef.populationCost;

        // In the last age advancement (Industrial Age), troops spawn instantly!
        if (player.age === 'Industrial Age') {
          this.spawnTrainedUnit(bldg, cmd.unitType);
          return true;
        }

        bldg.productionQueue.push({
          id: `prod_${this.prodIdCounter++}`,
          itemType: cmd.unitType,
          category: 'unit',
          progress: 0,
          totalTime: udef.trainingTime
        });

        return true;
      }

      case 'RESEARCH_TECH': {
        if (typeof cmd.buildingId !== 'string' || typeof cmd.techId !== 'string') return false;
        const bldg = this.buildings.get(cmd.buildingId);
        if (!bldg || bldg.ownerId !== playerId || !bldg.isConstructed || bldg.type !== 'research_hall') return false;

        const tech = TECHNOLOGIES[cmd.techId];
        if (!tech || player.researchedTechs.includes(tech.id)) return false;

        // In AoE & RoN, a technology cannot be queued if already being researched or queued
        const isAlreadyQueued = Array.from(this.buildings.values()).some(
          b => b.ownerId === playerId && b.productionQueue.some(q => q.category === 'tech' && q.itemType === tech.id)
        );
        if (isAlreadyQueued) return false;

        if (bldg.productionQueue.length >= 15) return false;

        // Check prerequisites
        for (const req of tech.prerequisites) {
          if (!player.researchedTechs.includes(req)) return false;
        }

        // Check age
        const ageRank = (a: AgeName) => ['Founding Age', 'Kingdom Age', 'Imperial Age', 'Industrial Age'].indexOf(a);
        if (ageRank(player.age) < ageRank(tech.requiredAge)) return false;

        // Check cost
        if (
          player.resources.food < tech.cost.food ||
          player.resources.wood < tech.cost.wood ||
          player.resources.stone < tech.cost.stone ||
          player.resources.metal < tech.cost.metal ||
          player.resources.knowledge < tech.cost.knowledge
        ) {
          return false;
        }

        // Deduct cost
        player.resources.food -= tech.cost.food;
        player.resources.wood -= tech.cost.wood;
        player.resources.stone -= tech.cost.stone;
        player.resources.metal -= tech.cost.metal;
        player.resources.knowledge -= tech.cost.knowledge;

        bldg.productionQueue.push({
          id: `tech_${tech.id}`,
          itemType: tech.id,
          category: 'tech',
          progress: 0,
          totalTime: tech.researchTime
        });

        return true;
      }

      case 'ADVANCE_AGE': {
        if (typeof cmd.buildingId !== 'string') return false;
        const bldg = this.buildings.get(cmd.buildingId);
        if (!bldg || bldg.ownerId !== playerId || bldg.type !== 'town_centre' || !bldg.isConstructed) return false;

        // In AoE & RoN, age advancement can only be queued once
        const isAgeAlreadyQueued = Array.from(this.buildings.values()).some(
          b => b.ownerId === playerId && b.productionQueue.some(q => q.category === 'age')
        );
        if (isAgeAlreadyQueued) return false;

        if (bldg.productionQueue.length >= 15) return false;

        const currentReq = AGE_ADVANCEMENT_REQUIREMENTS[player.age];
        if (!currentReq || !currentReq.nextAge) return false;

        if (
          player.resources.food < currentReq.cost.food ||
          player.resources.wood < currentReq.cost.wood ||
          player.resources.stone < currentReq.cost.stone ||
          player.resources.metal < currentReq.cost.metal ||
          player.resources.knowledge < currentReq.cost.knowledge
        ) {
          return false;
        }

        player.resources.food -= currentReq.cost.food;
        player.resources.wood -= currentReq.cost.wood;
        player.resources.stone -= currentReq.cost.stone;
        player.resources.metal -= currentReq.cost.metal;
        player.resources.knowledge -= currentReq.cost.knowledge;

        bldg.productionQueue.push({
          id: `age_${currentReq.nextAge}`,
          itemType: currentReq.nextAge,
          category: 'age',
          progress: 0,
          totalTime: currentReq.researchTime
        });

        return true;
      }

      case 'SET_RALLY_POINT': {
        if (typeof cmd.buildingId !== 'string' || !cmd.point || !Number.isFinite(cmd.point.x) || !Number.isFinite(cmd.point.y)) return false;
        const bldg = this.buildings.get(cmd.buildingId);
        if (!bldg || bldg.ownerId !== playerId) return false;
        bldg.rallyPoint = {
          x: cmd.point.x,
          y: cmd.point.y,
          targetEntityId: cmd.targetEntityId,
          targetType: cmd.targetType
        };
        return true;
      }

      case 'TOGGLE_AUTO_EXPLORE': {
        const scouts = this.getOwnedUnits(playerId, cmd.unitIds, 200).filter(u => u.type === 'scout');
        for (const unit of scouts) {
          unit.autoExploring = cmd.enabled !== undefined ? cmd.enabled : !unit.autoExploring;
          if (unit.autoExploring) {
            const target = this.findNextExplorationTarget(unit);
            if (target) {
              const path = this.pathfinder.findPath(unit.x, unit.y, target.x, target.y, 12000);
              if (path && path.length > 0) {
                unit.targetX = target.x;
                unit.targetY = target.y;
                unit.path = path;
                unit.state = 'moving';
              }
            }
          } else if (unit.state === 'moving') {
            unit.state = 'idle';
            unit.path = undefined;
          }
        }
        return true;
      }

      case 'DELETE_ENTITIES': {
        if (!Array.isArray(cmd.entityIds)) return false;
        const ids = cmd.entityIds.slice(0, 200);
        let deletedAny = false;
        for (const eid of ids) {
          if (typeof eid !== 'string') continue;
          const u = this.units.get(eid);
          if (u && u.ownerId === playerId && u.state !== 'dead') {
            const udef = UNIT_DEFINITIONS[u.type];
            player.population = Math.max(0, player.population - (udef?.populationCost ?? 1));
            this.removeDeadUnit(eid);
            this.pendingEvents.push({ type: 'UNIT_DIED', unitId: eid });
            deletedAny = true;
            continue;
          }
          const b = this.buildings.get(eid);
          if (b && b.ownerId === playerId) {
            this.destroyBuilding(eid);
            deletedAny = true;
          }
        }
        if (deletedAny) {
          this.syncPlayerPopulation(playerId);
          this.checkVictoryConditions();
        }
        return deletedAny;
      }

      case 'CANCEL_PRODUCTION': {
        if (typeof cmd.buildingId !== 'string' || !Number.isInteger(cmd.queueIndex) || cmd.queueIndex < 0) return false;
        const bldg = this.buildings.get(cmd.buildingId);
        if (!bldg || bldg.ownerId !== playerId) return false;
        const item = bldg.productionQueue[cmd.queueIndex];
        if (!item) return false;

        // 100% Cost & Population Refund (Classic Age of Empires & Rise of Nations mechanic)
        this.refundQueueItem(player, item);
        bldg.productionQueue.splice(cmd.queueIndex, 1);
        return true;
      }

      case 'TRANSFER_RESOURCES': {
        if (typeof cmd.recipientId !== 'string' || cmd.recipientId === playerId) return false;
        const validResTypes: ResourceType[] = ['food', 'wood', 'stone', 'metal', 'knowledge'];
        if (!validResTypes.includes(cmd.resource)) return false;
        if (!Number.isFinite(cmd.amount) || cmd.amount <= 0 || isNaN(cmd.amount)) return false;
        const recipient = this.players.get(cmd.recipientId);
        if (!recipient || recipient.team !== player.team || recipient.isDefeated) return false;

        const currentAmt = player.resources[cmd.resource];
        if (currentAmt < cmd.amount) return false;

        player.resources[cmd.resource] -= cmd.amount;
        recipient.resources[cmd.resource] += cmd.amount;
        return true;
      }
    }

    return false;
  }

  // Main simulation tick (20 ticks/sec, dt = 0.05s)
  public tick(dt: number = 0.05): void {
    if (this.isGameOver) return;
    this.currentTick++;

    // 1. Process Passive Generation & Civilizations Perks
    if (this.currentTick % 20 === 0) {
      for (const player of this.players.values()) {
        if (player.isDefeated) continue;
        const civ = CIVILIZATIONS[player.civ];

        // Baseline passive knowledge generation for all civilizations
        player.resources.knowledge += 1;
        player.stats.resourcesGathered.knowledge += 1;

        // Solari extra passive knowledge generation
        if (player.civ === 'Solari Dominion') {
          player.resources.knowledge += 1;
          player.stats.resourcesGathered.knowledge += 1;
        }

        // Knowledge generated by Research Halls (Academies) - balanced rate (+1/sec per academy)
        let researchHallsCount = 0;
        for (const bldg of this.buildings.values()) {
          if (bldg.ownerId === player.id && bldg.type === 'research_hall' && bldg.isConstructed) {
            researchHallsCount++;
          }
        }
        if (researchHallsCount > 0) {
          const bonus = player.researchedTechs.includes('scholasticism') ? 1.3 : 1.0;
          // Diminishing returns: 1 knowledge/sec for first 2 academies, 0.5/sec for additional academies
          const effectiveAcademies = researchHallsCount <= 2 ? researchHallsCount : 2 + (researchHallsCount - 2) * 0.5;
          const generated = Math.max(1, Math.round(effectiveAcademies * 1.0 * bonus));
          player.resources.knowledge += generated;
          player.stats.resourcesGathered.knowledge += generated;
        }
      }
    }

    this.spatialGrid.build(this.units.values());
    if (this.currentTick % 6 === 0) {
      this.updateExploration();
    }

    this.updateGates();

    // 2. Units Tick (movement, attack, gather, build, repair)
    this.updateUnits(dt);

    // Auto-assign idle workers to available jobs (every 20 ticks = 1 second, budget-capped to prevent tick spikes)
    if (this.currentTick % 20 === 0) {
      let autoAssigned = 0;
      for (const unit of this.units.values()) {
        if (autoAssigned >= 8) break;
        if (unit.type === 'worker' && unit.state === 'idle' && (!unit.carriedResourceAmount || unit.carriedResourceAmount === 0)) {
          const owner = this.players.get(unit.ownerId);
          if (owner && owner.isAi) continue;
          if (this.assignWorkerToBestJob(unit)) autoAssigned++;
        }
      }
    }

    // 3. Buildings Tick (construction, production, defensive attacks)
    this.updateBuildings(dt);

    // 4. Territory & Score Tick (every 20 ticks = 1 second)
    if (this.currentTick % 20 === 0) {
      this.recalculateTerritory();
      this.updatePlayerScores();
    }

    // 5. AI Decision Loop (every 10 ticks = 0.5s)
    if (this.currentTick % 10 === 0) {
      this.updateAI();
    }

    // 6. Check Victory / Defeat Conditions (every 10 ticks = 0.5s)
    if (this.currentTick % 10 === 0) {
      this.checkVictoryConditions();
    }
  }

  
  private updateGates(): void {
    for (const bldg of this.buildings.values()) {
      if (bldg.type === 'gate' && bldg.isConstructed && bldg.hp > 0) {
        const gateCenterX = bldg.x + bldg.width / 2;
        const gateCenterY = bldg.y + bldg.height / 2;

        let friendlyNearby = false;
        let unitDirectlyOnGate = false;

        const nearbyUnits = this.spatialGrid.queryInRadius(gateCenterX, gateCenterY, 3.2);
        for (let i = 0; i < nearbyUnits.length; i++) {
          const u = nearbyUnits[i];
          if (u.state === 'dead') continue;
          const d = Math.hypot(u.x - gateCenterX, u.y - gateCenterY);
          if (d < 1.1) {
            unitDirectlyOnGate = true;
          }
          if (u.team === bldg.team) {
            if (d <= 3.0) {
              friendlyNearby = true;
            }
          }
        }

        const shouldBeOpen = friendlyNearby || unitDirectlyOnGate;
        if (shouldBeOpen !== (bldg.isOpen || false)) {
          bldg.isOpen = shouldBeOpen;
          for (let dx = 0; dx < bldg.width; dx++) {
            for (let dy = 0; dy < bldg.height; dy++) {
              this.pathfinder.setWalkable(bldg.x + dx, bldg.y + dy, shouldBeOpen);
            }
          }
        }
      }
    }
  }

  private updateUnits(dt: number): void {
    // Sweep any externally marked dead units before simulation step
    for (const [uid, u] of this.units) {
      if (u.state === 'dead') {
        this.removeDeadUnit(uid);
      }
    }
    this.unitTickAStarBudget = 12;

    for (const unit of this.units.values()) {
      if (unit.state === 'dead') continue;

      // Auto-explore logic for Pathfinder Scouts (AoE style)
      if (unit.type === 'scout' && unit.autoExploring) {
        if (unit.state === 'idle' || !unit.path || unit.path.length === 0) {
          const nextTarget = this.findNextExplorationTarget(unit);
          if (nextTarget) {
            if (this.requestPathWithBackoff(unit, nextTarget.x, nextTarget.y, 8000)) {
              unit.targetX = nextTarget.x;
              unit.targetY = nextTarget.y;
              unit.state = 'moving';
            }
          }
        }
      }

      const def = UNIT_DEFINITIONS[unit.type];
      const player = this.players.get(unit.ownerId);
      if (!player) continue;

      const civ = CIVILIZATIONS[player.civ];
      let speed = def.speed;
      // Apply civ speed multipliers only to relevant unit roles (never workers/siege)
      if (player.civ === 'Nambara Alliance') {
        if (unit.type === 'cavalry' || unit.type === 'scout') {
          speed *= civ.militarySpeedMultiplier;
        }
      } else if (unit.type !== 'worker' && unit.type !== 'trade_cart' && unit.type !== 'siege_unit') {
        speed *= civ?.militarySpeedMultiplier ?? 1.0;
      }
      if (unit.type === 'cavalry' && player.researchedTechs.includes('barding_stirrups')) {
        speed *= 1 + (TECHNOLOGIES.barding_stirrups.effects.cavalrySpeedBonus ?? 0.10);
      }
      if ((unit.type === 'basic_infantry' || unit.type === 'spearman') && player.researchedTechs.includes('forced_march')) {
        speed *= 1 + (TECHNOLOGIES.forced_march.effects.movementSpeedBonus ?? 0.15);
      }

      // Cooldown decrements
      if (unit.attackCooldown > 0) unit.attackCooldown -= dt;
      if (unit.gatherCooldown > 0) unit.gatherCooldown -= dt;

      // Auto-aggro & defensive scan for idle combat units (instant first-tick response, interleaved subsequent ticks)
      const shouldScanAggro = (unit as any).lastAggroTick === undefined || (this.currentTick - (unit as any).lastAggroTick >= 2);
      if (unit.type !== 'worker' && unit.type !== 'scout' && unit.type !== 'trade_cart' && unit.state === 'idle' && shouldScanAggro) {
        (unit as any).lastAggroTick = this.currentTick;
        let nearestEnemyId: string | undefined;
        const currentStance = unit.stance || 'aggressive';
        const guardOriginX = unit.guardX ?? unit.x;
        const guardOriginY = unit.guardY ?? unit.y;

        let attackRange = def.attackRange;
        if (unit.type === 'ranged_infantry' && player.researchedTechs.includes('bodkin_arrows')) {
          attackRange += 1.0;
        }

        let minEnemyDist = currentStance === 'stand_ground'
          ? (attackRange + 0.3)
          : (unit.type === 'dragon' ? (def.visionRange || 13.0) : (def.visionRange || 8.0));

        // Siege units (Catapults/Trebuchets) prioritize enemy defensive structures and Town Centres
        if (unit.type === 'siege_unit') {
          for (const eb of this.buildings.values()) {
            if (eb.team !== unit.team && eb.hp > 0) {
              const cx = eb.x + eb.width / 2;
              const cy = eb.y + eb.height / 2;
              const d = Math.hypot(cx - unit.x, cy - unit.y);
              if (currentStance === 'stand_ground' && d > attackRange + 0.3) continue;
              if (currentStance === 'defensive') {
                const distFromPost = Math.hypot(cx - guardOriginX, cy - guardOriginY);
                if (distFromPost > 6.0) continue;
              }
              const weight = eb.type === 'watchtower' || eb.type === 'fort' ? 0.45 : eb.type === 'town_centre' ? 0.55 : 0.8;
              if (d * weight < minEnemyDist) {
                minEnemyDist = d * weight;
                nearestEnemyId = eb.id;
              }
            }
          }
        }

        // Tactical unit target evaluation (counter-multiplier bonus and focus-fire low HP units)
        if (!nearestEnemyId) {
          const candidates = this.spatialGrid.queryInRadius(unit.x, unit.y, minEnemyDist);
          for (let i = 0; i < candidates.length; i++) {
            const eu = candidates[i];
            if (eu.team !== unit.team && eu.state !== 'dead') {
              const d = Math.hypot(eu.x - unit.x, eu.y - unit.y);
              if (currentStance === 'stand_ground' && d > attackRange + 0.3) continue;
              if (currentStance === 'defensive') {
                const distFromPost = Math.hypot(eu.x - guardOriginX, eu.y - guardOriginY);
                if (distFromPost > 6.0) continue;
              }
              const bonus = def.bonusMultiplierVs ? (def.bonusMultiplierVs[eu.type] || 1.0) : 1.0;
              const hpRatio = eu.hp / Math.max(1, eu.maxHp);
              // Prioritize units we deal bonus damage against (e.g. spearmen vs cavalry, cavalry vs archers)
              const tacticalDist = (d / bonus) * (0.75 + 0.25 * hpRatio);
              if (tacticalDist < minEnemyDist) {
                minEnemyDist = tacticalDist;
                nearestEnemyId = eu.id;
              }
            }
          }
        }

        if (!nearestEnemyId) {
          for (const eb of this.buildings.values()) {
            if (eb.team !== unit.team && eb.hp > 0) {
              const clampedX = Math.max(eb.x, Math.min(eb.x + eb.width, unit.x));
              const clampedY = Math.max(eb.y, Math.min(eb.y + eb.height, unit.y));
              const d = Math.hypot(unit.x - clampedX, unit.y - clampedY);
              if (currentStance === 'stand_ground' && d > attackRange + 0.3) continue;
              if (currentStance === 'defensive') {
                const distFromPost = Math.hypot(clampedX - guardOriginX, clampedY - guardOriginY);
                if (distFromPost > 6.0) continue;
              }
              if (d < minEnemyDist) {
                minEnemyDist = d;
                nearestEnemyId = eb.id;
              }
            }
          }
        }

        if (nearestEnemyId) {
          unit.state = 'attacking';
          unit.targetEntityId = nearestEnemyId;
        }
      }

      // Handle States
      switch (unit.state) {
        case 'trading': {
          let targetBldg = unit.tradeTargetId ? this.buildings.get(unit.tradeTargetId) : undefined;
          if (!targetBldg || targetBldg.hp <= 0) {
            let bestDest: BuildingData | null = null;
            let maxDist = 0;
            for (const b of this.buildings.values()) {
              if (b.id !== unit.tradeSourceId && b.hp > 0 && b.isConstructed && (b.type === 'town_centre' || b.type === 'market')) {
                if (b.team === unit.team) {
                  const d = Math.hypot(b.x - unit.x, b.y - unit.y);
                  if (d > maxDist) {
                    maxDist = d;
                    bestDest = b;
                  }
                }
              }
            }
            if (bestDest) {
              unit.tradeTargetId = bestDest.id;
              unit.tradeGoldYield = Math.max(15, Math.round(maxDist * 1.5));
              targetBldg = bestDest;
            } else {
              unit.state = 'idle';
              break;
            }
          }

          const clampedX = Math.max(targetBldg.x, Math.min(targetBldg.x + targetBldg.width, unit.x));
          const clampedY = Math.max(targetBldg.y, Math.min(targetBldg.y + targetBldg.height, unit.y));
          const distToEdge = Math.hypot(unit.x - clampedX, unit.y - clampedY);

          if (distToEdge <= 1.8) {
            const goldEarned = unit.tradeGoldYield || 20;
            const owner = this.players.get(unit.ownerId);
            if (owner) {
              owner.resources.metal += goldEarned;
              owner.stats.resourcesGathered.metal += goldEarned;
            }
            this.pendingEvents.push({
              type: 'TRADE_COMPLETED',
              unitId: unit.id,
              ownerId: unit.ownerId,
              goldEarned,
              x: unit.x,
              y: unit.y
            });

            const temp = unit.tradeSourceId;
            unit.tradeSourceId = unit.tradeTargetId;
            unit.tradeTargetId = temp;

            const nextBldg = unit.tradeTargetId ? this.buildings.get(unit.tradeTargetId) : undefined;
            if (nextBldg) {
              const nextAdj = this.findAdjacentWalkableToBuilding(nextBldg.x, nextBldg.y, nextBldg.width, nextBldg.height, unit.x, unit.y);
              unit.targetX = nextAdj ? nextAdj.x : nextBldg.x + nextBldg.width / 2;
              unit.targetY = nextAdj ? nextAdj.y : nextBldg.y + nextBldg.height / 2;
              this.requestPathWithBackoff(unit, unit.targetX, unit.targetY, 8000);
            }
          } else {
            if (!unit.path || unit.path.length === 0) {
              const destAdj = this.findAdjacentWalkableToBuilding(targetBldg.x, targetBldg.y, targetBldg.width, targetBldg.height, unit.x, unit.y);
              const tx = destAdj ? destAdj.x : clampedX;
              const ty = destAdj ? destAdj.y : clampedY;
              this.requestPathWithBackoff(unit, tx, ty, 8000);
            }
            this.stepUnitMovement(unit, speed, dt);
          }
          break;
        }

        case 'moving': {
          this.stepUnitMovement(unit, speed, dt);
          break;
        }

        case 'attacking': {
          const targetUnit = unit.targetEntityId ? this.units.get(unit.targetEntityId) : undefined;
          const targetBldg = unit.targetEntityId ? this.buildings.get(unit.targetEntityId) : undefined;

          if ((!targetUnit || targetUnit.state === 'dead') && (!targetBldg || targetBldg.hp <= 0)) {
            unit.state = 'idle';
            unit.targetEntityId = undefined;
            unit.path = undefined;
            break;
          }

          let dist = 0;
          let aimX = 0;
          let aimY = 0;

          if (targetUnit) {
            aimX = targetUnit.x;
            aimY = targetUnit.y;
            dist = Math.hypot(targetUnit.x - unit.x, targetUnit.y - unit.y);
          } else if (targetBldg) {
            // Distance to building perimeter edge, NOT the inaccessible center!
            const clampedX = Math.max(targetBldg.x, Math.min(targetBldg.x + targetBldg.width, unit.x));
            const clampedY = Math.max(targetBldg.y, Math.min(targetBldg.y + targetBldg.height, unit.y));
            dist = Math.hypot(unit.x - clampedX, unit.y - clampedY);
            aimX = clampedX;
            aimY = clampedY;
          }

          let attackRange = def.attackRange;
          if (unit.type === 'ranged_infantry' && player.researchedTechs.includes('bodkin_arrows')) {
            attackRange += 1.0;
          }

          if (dist <= attackRange + 0.3) {
            // In attack range
            unit.path = undefined;
            unit.facingAngle = Math.atan2(aimY - unit.y, aimX - unit.x);

            if (unit.attackCooldown <= 0) {
              this.executeUnitAttack(unit, targetUnit, targetBldg, def, player);
              unit.attackCooldown = def.attackCooldown;
            }
          } else if (unit.stance === 'stand_ground') {
            // Hold position — drop out-of-range target without chasing
            unit.state = 'idle';
            unit.targetEntityId = undefined;
            unit.path = undefined;
          } else {
            // Move closer towards target or optimal standoff firing perimeter
            const needsNewPath = !unit.path || unit.path.length === 0;
            if (needsNewPath || (this.currentTick % 25 === 0 && unit.path && targetUnit)) {
              let moveTargetX = aimX;
              let moveTargetY = aimY;
              if (unit.type === 'dragon') {
                const angle = Math.atan2(unit.y - aimY, unit.x - aimX);
                const standoff = Math.max(2.0, attackRange * 0.85);
                moveTargetX = aimX + Math.cos(angle) * standoff;
                moveTargetY = aimY + Math.sin(angle) * standoff;
              } else if (targetBldg) {
                if (attackRange >= 3.0) {
                  const firingSpot = this.pathfinder.findOptimalRangedAttackTile(
                    targetBldg.x, targetBldg.y,
                    targetBldg.width, targetBldg.height,
                    unit.x, unit.y,
                    3.0, attackRange * 0.85
                  );
                  if (firingSpot) {
                    moveTargetX = firingSpot.x;
                    moveTargetY = firingSpot.y;
                  } else {
                    const adj = this.findAdjacentWalkableToBuilding(targetBldg.x, targetBldg.y, targetBldg.width, targetBldg.height, unit.x, unit.y);
                    if (adj) {
                      moveTargetX = adj.x;
                      moveTargetY = adj.y;
                    }
                  }
                } else {
                  const adj = this.findAdjacentWalkableToBuilding(targetBldg.x, targetBldg.y, targetBldg.width, targetBldg.height, unit.x, unit.y);
                  if (adj) {
                    moveTargetX = adj.x;
                    moveTargetY = adj.y;
                  }
                }
              }

              // Only re-path if no path exists, or if destination changed by > 2.0 tiles
              const endPath = unit.path && unit.path.length > 0 ? unit.path[unit.path.length - 1] : null;
              if (!endPath || Math.hypot(endPath.x - moveTargetX, endPath.y - moveTargetY) > 2.0) {
                if (unit.type === 'dragon') {
                  unit.path = [{ x: moveTargetX, y: moveTargetY }];
                } else {
                  this.requestPathWithBackoff(unit, moveTargetX, moveTargetY, 6000);
                }
              }
            }
            this.stepUnitMovement(unit, speed, dt);
          }
          break;
        }

        case 'gathering': {
          if (unit.type !== 'worker') {
            unit.state = 'idle';
            break;
          }

          const carryBonus = player.researchedTechs.includes('logistics_caravans')
            ? (TECHNOLOGIES.logistics_caravans.effects.workerCarryBonus ?? 5)
            : 0;
          const maxCarry = 15 + carryBonus;

          // If bag is full, return to nearest drop-off
          if (unit.carriedResourceAmount >= maxCarry) {
            unit.state = 'returning_resources';
            break;
          }

          // 1. Check if target is a friendly Farm building
          const farmBldg = unit.targetEntityId ? this.buildings.get(unit.targetEntityId) : undefined;
          if (farmBldg && farmBldg.type === 'farm' && farmBldg.isConstructed && farmBldg.ownerId === unit.ownerId) {
            const clampedX = Math.max(farmBldg.x, Math.min(farmBldg.x + farmBldg.width, unit.x));
            const clampedY = Math.max(farmBldg.y, Math.min(farmBldg.y + farmBldg.height, unit.y));
            const distToEdge = Math.hypot(unit.x - clampedX, unit.y - clampedY);

            if (distToEdge <= 2.2) {
              unit.path = undefined;
              unit.facingAngle = Math.atan2((farmBldg.y + farmBldg.height / 2) - unit.y, (farmBldg.x + farmBldg.width / 2) - unit.x);

              if (unit.gatherCooldown <= 0) {
                unit.carriedResourceType = 'food';
                unit.carriedResourceAmount += 3;
                unit.gatherCooldown = 1.0;
                if (unit.carriedResourceAmount >= maxCarry) {
                  unit.state = 'returning_resources';
                }
              }
            } else {
              if (!unit.path || unit.path.length === 0) {
                const targetTile = this.findAdjacentWalkableToBuilding(farmBldg.x, farmBldg.y, farmBldg.width, farmBldg.height) || { x: clampedX, y: clampedY };
                this.requestPathWithBackoff(unit, targetTile.x, targetTile.y, 6000);
              }
              this.stepUnitMovement(unit, speed, dt);
            }
            break;
          }

          // 2. Resource Node gathering (wood, stone, metal, wild fruit)
          const node = unit.targetEntityId ? this.resourceNodes.get(unit.targetEntityId) : undefined;
          if (!node || node.amount <= 0) {
            // Find another node of SAME type nearby (e.g. wood -> next tree)
            const preferredType = unit.carriedResourceType;
            const nextNode = (preferredType ? this.findNearestResourceNode(unit.x, unit.y, preferredType) : null) || this.findNearestResourceNode(unit.x, unit.y);
            if (nextNode) {
              unit.targetEntityId = nextNode.id;
              const targetSpot = this.pathfinder.findNearestWalkable(nextNode.x, nextNode.y, 4) || { x: nextNode.x, y: nextNode.y };
              unit.path = this.pathfinder.findPath(unit.x, unit.y, targetSpot.x, targetSpot.y);
            } else if (!this.assignWorkerToBestJob(unit)) {
              unit.state = 'idle';
            }
            break;
          }

          const dist = Math.hypot(node.x - unit.x, node.y - unit.y);
          if (dist <= 2.2) {
            unit.path = undefined;
            unit.facingAngle = Math.atan2(node.y - unit.y, node.x - unit.x);

            if (unit.gatherCooldown <= 0) {
              const harvestAmt = Math.min(3, node.amount);
              node.amount -= harvestAmt;
              unit.carriedResourceType = node.type;
              unit.carriedResourceAmount += harvestAmt;
              unit.gatherCooldown = 1.0;

              if (node.amount <= 0) {
                // Free up walkability & permanently convert depleted forest tile so wood cannot respawn infinitely
                if (node.type === 'wood') {
                  this.pathfinder.setWalkable(node.x, node.y, true);
                  const tile = this.mapData.tiles[node.y * this.mapData.width + node.x];
                  if (tile && tile.terrain === 'forest') {
                    tile.terrain = this.settings.mapType === 'desert_oasis' ? 'sand' : 'grass';
                    tile.walkable = true;
                    this.clearedWoodTiles.push([node.x, node.y]);
                    this.allClearedWoodTiles.push([node.x, node.y]);
                  }
                }
                this.resourceNodes.delete(node.id);
              }

              if (unit.carriedResourceAmount >= maxCarry) {
                unit.state = 'returning_resources';
              }
            }
          } else {
            if (!unit.path || unit.path.length === 0) {
              const targetSpot = this.pathfinder.findNearestWalkable(node.x, node.y, 4) || { x: node.x, y: node.y };
              this.requestPathWithBackoff(unit, targetSpot.x, targetSpot.y, 6000);
            }
            this.stepUnitMovement(unit, speed, dt);
          }
          break;
        }

        case 'returning_resources': {
          const dropOff = this.findNearestDropOff(unit.ownerId, unit.carriedResourceType || 'food', unit.x, unit.y);
          if (!dropOff) {
            if (!this.assignWorkerToBestJob(unit)) {
              unit.state = 'idle';
            }
            break;
          }

          const dropX = dropOff.x + dropOff.width / 2;
          const dropY = dropOff.y + dropOff.height / 2;
          const dist = Math.hypot(dropX - unit.x, dropY - unit.y);

          if (dist <= Math.max(dropOff.width, dropOff.height) + 1.2) {
            // Deposit resources (exact tech effects from TECHNOLOGIES constants)
            if (unit.carriedResourceType && unit.carriedResourceAmount > 0) {
              let bonus = civ.gatherRateMultiplier;
              if (unit.carriedResourceType === 'wood' && player.researchedTechs.includes('forestry_axes')) {
                bonus *= 1 + (TECHNOLOGIES.forestry_axes.effects.gatherWoodBonus ?? 0.20);
              }
              if (unit.carriedResourceType === 'food' && player.researchedTechs.includes('crop_rotation')) {
                const targetBldg = unit.targetEntityId ? this.buildings.get(unit.targetEntityId) : undefined;
                if (targetBldg && targetBldg.type === 'farm') {
                  bonus *= 1 + (TECHNOLOGIES.crop_rotation.effects.gatherFoodBonus ?? 0.25);
                }
              }
              if ((unit.carriedResourceType === 'stone' || unit.carriedResourceType === 'metal') && player.researchedTechs.includes('deep_shaft_mining')) {
                bonus *= 1 + (TECHNOLOGIES.deep_shaft_mining.effects.gatherStoneMetalBonus ?? 0.25);
              }

              const totalAdded = Math.round(unit.carriedResourceAmount * bonus);
              if (this.settings.sharedTeamEconomy) {
                // Split evenly across living teammates so total team gain === totalAdded (no duplication!)
                const teamMembers = Array.from(this.players.values()).filter(
                  tm => tm.team === player.team && !tm.isDefeated
                );
                const count = Math.max(1, teamMembers.length);
                const share = Math.floor(totalAdded / count);
                const remainder = totalAdded - share * count;
                for (const tm of teamMembers) {
                  const amount = share + (tm.id === player.id ? remainder : 0);
                  tm.resources[unit.carriedResourceType] += amount;
                  tm.stats.resourcesGathered[unit.carriedResourceType] += amount;
                }
              } else {
                player.resources[unit.carriedResourceType] += totalAdded;
                player.stats.resourcesGathered[unit.carriedResourceType] += totalAdded;
              }

              unit.carriedResourceAmount = 0;
            }

            // Return to gathering
            if (unit.targetEntityId && this.resourceNodes.has(unit.targetEntityId)) {
              unit.state = 'gathering';
              const node = this.resourceNodes.get(unit.targetEntityId)!;
              const targetSpot = this.pathfinder.findNearestWalkable(node.x, node.y, 4) || { x: node.x, y: node.y };
              unit.path = this.pathfinder.findPath(unit.x, unit.y, targetSpot.x, targetSpot.y);
            } else if (unit.targetEntityId && this.buildings.has(unit.targetEntityId) && this.buildings.get(unit.targetEntityId)!.type === 'farm') {
              unit.state = 'gathering';
              const farm = this.buildings.get(unit.targetEntityId)!;
              const targetTile = this.findAdjacentWalkableToBuilding(farm.x, farm.y, farm.width, farm.height) || { x: farm.x, y: farm.y };
              unit.path = this.pathfinder.findPath(unit.x, unit.y, targetTile.x, targetTile.y);
            } else {
              // The specific node was depleted while returning resources!
              // Search for another node of the SAME resource type so worker keeps their profession!
              const sameTypeNode = unit.carriedResourceType ? this.findNearestResourceNode(unit.x, unit.y, unit.carriedResourceType) : null;
              if (sameTypeNode) {
                unit.state = 'gathering';
                unit.targetEntityId = sameTypeNode.id;
                const targetSpot = this.pathfinder.findNearestWalkable(sameTypeNode.x, sameTypeNode.y, 4) || { x: sameTypeNode.x, y: sameTypeNode.y };
                unit.path = this.pathfinder.findPath(unit.x, unit.y, targetSpot.x, targetSpot.y);
              } else if (!this.assignWorkerToBestJob(unit)) {
                unit.state = 'idle';
              }
            }
          } else {
            if (!unit.path || unit.path.length === 0) {
              const targetTile = this.findAdjacentWalkableToBuilding(dropOff.x, dropOff.y, dropOff.width, dropOff.height) || { x: dropX, y: dropY };
              this.requestPathWithBackoff(unit, targetTile.x, targetTile.y, 6000);
            }
            this.stepUnitMovement(unit, speed, dt);
          }
          break;
        }



        case 'building':
        case 'repairing': {
          const bldg = unit.targetEntityId ? this.buildings.get(unit.targetEntityId) : undefined;
          if (!bldg) {
            unit.state = 'idle';
            break;
          }

          const clampedX = Math.max(bldg.x, Math.min(bldg.x + bldg.width, unit.x));
          const clampedY = Math.max(bldg.y, Math.min(bldg.y + bldg.height, unit.y));
          const distToEdge = Math.hypot(unit.x - clampedX, unit.y - clampedY);

          if (distToEdge <= 1.8) {
            unit.path = undefined;
            unit.facingAngle = Math.atan2((bldg.y + bldg.height / 2) - unit.y, (bldg.x + bldg.width / 2) - unit.x);

            if (!bldg.isConstructed) {
              // Advance construction
              const defBldg = BUILDING_DEFINITIONS[bldg.type];
              let rate = 100 / defBldg.constructionTime;
              if (player.researchedTechs.includes('architecture')) rate *= 1.25;

              bldg.constructionProgress += rate * dt;
              const progressHp = Math.floor((0.10 + 0.90 * Math.min(100, bldg.constructionProgress) / 100) * bldg.maxHp);
              bldg.hp = Math.min(bldg.maxHp, Math.max(bldg.hp, progressHp));

              if (bldg.constructionProgress >= 100) {
                bldg.isConstructed = true;
                bldg.constructionProgress = 100;
                bldg.hp = bldg.maxHp;
                player.stats.buildingsConstructed++;
                player.maxPopulation += defBldg.populationProvided;
                this.territoryDirty = true;

                this.pendingEvents.push({ type: 'BUILDING_COMPLETED', buildingId: bldg.id });
                unit.state = 'idle';
                unit.targetEntityId = undefined;

                // Any other workers also working on this building finish and auto-assign to best available job
                for (const other of this.units.values()) {
                  if (other.targetEntityId === bldg.id && (other.state === 'building' || other.state === 'repairing')) {
                    other.state = 'idle';
                    other.targetEntityId = undefined;
                    this.assignWorkerToBestJob(other);
                  }
                }
                this.assignWorkerToBestJob(unit);
              }
            } else if (bldg.hp < bldg.maxHp) {
              // Repairing (35% of build cost scaled proportionally across repaired HP)
              const hpToRestore = Math.min(bldg.maxHp - bldg.hp, 40 * dt);
              const defBldg = BUILDING_DEFINITIONS[bldg.type];
              const ratio = (hpToRestore / Math.max(1, bldg.maxHp)) * 0.35;
              const costWood = defBldg.cost.wood * ratio;
              const costStone = defBldg.cost.stone * ratio;
              const costMetal = defBldg.cost.metal * ratio;
              const bldgOwner = this.players.get(bldg.ownerId) || player;
              if (bldgOwner.resources.wood >= costWood && bldgOwner.resources.stone >= costStone && bldgOwner.resources.metal >= costMetal) {
                bldgOwner.resources.wood -= costWood;
                bldgOwner.resources.stone -= costStone;
                bldgOwner.resources.metal -= costMetal;
                bldg.hp = Math.min(bldg.maxHp, bldg.hp + hpToRestore);
                if (bldg.hp >= bldg.maxHp) {
                  unit.state = 'idle';
                  unit.targetEntityId = undefined;
                  this.assignWorkerToBestJob(unit);
                }
              } else {
                unit.state = 'idle';
                unit.targetEntityId = undefined;
              }
            } else {
              unit.state = 'idle';
              unit.targetEntityId = undefined;
              this.assignWorkerToBestJob(unit);
            }
          } else {
            if (!unit.path || unit.path.length === 0) {
              const targetTile = this.findAdjacentWalkableToBuilding(bldg.x, bldg.y, bldg.width, bldg.height) || { x: clampedX, y: clampedY };
              this.requestPathWithBackoff(unit, targetTile.x, targetTile.y, 6000);
            }
            this.stepUnitMovement(unit, speed, dt);
          }
          break;
        }
      }
    }

    // Soft friendly unit separation (repulsion) optimized with spatial partitioning O(N)
    this.spatialGrid.forEachNearbyPair((u1, u2) => {
      const dx = u2.x - u1.x;
      const dy = u2.y - u1.y;
      const distSq = dx * dx + dy * dy;
      const minGap = (u1.type === 'siege_unit' || u2.type === 'siege_unit') ? 1.15 : 0.65;
      const minGapSq = minGap * minGap;

      if (distSq < minGapSq && distSq > 0.0001) {
        const dist = Math.sqrt(distSq);
        const overlap = (minGap - dist) * 0.5;
        const nx = (dx / dist) * overlap * 0.25;
        const ny = (dy / dist) * overlap * 0.25;

        const p1x = Math.floor(u1.x - nx);
        const p1y = Math.floor(u1.y - ny);
        if (this.pathfinder.isWalkable(p1x, p1y)) {
          u1.x -= nx;
          u1.y -= ny;
        }

        const p2x = Math.floor(u2.x + nx);
        const p2y = Math.floor(u2.y + ny);
        if (this.pathfinder.isWalkable(p2x, p2y)) {
          u2.x += nx;
          u2.y += ny;
        }
      }
    });
  }

  private stepUnitMovement(unit: UnitData, speed: number, dt: number): void {
    if (!unit.path || unit.path.length === 0) {
      if (unit.state === 'moving') unit.state = 'idle';
      unit.stuckTicks = 0;
      return;
    }

    // Line of sight shortcut: if next waypoint after current is directly reachable with clearance, skip current
    if (unit.path.length >= 2) {
      const pNext = unit.path[1];
      const clearance = unit.type === 'siege_unit' ? 0.35 : 0.18;
      if (this.pathfinder.hasLineOfSight(unit.x, unit.y, pNext.x, pNext.y, clearance)) {
        unit.path.shift();
      }
    }

    const nextPoint = unit.path[0];
    const dx = nextPoint.x - unit.x;
    const dy = nextPoint.y - unit.y;
    const dist = Math.hypot(dx, dy);
    const moveStep = speed * dt;

    unit.facingAngle = Math.atan2(dy, dx);

    // Anti-stuck progress tracking
    const prevX = unit.x;
    const prevY = unit.y;

    if (dist <= moveStep) {
      unit.x = nextPoint.x;
      unit.y = nextPoint.y;
      unit.path.shift();
      unit.stuckTicks = 0;
      if (unit.path.length === 0 && unit.state === 'moving') {
        unit.state = 'idle';
        unit.path = undefined;
        if (unit.type === 'scout' && unit.autoExploring) {
          const nextTarget = this.findNextExplorationTarget(unit);
          if (nextTarget) {
            if (this.requestPathWithBackoff(unit, nextTarget.x, nextTarget.y, 8000)) {
              unit.targetX = nextTarget.x;
              unit.targetY = nextTarget.y;
              unit.state = 'moving';
            }
          }
        }
      }
    } else {
      const newX = unit.x + (dx / dist) * moveStep;
      const newY = unit.y + (dy / dist) * moveStep;

      // Aerial units fly over water, walls, and ground obstacles; ground units check walkability with wall-sliding
      if (unit.type === 'dragon') {
        if (newX >= 1 && newX <= this.mapData.width - 1 && newY >= 1 && newY <= this.mapData.height - 1) {
          unit.x = newX;
          unit.y = newY;
        }
      } else if (this.pathfinder.isWalkable(Math.floor(newX), Math.floor(newY))) {
        unit.x = newX;
        unit.y = newY;
      } else if (this.pathfinder.isWalkable(Math.floor(newX), Math.floor(unit.y))) {
        // Slide horizontally along X axis when brushing vertical obstacles
        unit.x = newX;
      } else if (this.pathfinder.isWalkable(Math.floor(unit.x), Math.floor(newY))) {
        // Slide vertically along Y axis when brushing horizontal obstacles
        unit.y = newY;
      } else {
        unit.stuckTicks = (unit.stuckTicks || 0) + 1;
      }
    }

    const actualDistMoved = Math.hypot(unit.x - prevX, unit.y - prevY);
    if (actualDistMoved < 0.015) {
      unit.stuckTicks = (unit.stuckTicks || 0) + 1;
    } else {
      unit.stuckTicks = 0;
    }

    // Unstuck recovery if blocked for 5+ consecutive ticks (0.25s)
    if ((unit.stuckTicks || 0) >= 5) {
      unit.stuckTicks = 0;
      if (unit.path && unit.path.length > 1) {
        // Skip problematic waypoint
        unit.path.shift();
      } else if (unit.targetX !== undefined && unit.targetY !== undefined) {
        // Recalculate path from clean nearby tile with backoff
        const safeStart = this.pathfinder.findNearestWalkable(unit.x, unit.y, 8) || { x: unit.x, y: unit.y };
        const origX = unit.x;
        const origY = unit.y;
        unit.x = safeStart.x;
        unit.y = safeStart.y;
        this.requestPathWithBackoff(unit, unit.targetX, unit.targetY, 6000);
        unit.x = origX;
        unit.y = origY;
      } else {
        unit.path = undefined;
        if (unit.state === 'moving') unit.state = 'idle';
      }
    }
  }

  private executeUnitAttack(
    attacker: UnitData,
    targetUnit: UnitData | undefined,
    targetBldg: BuildingData | undefined,
    def: any,
    player: PlayerState
  ): void {
    let damage = def.damage;

    // Apply military upgrades from TECHNOLOGIES definitions
    if ((attacker.type === 'basic_infantry' || attacker.type === 'spearman') && player.researchedTechs.includes('forged_blades')) {
      damage *= 1 + (TECHNOLOGIES.forged_blades.effects.infantryDamageBonus ?? 0.20);
    }
    if (attacker.type === 'ranged_infantry' && player.researchedTechs.includes('bodkin_arrows')) {
      damage *= 1 + (TECHNOLOGIES.bodkin_arrows.effects.rangedDamageBonus ?? 0.20);
    }
    if (attacker.type === 'siege_unit' && player.researchedTechs.includes('siege_engineering')) {
      damage *= 1 + (TECHNOLOGIES.siege_engineering.effects.siegeDamageBonus ?? 0.35);
    }

    if (targetUnit) {
      const bonus = def.bonusMultiplierVs?.[targetUnit.type] || 1.0;
      const targetDef = UNIT_DEFINITIONS[targetUnit.type];
      const isRanged = (def.attackRange ?? 1.0) >= 2.5;
      const armor = isRanged ? (targetDef?.pierceArmor ?? 0) : (targetDef?.meleeArmor ?? 0);
      const finalDamage = Math.max(1, Math.round(damage * bonus) - armor);
      targetUnit.hp -= finalDamage;

      this.pendingEvents.push({
        type: 'ATTACK_HIT',
        attackerId: attacker.id,
        targetId: targetUnit.id,
        damage: finalDamage
      });

      if (targetUnit.hp <= 0) {
        targetUnit.state = 'dead';
        const targetOwner = this.players.get(targetUnit.ownerId);
        if (targetOwner) {
          targetOwner.population = Math.max(0, targetOwner.population - targetDef.populationCost);
        }
        player.stats.enemiesDefeated++;
        this.pendingEvents.push({ type: 'UNIT_DIED', unitId: targetUnit.id, killerId: attacker.id });
        this.removeDeadUnit(targetUnit.id);
        attacker.state = 'idle';
        attacker.targetEntityId = undefined;
        attacker.path = undefined;
        this.checkVictoryConditions();
      } else {
        // Retaliate only if idle (respect stand_ground and explicit moving commands!)
        if (targetUnit.type !== 'worker' && targetUnit.type !== 'trade_cart' && targetUnit.state === 'idle') {
          const distToAttacker = Math.hypot(attacker.x - targetUnit.x, attacker.y - targetUnit.y);
          const targetPlayer = this.players.get(targetUnit.ownerId);
          let targetRange = targetDef.attackRange;
          if (targetUnit.type === 'ranged_infantry' && targetPlayer?.researchedTechs.includes('bodkin_arrows')) {
            targetRange += 1.0;
          }
          if (targetUnit.stance !== 'stand_ground' || distToAttacker <= targetRange + 0.3) {
            targetUnit.state = 'attacking';
            targetUnit.targetEntityId = attacker.id;
          }
        }
        // Nearby idle friendly military units rush to defend (never hijack moving or stand_ground units!)
        const defenders = this.spatialGrid.queryInRadius(targetUnit.x, targetUnit.y, 25);
        for (let i = 0; i < defenders.length; i++) {
          const ally = defenders[i];
          if (ally.team === targetUnit.team && ally.id !== targetUnit.id && ally.type !== 'worker' && ally.type !== 'scout' && ally.type !== 'trade_cart') {
            if (ally.state === 'idle' && ally.stance !== 'stand_ground') {
              ally.state = 'attacking';
              ally.targetEntityId = attacker.id;
            }
          }
        }
      }
    } else if (targetBldg) {
      const bonus = def.bonusMultiplierVs?.['buildings'] || 1.0;
      const finalDamage = Math.max(1, Math.round(damage * bonus));
      targetBldg.hp -= finalDamage;

      this.pendingEvents.push({
        type: 'ATTACK_HIT',
        attackerId: attacker.id,
        targetId: targetBldg.id,
        damage: finalDamage
      });

      if (targetBldg.hp <= 0) {
        this.destroyBuilding(targetBldg.id);
        attacker.state = 'idle';
        attacker.targetEntityId = undefined;
        attacker.path = undefined;
      } else {
        // Nearby idle friendly military defenders rush to defend structure (respect stand_ground & moving!)
        const defenders = this.spatialGrid.queryInRadius(targetBldg.x + targetBldg.width / 2, targetBldg.y + targetBldg.height / 2, 30);
        for (let i = 0; i < defenders.length; i++) {
          const ally = defenders[i];
          if (ally.team === targetBldg.team && ally.type !== 'worker' && ally.type !== 'scout' && ally.type !== 'trade_cart') {
            if (ally.state === 'idle' && ally.stance !== 'stand_ground') {
              ally.state = 'attacking';
              ally.targetEntityId = attacker.id;
            }
          }
        }
      }
    }
  }

  private updateBuildings(dt: number): void {
    for (const bldg of this.buildings.values()) {
      const player = this.players.get(bldg.ownerId);
      if (!player) continue;

      // Defensive attacks (Town Centre, Fort, Watchtower)
      const def = BUILDING_DEFINITIONS[bldg.type];
      if (bldg.isConstructed && def.attackDamage && def.attackRange) {
        if (!bldg.attackCooldown) bldg.attackCooldown = 0;
        if (bldg.attackCooldown > 0) bldg.attackCooldown -= dt;

        if (bldg.attackCooldown <= 0) {
          // Find closest enemy unit in range
          let closestEnemy: UnitData | null = null;
          let maxRange = def.attackRange;
          if (bldg.type === 'watchtower' && player.researchedTechs.includes('arrow_slits')) {
            maxRange += 1.5;
          }
          let closestDist = maxRange;

          const cx = bldg.x + bldg.width / 2;
          const cy = bldg.y + bldg.height / 2;

          const nearbyEnemies = this.spatialGrid.queryInRadius(cx, cy, maxRange);
          for (let i = 0; i < nearbyEnemies.length; i++) {
            const u = nearbyEnemies[i];
            if (u.team !== bldg.team && u.state !== 'dead') {
              const d = Math.hypot(u.x - cx, u.y - cy);
              if (d < closestDist) {
                closestDist = d;
                closestEnemy = u;
              }
            }
          }

          if (closestEnemy) {
            let rawDmg = def.attackDamage;
            if (bldg.type === 'watchtower' && player.researchedTechs.includes('arrow_slits')) {
              rawDmg *= 1 + (TECHNOLOGIES.arrow_slits.effects.towerBonus ?? 0.25);
            }
            const udef = UNIT_DEFINITIONS[closestEnemy.type];
            const dmg = Math.max(1, Math.round(rawDmg) - (udef?.pierceArmor ?? 0));

            closestEnemy.hp -= dmg;
            bldg.attackCooldown = def.attackCooldown || 1.5;

            this.pendingEvents.push({
              type: 'ATTACK_HIT',
              attackerId: bldg.id,
              targetId: closestEnemy.id,
              damage: dmg
            });

            if (closestEnemy.hp <= 0) {
              closestEnemy.state = 'dead';
              const enemyOwner = this.players.get(closestEnemy.ownerId);
              if (enemyOwner) {
                enemyOwner.population = Math.max(0, enemyOwner.population - udef.populationCost);
              }
              player.stats.enemiesDefeated++;
              this.pendingEvents.push({ type: 'UNIT_DIED', unitId: closestEnemy.id, killerId: bldg.id });
              this.removeDeadUnit(closestEnemy.id);
              this.checkVictoryConditions();
            }
          }
        }
      }

      // Production queues
      if (bldg.isConstructed && bldg.productionQueue.length > 0) {
        const item = bldg.productionQueue[0];
        const civ = CIVILIZATIONS[player.civ];

        let speedMultiplier = 1.0;
        if (item.category === 'unit' && player.researchedTechs.includes('standing_army')) {
          speedMultiplier *= 1.25;
        }
        if (item.category === 'tech') {
          speedMultiplier *= civ.researchSpeedMultiplier;
        }

        item.progress += (dt * speedMultiplier / item.totalTime) * 100;

        if (item.progress >= 100) {
          // Finished item
          bldg.productionQueue.shift();

          if (item.category === 'unit') {
            this.spawnTrainedUnit(bldg, item.itemType as UnitType);
          } else if (item.category === 'tech') {
            player.researchedTechs.push(item.itemType);
            player.stats.technologiesResearched++;
            this.pendingEvents.push({ type: 'TECH_RESEARCHED', playerId: player.id, techId: item.itemType });

            // Apply immediate one-time structural or population tech bonuses
            if (item.itemType === 'urban_planning') {
              player.maxPopulation += 15;
            } else if (item.itemType === 'masonry') {
              for (const b of this.buildings.values()) {
                if (b.ownerId === player.id) {
                  b.maxHp = Math.round(b.maxHp * 1.25);
                  b.hp = Math.round(b.hp * 1.25);
                }
              }
            } else if (item.itemType === 'barding_stirrups') {
              for (const u of this.units.values()) {
                if (u.ownerId === player.id && u.type === 'cavalry') {
                  u.maxHp = Math.round(u.maxHp * 1.25);
                  u.hp = Math.round(u.hp * 1.25);
                }
              }
            }
          } else if (item.category === 'age') {
            player.age = item.itemType as AgeName;
            this.pendingEvents.push({ type: 'AGE_ADVANCED', playerId: player.id, newAge: player.age });

            // In the last age advancement (Industrial Age), troops spawn instantly after research!
            if (player.age === 'Industrial Age') {
              // 1. Immediately complete and spawn all units currently queued in any production building
              for (const b of this.buildings.values()) {
                if (b.ownerId === player.id && b.isConstructed) {
                  const queuedUnits = b.productionQueue.filter(q => q.category === 'unit');
                  b.productionQueue = b.productionQueue.filter(q => q.category !== 'unit');
                  for (const q of queuedUnits) {
                    this.spawnTrainedUnit(b, q.itemType as UnitType);
                  }
                }
              }

              // 2. Spawn an elite vanguard battalion of Industrial troops as an immediate reward
              const tc = Array.from(this.buildings.values()).find(b => b.ownerId === player.id && b.type === 'town_centre');
              if (tc) {
                const vanguardTroops: UnitType[] = ['advanced_unit', 'ranged_infantry', 'cavalry', 'siege_unit'];
                for (const uType of vanguardTroops) {
                  const udef = UNIT_DEFINITIONS[uType];
                  if (player.population + udef.populationCost <= player.maxPopulation) {
                    player.population += udef.populationCost;
                    this.spawnTrainedUnit(tc, uType);
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  private spawnTrainedUnit(bldg: BuildingData, unitType: UnitType): void {
    const udef = UNIT_DEFINITIONS[unitType];
    const uid = `unit_${this.unitIdCounter++}`;
    const player = this.players.get(bldg.ownerId);

    // Find spawn spot at building edge (findAdjacentWalkableToBuilding already returns tile center .5!)
    let spawnX = bldg.x + bldg.width + 0.5;
    let spawnY = bldg.y + bldg.height / 2;

    const adjSpot = this.findAdjacentWalkableToBuilding(bldg.x, bldg.y, bldg.width, bldg.height, spawnX, spawnY);
    if (adjSpot) {
      spawnX = adjSpot.x;
      spawnY = adjSpot.y;
    } else {
      const nearSpot = this.pathfinder.findNearestWalkable(spawnX, spawnY, 8);
      if (nearSpot) {
        spawnX = nearSpot.x + 0.5;
        spawnY = nearSpot.y + 0.5;
      }
    }

    const maxHp = this.getUnitMaxHp(player, unitType);

    const unit: UnitData = {
      id: uid,
      type: unitType,
      ownerId: bldg.ownerId,
      team: bldg.team,
      x: spawnX,
      y: spawnY,
      hp: maxHp,
      maxHp: maxHp,
      state: 'idle',
      carriedResourceAmount: 0,
      attackCooldown: 0,
      gatherCooldown: 0,
      facingAngle: 0
    };

    this.units.set(uid, unit);

    this.pendingEvents.push({
      type: 'UNIT_SPAWNED',
      unitId: uid,
      ownerId: bldg.ownerId,
      unitType: unitType,
      x: spawnX,
      y: spawnY
    });

    if (unitType === 'scout') {
      unit.autoExploring = true;
      const target = this.findNextExplorationTarget(unit);
      if (target) {
        const path = this.pathfinder.findPath(unit.x, unit.y, target.x, target.y);
        if (path && path.length > 0) {
          unit.targetX = target.x;
          unit.targetY = target.y;
          unit.path = path;
          unit.state = 'moving';
        }
      }
    }

    if (unitType === 'trade_cart') {
      let bestDest: BuildingData | null = null;
      let maxDist = 0;
      for (const b of this.buildings.values()) {
        if (b.id !== bldg.id && b.hp > 0 && b.isConstructed && (b.type === 'town_centre' || b.type === 'market')) {
          if (b.team === bldg.team) {
            const d = Math.hypot(b.x - bldg.x, b.y - bldg.y);
            if (d > maxDist) {
              maxDist = d;
              bestDest = b;
            }
          }
        }
      }
      if (bestDest) {
        unit.state = 'trading';
        unit.tradeSourceId = bldg.id;
        unit.tradeTargetId = bestDest.id;
        unit.tradeGoldYield = Math.max(15, Math.round(maxDist * 1.5));
        unit.targetX = bestDest.x + bestDest.width / 2;
        unit.targetY = bestDest.y + bestDest.height / 2;
        unit.path = this.pathfinder.findPath(unit.x, unit.y, unit.targetX, unit.targetY);
      }
    }

    if (unitType === 'worker') {
      if (bldg.rallyPoint) {
        if (bldg.rallyPoint.targetEntityId) {
          const resNode = this.resourceNodes.get(bldg.rallyPoint.targetEntityId);
          if (resNode && resNode.amount > 0) {
            unit.state = 'gathering';
            unit.targetEntityId = resNode.id;
            const targetSpot = this.pathfinder.findNearestWalkable(resNode.x, resNode.y, 4) || { x: resNode.x, y: resNode.y };
            unit.targetX = targetSpot.x;
            unit.targetY = targetSpot.y;
            unit.path = this.pathfinder.findPath(unit.x, unit.y, targetSpot.x, targetSpot.y);
          } else {
            const targetBldg = this.buildings.get(bldg.rallyPoint.targetEntityId);
            if (targetBldg) {
              unit.state = (!targetBldg.isConstructed || targetBldg.hp < targetBldg.maxHp) ? 'building' : 'idle';
              unit.targetEntityId = targetBldg.id;
              const adj = this.findAdjacentWalkableToBuilding(targetBldg.x, targetBldg.y, targetBldg.width, targetBldg.height, unit.x, unit.y);
              if (adj) {
                unit.targetX = adj.x;
                unit.targetY = adj.y;
                unit.path = this.pathfinder.findPath(unit.x, unit.y, adj.x, adj.y);
              }
            } else {
              unit.state = 'moving';
              unit.targetX = bldg.rallyPoint.x;
              unit.targetY = bldg.rallyPoint.y;
              unit.path = this.pathfinder.findPath(unit.x, unit.y, bldg.rallyPoint.x, bldg.rallyPoint.y);
            }
          }
        } else {
          unit.state = 'moving';
          unit.targetX = bldg.rallyPoint.x;
          unit.targetY = bldg.rallyPoint.y;
          unit.path = this.pathfinder.findPath(unit.x, unit.y, bldg.rallyPoint.x, bldg.rallyPoint.y);
        }
      } else {
        this.assignWorkerToBestJob(unit);
      }
    } else if (bldg.rallyPoint) {
      if (bldg.rallyPoint.targetEntityId) {
        const enemyUnit = this.units.get(bldg.rallyPoint.targetEntityId);
        const enemyBldg = this.buildings.get(bldg.rallyPoint.targetEntityId);
        if (enemyUnit && enemyUnit.team !== bldg.team && enemyUnit.state !== 'dead') {
          unit.state = 'attacking';
          unit.targetEntityId = enemyUnit.id;
          unit.targetX = enemyUnit.x;
          unit.targetY = enemyUnit.y;
          unit.path = this.pathfinder.findPath(unit.x, unit.y, enemyUnit.x, enemyUnit.y);
        } else if (enemyBldg && enemyBldg.team !== bldg.team && enemyBldg.hp > 0) {
          unit.state = 'attacking';
          unit.targetEntityId = enemyBldg.id;
          const adj = this.findAdjacentWalkableToBuilding(enemyBldg.x, enemyBldg.y, enemyBldg.width, enemyBldg.height, unit.x, unit.y);
          if (adj) {
            unit.targetX = adj.x;
            unit.targetY = adj.y;
            unit.path = this.pathfinder.findPath(unit.x, unit.y, adj.x, adj.y);
          }
        } else {
          unit.state = 'moving';
          unit.targetX = bldg.rallyPoint.x;
          unit.targetY = bldg.rallyPoint.y;
          unit.path = this.pathfinder.findPath(unit.x, unit.y, bldg.rallyPoint.x, bldg.rallyPoint.y);
        }
      } else {
        unit.state = 'moving';
        unit.targetX = bldg.rallyPoint.x;
        unit.targetY = bldg.rallyPoint.y;
        unit.path = this.pathfinder.findPath(unit.x, unit.y, bldg.rallyPoint.x, bldg.rallyPoint.y);
      }
    }
  }


  public destroyBuilding(bldgId: string): void {
    const bldg = this.buildings.get(bldgId);
    if (!bldg) return;

    // Free up tiles for pathfinding
    for (let dx = 0; dx < bldg.width; dx++) {
      for (let dy = 0; dy < bldg.height; dy++) {
        this.pathfinder.setWalkable(bldg.x + dx, bldg.y + dy, true);
      }
    }

    const player = this.players.get(bldg.ownerId);
    if (player) {
      const def = BUILDING_DEFINITIONS[bldg.type];
      if (bldg.isConstructed) {
        player.maxPopulation = Math.max(10, player.maxPopulation - def.populationProvided);
      }

      // 100% refund for ALL queued items (units incl. knowledge, technologies, and age advances)
      if (bldg.productionQueue && bldg.productionQueue.length > 0) {
        for (const item of bldg.productionQueue) {
          this.refundQueueItem(player, item);
        }
      }
      this.syncPlayerPopulation(player.id);
    }

    this.buildings.delete(bldgId);
    this.territoryDirty = true;
    this.pendingEvents.push({ type: 'BUILDING_DESTROYED', buildingId: bldgId });
    this.checkVictoryConditions();
  }

  public syncPlayerPopulation(playerId: string): void {
    const player = this.players.get(playerId);
    if (!player) return;
    let currentPop = 0;
    for (const u of this.units.values()) {
      if (u.ownerId === playerId && u.state !== 'dead') {
        const udef = UNIT_DEFINITIONS[u.type];
        currentPop += udef ? udef.populationCost : 1;
      }
    }
    for (const b of this.buildings.values()) {
      if (b.ownerId === playerId && b.productionQueue) {
        for (const item of b.productionQueue) {
          if (item.category === 'unit') {
            const udef = UNIT_DEFINITIONS[item.itemType as UnitType];
            currentPop += udef ? udef.populationCost : 1;
          }
        }
      }
    }
    player.population = currentPop;
  }

  
  public updateExploration(): void {
    const w = this.mapData.width;
    const h = this.mapData.height;

    const visionSources: { team: number; x: number; y: number; r: number }[] = [];

    for (const u of this.units.values()) {
      if (u.state === 'dead') continue;
      const grid = this.teamExploredGrids.get(u.team);
      if (!grid) continue;
      const owner = this.players.get(u.ownerId);
      const r = (UNIT_DEFINITIONS[u.type]?.visionRange || 8) + this.getVisionBonus(owner);
      visionSources.push({ team: u.team, x: u.x, y: u.y, r });
      const minX = Math.max(0, Math.floor(u.x - r));
      const maxX = Math.min(w - 1, Math.ceil(u.x + r));
      const minY = Math.max(0, Math.floor(u.y - r));
      const maxY = Math.min(h - 1, Math.ceil(u.y + r));
      const r2 = r * r;
      for (let y = minY; y <= maxY; y++) {
        for (let x = minX; x <= maxX; x++) {
          if ((x - u.x) ** 2 + (y - u.y) ** 2 <= r2) {
            grid[y * w + x] = 1;
          }
        }
      }
    }

    for (const b of this.buildings.values()) {
      if (b.hp <= 0) continue;
      const grid = this.teamExploredGrids.get(b.team);
      if (!grid) continue;
      const owner = this.players.get(b.ownerId);
      const baseR = b.isConstructed ? ((BUILDING_DEFINITIONS[b.type] as any)?.visionRange || 10) : 3;
      const r = baseR + (b.isConstructed ? this.getVisionBonus(owner) : 0);
      const cx = b.x + b.width / 2;
      const cy = b.y + b.height / 2;
      visionSources.push({ team: b.team, x: cx, y: cy, r });
      const minX = Math.max(0, Math.floor(cx - r));
      const maxX = Math.min(w - 1, Math.ceil(cx + r));
      const minY = Math.max(0, Math.floor(cy - r));
      const maxY = Math.min(h - 1, Math.ceil(cy + r));
      const r2 = r * r;
      for (let y = minY; y <= maxY; y++) {
        for (let x = minX; x <= maxX; x++) {
          if ((x - cx) ** 2 + (y - cy) ** 2 <= r2) {
            grid[y * w + x] = 1;
          }
        }
      }
    }

    // Update per-team discovered enemy buildings/units (fog-of-war AI fairness)
    for (const [team, set] of this.teamDiscoveredEntities) {
      // Prune destroyed/dead entities from memory
      for (const id of set) {
        if (!this.units.has(id) && !this.buildings.has(id)) {
          set.delete(id);
        }
      }
      const grid = this.teamExploredGrids.get(team);
      if (!grid) continue;
      // Enemy buildings persist in memory once tile is explored
      for (const b of this.buildings.values()) {
        if (b.team !== team && b.hp > 0) {
          const cx = Math.min(w - 1, Math.max(0, Math.floor(b.x + b.width / 2)));
          const cy = Math.min(h - 1, Math.max(0, Math.floor(b.y + b.height / 2)));
          if (grid[cy * w + cx] === 1) {
            set.add(b.id);
          }
        }
      }
      // Enemy units remembered when spotted inside active vision (or recent exploration)
      const teamSources = visionSources.filter(s => s.team === team);
      for (const u of this.units.values()) {
        if (u.team === team || u.state === 'dead') continue;
        for (let i = 0; i < teamSources.length; i++) {
          const src = teamSources[i];
          if ((u.x - src.x) ** 2 + (u.y - src.y) ** 2 <= src.r * src.r) {
            set.add(u.id);
            break;
          }
        }
      }
    }
  }

  public findNextExplorationTarget(unit: UnitData): Vector2D | null {
    const grid = this.teamExploredGrids.get(unit.team);
    const w = this.mapData.width;
    const h = this.mapData.height;

    // Priority 1: Unexplored Resource Deposits (Metal, Stone, Food, Wood)
    const unexploredResources: { x: number; y: number; dist: number }[] = [];
    for (const node of this.resourceNodes.values()) {
      const idx = node.y * w + node.x;
      if (grid && grid[idx] === 0) {
        const walkable = this.pathfinder.findNearestWalkable(node.x, node.y, 3);
        if (walkable) {
          const d = Math.hypot(walkable.x - unit.x, walkable.y - unit.y);
          unexploredResources.push({ x: walkable.x, y: walkable.y, dist: d });
        }
      }
    }
    if (unexploredResources.length > 0) {
      unexploredResources.sort((a, b) => a.dist - b.dist);
      const chosen = unexploredResources[Math.floor(this.prng.next() * Math.min(3, unexploredResources.length))];
      return { x: chosen.x, y: chosen.y };
    }

    // Priority 2: Unexplored Enemy Base Quadrants & Start Positions
    const unexploredEnemySpawns: { x: number; y: number; dist: number }[] = [];
    for (const sp of this.mapData.startPositions) {
      const idx = sp.y * w + sp.x;
      if (grid && grid[idx] === 0) {
        const walkable = this.pathfinder.findNearestWalkable(sp.x, sp.y, 4);
        if (walkable) {
          const d = Math.hypot(walkable.x - unit.x, walkable.y - unit.y);
          unexploredEnemySpawns.push({ x: walkable.x, y: walkable.y, dist: d });
        }
      }
    }
    if (unexploredEnemySpawns.length > 0) {
      unexploredEnemySpawns.sort((a, b) => a.dist - b.dist);
      return { x: unexploredEnemySpawns[0].x, y: unexploredEnemySpawns[0].y };
    }

    // Priority 3: General unexplored territory sectors (fog of war sweeps)
    const sectorStep = 4;
    const candidates: { x: number; y: number; dist: number }[] = [];

    for (let sy = 2; sy < h - 2; sy += sectorStep) {
      for (let sx = 2; sx < w - 2; sx += sectorStep) {
        const idx = sy * w + sx;
        if (grid && grid[idx] === 0 && this.pathfinder.isWalkable(sx, sy)) {
          const d = Math.hypot(sx - unit.x, sy - unit.y);
          candidates.push({ x: sx, y: sy, dist: d });
        }
      }
    }

    if (candidates.length > 0) {
      candidates.sort((a, b) => a.dist - b.dist);
      const pickIdx = Math.min(candidates.length - 1, Math.floor(this.prng.next() * Math.min(3, candidates.length)));
      const chosen = candidates[pickIdx];
      return { x: chosen.x, y: chosen.y };
    }

    // Priority 4: All explored - scout enemy structures and perimeters
    const enemyBldgs = Array.from(this.buildings.values()).filter(b => b.team !== unit.team && b.hp > 0);
    if (enemyBldgs.length > 0) {
      const randBldg = enemyBldgs[Math.floor(this.prng.next() * enemyBldgs.length)];
      const adj = this.findAdjacentWalkableToBuilding(randBldg.x, randBldg.y, randBldg.width, randBldg.height);
      if (adj) return adj;
    }

    // Fallback: random walkable perimeter point
    for (let attempts = 0; attempts < 15; attempts++) {
      const rx = Math.floor(this.prng.next() * (w - 6) + 3);
      const ry = Math.floor(this.prng.next() * (h - 6) + 3);
      if (this.pathfinder.isWalkable(rx, ry)) {
        return { x: rx, y: ry };
      }
    }

    return null;
  }

  private recalculateTerritory(): void {
    if (!this.territoryDirty) return;
    this.territoryDirty = false;
    const w = this.mapData.width;
    const h = this.mapData.height;

    // Reset tile territory
    for (const tile of this.mapData.tiles) {
      tile.territoryOwnerId = undefined;
      tile.territoryTeam = undefined;
    }

    // Apply influence circles around anchor buildings
    for (const bldg of this.buildings.values()) {
      if (!bldg.isConstructed) continue;
      const def = BUILDING_DEFINITIONS[bldg.type];
      if (def.territoryRadius <= 0) continue;

      const cx = bldg.x + bldg.width / 2;
      const cy = bldg.y + bldg.height / 2;
      const r = def.territoryRadius;

      const minX = Math.max(0, Math.floor(cx - r));
      const maxX = Math.min(w - 1, Math.ceil(cx + r));
      const minY = Math.max(0, Math.floor(cy - r));
      const maxY = Math.min(h - 1, Math.ceil(cy + r));

      for (let y = minY; y <= maxY; y++) {
        for (let x = minX; x <= maxX; x++) {
          const dist = Math.hypot(x - cx, y - cy);
          if (dist <= r) {
            const tile = this.mapData.tiles[y * w + x];
            tile.territoryOwnerId = bldg.ownerId;
            tile.territoryTeam = bldg.team;
          }
        }
      }
    }

    // Record changed territory cells for compact delta broadcast
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = y * w + x;
        const team = this.mapData.tiles[idx].territoryTeam ?? 0;
        if (this.prevTerritoryTeam[idx] !== team) {
          this.prevTerritoryTeam[idx] = team;
          this.pendingTerritoryDelta.push([x, y, team]);
        }
      }
    }
  }

  private findNearestDropOff(ownerId: string, resource: ResourceType, x: number, y: number): BuildingData | null {
    let nearest: BuildingData | null = null;
    let minDist = Infinity;
    const player = this.players.get(ownerId);
    const myTeam = player ? player.team : null;

    for (const bldg of this.buildings.values()) {
      const isFriendly = bldg.ownerId === ownerId || (myTeam !== null && bldg.team === myTeam);
      if (isFriendly && bldg.isConstructed) {
        const def = BUILDING_DEFINITIONS[bldg.type];
        if (def.dropOffResources?.includes(resource as any)) {
          const d = Math.hypot(bldg.x - x, bldg.y - y);
          if (d < minDist) {
            minDist = d;
            nearest = bldg;
          }
        }
      }
    }
    return nearest;
  }

  private findNearestResourceNode(x: number, y: number, type?: ResourceType): ResourceNodeData | null {
    let nearest: ResourceNodeData | null = null;
    let minDist = Infinity;

    for (const node of this.resourceNodes.values()) {
      if (node.amount > 0 && (!type || node.type === type)) {
        const d = Math.hypot(node.x - x, node.y - y);
        if (d < minDist) {
          minDist = d;
          nearest = node;
        }
      }
    }

    // Dynamic on-demand wood node discovery from adjacent forest tiles
    if ((!nearest || minDist > 20) && (type === 'wood' || !type)) {
      const w = this.mapData.width;
      const h = this.mapData.height;
      const startX = Math.floor(x);
      const startY = Math.floor(y);
      for (let r = 1; r <= 20; r++) {
        for (let dx = -r; dx <= r; dx++) {
          for (let dy = -r; dy <= r; dy++) {
            if (Math.abs(dx) === r || Math.abs(dy) === r) {
              const nx = startX + dx;
              const ny = startY + dy;
              if (nx >= 0 && nx < w && ny >= 0 && ny < h) {
                const t = this.mapData.tiles[ny * w + nx];
                if (t && t.terrain === 'forest') {
                  const dynamicId = `res_wood_${nx}_${ny}`;
                  let dynNode = this.resourceNodes.get(dynamicId);
                  if (!dynNode) {
                    dynNode = {
                      id: dynamicId,
                      type: 'wood',
                      x: nx,
                      y: ny,
                      amount: 1500,
                      maxAmount: 1500
                    };
                    this.resourceNodes.set(dynamicId, dynNode);
                  }
                  if (dynNode.amount > 0) {
                    return dynNode;
                  }
                }
              }
            }
          }
        }
      }
    }

    return nearest;
  }

  public assignWorkerToBestJob(worker: UnitData): boolean {
    if (worker.type !== 'worker' || worker.state === 'dead') return false;
    const player = this.players.get(worker.ownerId);
    if (!player) return false;

    // 1. Priority: Construction sites needing builders or damaged buildings needing repair
    let bestBldgToWork: BuildingData | null = null;
    let bestBldgDist = Infinity;
    // Pre-calculate active repair/construction workers per building in a single linear pass
    const activeBuilders = new Map<string, number>();
    for (const u of this.units.values()) {
      if (u.targetEntityId && (u.state === 'building' || u.state === 'repairing')) {
        activeBuilders.set(u.targetEntityId, (activeBuilders.get(u.targetEntityId) || 0) + 1);
      }
    }

    for (const b of this.buildings.values()) {
      const isFriendly = b.ownerId === worker.ownerId || (player.team !== undefined && b.team === player.team);
      if (isFriendly && (!b.isConstructed || b.hp < b.maxHp * 0.9)) {
        const currentWorkers = activeBuilders.get(b.id) || 0;
        const maxAllowed = b.isConstructed ? 2 : 4;
        if (currentWorkers < maxAllowed) {
          const d = Math.hypot(b.x - worker.x, b.y - worker.y);
          if (d < bestBldgDist) {
            bestBldgDist = d;
            bestBldgToWork = b;
          }
        }
      }
    }

    if (bestBldgToWork) {
      worker.state = bestBldgToWork.isConstructed ? 'repairing' : 'building';
      worker.targetEntityId = bestBldgToWork.id;
      const targetTile = this.findAdjacentWalkableToBuilding(bestBldgToWork.x, bestBldgToWork.y, bestBldgToWork.width, bestBldgToWork.height) || { x: bestBldgToWork.x, y: bestBldgToWork.y };
      worker.targetX = targetTile.x;
      worker.targetY = targetTile.y;
      worker.path = this.pathfinder.findPath(worker.x, worker.y, targetTile.x, targetTile.y);
      return true;
    }

    // 2. Intelligent Economic Balancing across Wood, Stone, Metal, and Food
    // Count how many workers are currently harvesting each resource type
    let workersOnFood = 0;
    let workersOnWood = 0;
    let workersOnStone = 0;
    let workersOnMetal = 0;

    for (const u of this.units.values()) {
      if (u.ownerId === worker.ownerId && u.type === 'worker' && u.state !== 'dead' && u.id !== worker.id) {
        if (u.state === 'gathering' || u.state === 'returning_resources') {
          if (u.carriedResourceType) {
            if (u.carriedResourceType === 'food') workersOnFood++;
            else if (u.carriedResourceType === 'wood') workersOnWood++;
            else if (u.carriedResourceType === 'stone') workersOnStone++;
            else if (u.carriedResourceType === 'metal') workersOnMetal++;
          } else if (u.targetEntityId) {
            const b = this.buildings.get(u.targetEntityId);
            if (b && b.type === 'farm') workersOnFood++;
            const n = this.resourceNodes.get(u.targetEntityId);
            if (n) {
              if (n.type === 'food') workersOnFood++;
              else if (n.type === 'wood') workersOnWood++;
              else if (n.type === 'stone') workersOnStone++;
              else if (n.type === 'metal') workersOnMetal++;
            }
          }
        }
      }
    }

    // Weight need based on existing stockpile, active workforce, and next-age resource deficits
    const nextAgeCost = AGE_ADVANCEMENT_REQUIREMENTS[player.age]?.cost;
    const foodDeficit = nextAgeCost ? Math.max(0, nextAgeCost.food - player.resources.food) : 0;
    const woodDeficit = nextAgeCost ? Math.max(0, nextAgeCost.wood - player.resources.wood) : 0;
    const stoneDeficit = nextAgeCost ? Math.max(0, nextAgeCost.stone - player.resources.stone) : 0;
    const metalDeficit = nextAgeCost ? Math.max(0, nextAgeCost.metal - player.resources.metal) : 0;
    const woodScore = player.resources.wood + workersOnWood * 120 - woodDeficit * 2.5;
    const stoneScore = player.resources.stone + workersOnStone * 140 - stoneDeficit * 2.5;
    const metalScore = player.resources.metal + workersOnMetal * 140 - metalDeficit * 2.5;
    const foodScore = player.resources.food + workersOnFood * 110 - foodDeficit * 2.5;

    const resourcePriorities: ResourceType[] = (['wood', 'stone', 'metal', 'food'] as ResourceType[]).sort((a, b) => {
      const scoreA = a === 'food' ? foodScore : a === 'wood' ? woodScore : a === 'stone' ? stoneScore : metalScore;
      const scoreB = b === 'food' ? foodScore : b === 'wood' ? woodScore : b === 'stone' ? stoneScore : metalScore;
      return scoreA - scoreB;
    });

    for (const resType of resourcePriorities) {
      if (resType === 'wood') {
        // Find nearest wood node near lumber camp or near worker
        let bestWoodNode: ResourceNodeData | null = null;
        let bestWoodDist = Infinity;

        // Check around Lumber Camps first
        for (const camp of this.buildings.values()) {
          if (camp.ownerId === worker.ownerId && camp.type === 'lumber_camp' && camp.isConstructed) {
            for (const n of this.resourceNodes.values()) {
              if (n.type === 'wood' && n.amount > 0) {
                const dCamp = Math.hypot(n.x - camp.x, n.y - camp.y);
                if (dCamp <= 20) {
                  const dWorker = Math.hypot(n.x - worker.x, n.y - worker.y);
                  if (dWorker < bestWoodDist) {
                    bestWoodDist = dWorker;
                    bestWoodNode = n;
                  }
                }
              }
            }
          }
        }

        if (!bestWoodNode) {
          bestWoodNode = this.findNearestResourceNode(worker.x, worker.y, 'wood');
        }

        if (bestWoodNode) {
          worker.state = 'gathering';
          worker.targetEntityId = bestWoodNode.id;
          worker.targetX = bestWoodNode.x;
          worker.targetY = bestWoodNode.y;
          const targetSpot = this.pathfinder.findNearestWalkable(bestWoodNode.x, bestWoodNode.y, 4) || { x: bestWoodNode.x, y: bestWoodNode.y };
          worker.path = this.pathfinder.findPath(worker.x, worker.y, targetSpot.x, targetSpot.y);
          return true;
        }
      } else if (resType === 'stone') {
        let bestStoneNode: ResourceNodeData | null = null;
        let bestStoneDist = Infinity;

        for (const camp of this.buildings.values()) {
          if (camp.ownerId === worker.ownerId && camp.type === 'quarry' && camp.isConstructed) {
            for (const n of this.resourceNodes.values()) {
              if (n.type === 'stone' && n.amount > 0) {
                const dCamp = Math.hypot(n.x - camp.x, n.y - camp.y);
                if (dCamp <= 20) {
                  const dWorker = Math.hypot(n.x - worker.x, n.y - worker.y);
                  if (dWorker < bestStoneDist) {
                    bestStoneDist = dWorker;
                    bestStoneNode = n;
                  }
                }
              }
            }
          }
        }

        if (!bestStoneNode) {
          bestStoneNode = this.findNearestResourceNode(worker.x, worker.y, 'stone');
        }

        if (bestStoneNode) {
          worker.state = 'gathering';
          worker.targetEntityId = bestStoneNode.id;
          worker.targetX = bestStoneNode.x;
          worker.targetY = bestStoneNode.y;
          const targetSpot = this.pathfinder.findNearestWalkable(bestStoneNode.x, bestStoneNode.y, 4) || { x: bestStoneNode.x, y: bestStoneNode.y };
          worker.path = this.pathfinder.findPath(worker.x, worker.y, targetSpot.x, targetSpot.y);
          return true;
        }
      } else if (resType === 'metal') {
        let bestMetalNode: ResourceNodeData | null = null;
        let bestMetalDist = Infinity;

        for (const camp of this.buildings.values()) {
          if (camp.ownerId === worker.ownerId && camp.type === 'mining_camp' && camp.isConstructed) {
            for (const n of this.resourceNodes.values()) {
              if (n.type === 'metal' && n.amount > 0) {
                const dCamp = Math.hypot(n.x - camp.x, n.y - camp.y);
                if (dCamp <= 20) {
                  const dWorker = Math.hypot(n.x - worker.x, n.y - worker.y);
                  if (dWorker < bestMetalDist) {
                    bestMetalDist = dWorker;
                    bestMetalNode = n;
                  }
                }
              }
            }
          }
        }

        if (!bestMetalNode) {
          bestMetalNode = this.findNearestResourceNode(worker.x, worker.y, 'metal');
        }

        if (bestMetalNode) {
          worker.state = 'gathering';
          worker.targetEntityId = bestMetalNode.id;
          worker.targetX = bestMetalNode.x;
          worker.targetY = bestMetalNode.y;
          const targetSpot = this.pathfinder.findNearestWalkable(bestMetalNode.x, bestMetalNode.y, 4) || { x: bestMetalNode.x, y: bestMetalNode.y };
          worker.path = this.pathfinder.findPath(worker.x, worker.y, targetSpot.x, targetSpot.y);
          return true;
        }
      } else if (resType === 'food') {
        // Operational Farms
        let bestFarm: BuildingData | null = null;
        let bestFarmDist = Infinity;
        for (const b of this.buildings.values()) {
          if (b.ownerId === worker.ownerId && b.type === 'farm' && b.isConstructed) {
            let farmers = 0;
            for (const u of this.units.values()) {
              if (u.targetEntityId === b.id && u.state === 'gathering') {
                farmers++;
              }
            }
            if (farmers < 2) {
              const d = Math.hypot(b.x - worker.x, b.y - worker.y);
              if (d < bestFarmDist) {
                bestFarmDist = d;
                bestFarm = b;
              }
            }
          }
        }

        if (bestFarm) {
          worker.state = 'gathering';
          worker.targetEntityId = bestFarm.id;
          const targetTile = this.findAdjacentWalkableToBuilding(bestFarm.x, bestFarm.y, bestFarm.width, bestFarm.height) || { x: bestFarm.x, y: bestFarm.y };
          worker.targetX = targetTile.x;
          worker.targetY = targetTile.y;
          worker.path = this.pathfinder.findPath(worker.x, worker.y, targetTile.x, targetTile.y);
          return true;
        }

        // Fruit bushes
        const foodNode = this.findNearestResourceNode(worker.x, worker.y, 'food');
        if (foodNode) {
          worker.state = 'gathering';
          worker.targetEntityId = foodNode.id;
          worker.targetX = foodNode.x;
          worker.targetY = foodNode.y;
          const targetSpot = this.pathfinder.findNearestWalkable(foodNode.x, foodNode.y, 4) || { x: foodNode.x, y: foodNode.y };
          worker.path = this.pathfinder.findPath(worker.x, worker.y, targetSpot.x, targetSpot.y);
          return true;
        }
      }
    }

    // 3. Fallback: nearest resource node anywhere reachable
    const nearestNode = this.findNearestResourceNode(worker.x, worker.y);
    if (nearestNode) {
      worker.state = 'gathering';
      worker.targetEntityId = nearestNode.id;
      worker.targetX = nearestNode.x;
      worker.targetY = nearestNode.y;
      const targetSpot = this.pathfinder.findNearestWalkable(nearestNode.x, nearestNode.y, 4) || { x: nearestNode.x, y: nearestNode.y };
      worker.path = this.pathfinder.findPath(worker.x, worker.y, targetSpot.x, targetSpot.y);
      return true;
    }

    return false;
  }



  private getOrCreateAIState(player: PlayerState, basePos: Vector2D): AICommanderState {
    let state = this.aiStates.get(player.id);
    if (!state) {
      const mapCenterX = this.mapData.width / 2;
      const mapCenterY = this.mapData.height / 2;
      const dx = mapCenterX - basePos.x;
      const dy = mapCenterY - basePos.y;
      const dist = Math.hypot(dx, dy) || 1;
      const rallyDist = Math.min(12, dist * 0.35);
      const rawRallyX = Math.round(basePos.x + (dx / dist) * rallyDist);
      const rawRallyY = Math.round(basePos.y + (dy / dist) * rallyDist);

      const walkableRally = this.pathfinder.findNearestWalkable(rawRallyX, rawRallyY, 8) || { x: rawRallyX, y: rawRallyY };
      const diffTier = getAIDifficultyTier(player.aiDifficulty);
      const initialDelay =
        diffTier === 'toughest' ? 400 :
        diffTier === 'tough' ? 800 :
        diffTier === 'standard' ? 1500 : 2200;

      state = {
        playerId: player.id,
        rallyPoint: walkableRally,
        currentTactic: 'amassing',
        nextWaveTick: this.currentTick + initialDelay,
        waveNumber: 0,
        harassUnitIds: [],
        lastHarassTick: 0,
        lastAllyHelpTick: 0
      };
      this.aiStates.set(player.id, state);
    }
    return state;
  }

  // AI Logic Routine (Supports singleplayer, multiplayer, AI allies, and AI enemies)
  private updateAI(): void {
    for (const player of this.players.values()) {
      if (!player.isAi || player.isDefeated) continue;

      // Authoritative population sync to eliminate ghost cap lockouts
      this.syncPlayerPopulation(player.id);

      const myUnits = Array.from(this.units.values()).filter(u => u.ownerId === player.id && u.state !== 'dead');
      const myBuildings = Array.from(this.buildings.values()).filter(b => b.ownerId === player.id && b.hp > 0);
      const workers = myUnits.filter(u => u.type === 'worker');
      const military = myUnits.filter(u => u.type !== 'worker' && u.type !== 'scout');
      const scouts = myUnits.filter(u => u.type === 'scout');
      const diffTier = getAIDifficultyTier(player.aiDifficulty);

      // Scaled economy target
      const targetWorkerCount =
        diffTier === 'toughest' ? 38 :
        diffTier === 'tough' ? 30 :
        diffTier === 'standard' ? 22 : 14;

      // Minimum baseline economy before saving for age advancement
      const minWorkersForAge =
        player.age === 'Founding Age' ? (diffTier === 'easy' ? 10 : 8) :
        player.age === 'Kingdom Age' ? (diffTier === 'easy' ? 14 : 12) : 16;

      const ageReq = AGE_ADVANCEMENT_REQUIREMENTS[player.age];
      const isAlreadyAdvancing = myBuildings.some(b => b.productionQueue.some(q => q.category === 'age'));

      // Eagerly save resources for age advancement once baseline economy & barracks are ready
      const hasBasicBase = myBuildings.some(b => b.type === 'barracks') && myBuildings.filter(b => b.type === 'farm').length >= 2;
      let isSavingForAge = false;
      if (ageReq && ageReq.nextAge && !isAlreadyAdvancing && workers.length >= minWorkersForAge) {
        if (
          (diffTier !== 'easy' && hasBasicBase) ||
          (player.resources.food >= ageReq.cost.food * 0.55 &&
            player.resources.wood >= ageReq.cost.wood * 0.55 &&
            player.resources.knowledge >= Math.max(0, ageReq.cost.knowledge * 0.55))
        ) {
          isSavingForAge = true;
        }
      }

      // Helper enforcing age-saving reserve so military spam cannot starve age advancement
      const canSpendWithReserve = (cost: { food: number; wood: number; stone: number; metal: number; knowledge: number }, popCost: number = 0, bypassReserve: boolean = false): boolean => {
        if (!this.canAfford(player, cost, popCost)) return false;
        if (!isSavingForAge || bypassReserve || !ageReq || !ageReq.nextAge) return true;
        return (
          player.resources.food - cost.food >= ageReq.cost.food &&
          player.resources.wood - cost.wood >= ageReq.cost.wood &&
          player.resources.stone - cost.stone >= ageReq.cost.stone &&
          player.resources.metal - cost.metal >= ageReq.cost.metal &&
          player.resources.knowledge - cost.knowledge >= ageReq.cost.knowledge
        );
      };

      // Base anchor point: preferably Town Centre, otherwise any owned building or unit
      const tc = myBuildings.find(b => b.type === 'town_centre' && b.isConstructed) || myBuildings.find(b => b.type === 'town_centre');
      const basePos = tc ? { x: tc.x, y: tc.y } : myBuildings[0] ? { x: myBuildings[0].x, y: myBuildings[0].y } : (myUnits[0] ? { x: myUnits[0].x, y: myUnits[0].y } : null);
      if (!basePos) continue;

      const state = this.getOrCreateAIState(player, basePos);

      // Keep military building rally points synchronized to AI's rally point
      for (const b of myBuildings) {
        if (
          b.type === 'barracks' ||
          b.type === 'archery_range' ||
          b.type === 'stable' ||
          b.type === 'workshop' ||
          b.type === 'fort'
        ) {
          b.rallyPoint = { x: state.rallyPoint.x, y: state.rallyPoint.y };
        }
      }

      // Helper to acquire a worker for construction (prefers idle, fallback to gathering)
      const getBuilderWorker = (): UnitData | undefined => {
        return workers.find(w => w.state === 'idle') || workers.find(w => w.state === 'gathering');
      };

      // -------------------------------------------------------------
      // 1. EMERGENCY CIVILIAN SURVIVAL & RECOVERY
      // -------------------------------------------------------------
      const operationalTCs = myBuildings.filter(b => b.type === 'town_centre' && b.isConstructed);

      if (workers.length === 0) {
        if (operationalTCs.length > 0) {
          // Provide emergency baseline relief food if completely starved so Town Centre can train
          if (player.resources.food < 50) {
            player.resources.food = 50;
          }
          for (const opTc of operationalTCs) {
            if (opTc.productionQueue.length < 2 && player.population < player.maxPopulation) {
              this.processCommand(player.id, {
                type: 'TRAIN_UNIT',
                buildingId: opTc.id,
                unitType: 'worker'
              });
              break;
            }
          }
        } else if (myBuildings.length > 0) {
          // Emergency AI recovery: spawn a standard-HP refugee worker if all TCs & workers lost while buildings remain
          const spawnAnchor = myBuildings[0];
          const spot = this.findAdjacentWalkableToBuilding(spawnAnchor.x, spawnAnchor.y, spawnAnchor.width, spawnAnchor.height) || { x: spawnAnchor.x, y: spawnAnchor.y };
          const workerId = `unit_${this.unitIdCounter++}`;
          const workerHp = UNIT_DEFINITIONS.worker.hp;
          const refugeeWorker: UnitData = {
            id: workerId,
            type: 'worker',
            ownerId: player.id,
            team: player.team,
            x: spot.x,
            y: spot.y,
            hp: workerHp,
            maxHp: workerHp,
            state: 'idle',
            attackCooldown: 0,
            gatherCooldown: 0,
            facingAngle: 0,
            carriedResourceAmount: 0
          };
          this.units.set(workerId, refugeeWorker);
          this.syncPlayerPopulation(player.id);
          this.pendingEvents.push({ type: 'UNIT_SPAWNED', unitId: workerId, unitType: 'worker', ownerId: player.id, x: spot.x, y: spot.y });
        }
      }

      // -------------------------------------------------------------
      // 2. REBUILD DESTROYED TOWN CENTRE (TOP PRIORITY IF ZERO TCS)
      // -------------------------------------------------------------
      const totalTCs = myBuildings.filter(b => b.type === 'town_centre').length;
      if (totalTCs === 0 && workers.length > 0) {
        if (player.resources.wood >= 250 && player.resources.stone >= 100) {
          const builder = getBuilderWorker();
          if (builder) {
            const spot = this.findBuildingPlacementSpot('town_centre', basePos.x, basePos.y);
            if (spot) {
              this.processCommand(player.id, {
                type: 'BUILD',
                unitIds: [builder.id],
                buildingType: 'town_centre',
                position: spot
              });
            }
          }
        } else {
          // Send workers to gather wood and stone specifically for the new Town Centre
          for (const w of workers) {
            if (w.state === 'idle') {
              const resNeeded = player.resources.wood < 250 ? 'wood' : 'stone';
              const node = this.findNearestResourceNode(w.x, w.y, resNeeded) || this.findNearestResourceNode(w.x, w.y);
              if (node) {
                this.processCommand(player.id, {
                  type: 'GATHER',
                  unitIds: [w.id],
                  resourceNodeId: node.id
                });
              }
            }
          }
        }
      }

      // -------------------------------------------------------------
      // 2.5. STRATEGIC AGE ADVANCEMENT (Top Imperial Progression Priority)
      // -------------------------------------------------------------
      if (ageReq && ageReq.nextAge && !isAlreadyAdvancing && workers.length >= minWorkersForAge) {
        const tcForAge = operationalTCs.find(
          b => b.productionQueue.length < 15 && !b.productionQueue.some(q => q.category === 'age')
        );
        if (tcForAge) {
          if (
            player.resources.food >= ageReq.cost.food &&
            player.resources.wood >= ageReq.cost.wood &&
            player.resources.stone >= ageReq.cost.stone &&
            player.resources.metal >= ageReq.cost.metal &&
            player.resources.knowledge >= ageReq.cost.knowledge
          ) {
            this.processCommand(player.id, {
              type: 'ADVANCE_AGE',
              buildingId: tcForAge.id
            });
          }
        }
      }

      // -------------------------------------------------------------
      // 3. WORKER REPRODUCTION ACROSS ALL TOWN CENTRES
      // -------------------------------------------------------------
      for (const opTc of operationalTCs) {
        // If saving for age and we already have baseline workers, don't drain food
        if (isSavingForAge && workers.length >= minWorkersForAge) {
          continue;
        }
        if (workers.length < targetWorkerCount && opTc.productionQueue.length < 2 && player.resources.food >= 50 && player.population < player.maxPopulation) {
          this.processCommand(player.id, {
            type: 'TRAIN_UNIT',
            buildingId: opTc.id,
            unitType: 'worker'
          });
        }
      }

      // -------------------------------------------------------------
      // 4. RESUME UNFINISHED CONSTRUCTION & REPAIR DAMAGED BUILDINGS
      // -------------------------------------------------------------
      const damagedOrUnfinished = myBuildings.filter(b => !b.isConstructed || b.hp < b.maxHp * 0.9);
      for (const bldg of damagedOrUnfinished) {
        const assignedRepairs = workers.filter(w => w.targetEntityId === bldg.id && (w.state === 'building' || w.state === 'repairing')).length;
        const maxWorkers = bldg.isConstructed ? 2 : 4;
        if (assignedRepairs < maxWorkers) {
          const builder = getBuilderWorker();
          if (builder) {
            this.processCommand(player.id, {
              type: 'REPAIR',
              buildingId: bldg.id,
              unitIds: [builder.id]
            });
          }
        }
      }

      // -------------------------------------------------------------
      // 5. HOUSING CONSTRUCTION (PREVENT POPULATION CAP BLOCK)
      // -------------------------------------------------------------
      const popHeadroom = player.maxPopulation - player.population;
      const hasPendingHouse = myBuildings.some(b => b.type === 'house' && !b.isConstructed);
      const maxHousingPop =
        diffTier === 'toughest' ? 250 :
        diffTier === 'tough' ? 200 :
        diffTier === 'standard' ? 150 : 100;
      const headroomThreshold =
        diffTier === 'toughest' ? 8 :
        diffTier === 'tough' ? 7 :
        diffTier === 'standard' ? 5 : 4;
      if (player.maxPopulation < maxHousingPop && popHeadroom <= headroomThreshold && !hasPendingHouse && player.resources.wood >= 60) {
        const builder = getBuilderWorker();
        if (builder) {
          const spot = this.findBuildingPlacementSpot('house', basePos.x, basePos.y);
          if (spot) {
            this.processCommand(player.id, {
              type: 'BUILD',
              unitIds: [builder.id],
              buildingType: 'house',
              position: spot
            });
          }
        }
      }

      // -------------------------------------------------------------
      // 6. NATION EXPANSION (SECONDARY TOWN CENTRES / COLONIES)
      // -------------------------------------------------------------
      const maxTCs =
        player.age === 'Founding Age' ? 1 :
        player.age === 'Kingdom Age' ? 2 :
        (diffTier === 'toughest' ? 5 : diffTier === 'tough' ? 4 : diffTier === 'standard' ? 3 : 2);
      if (totalTCs < maxTCs && operationalTCs.length > 0 && workers.length >= 8 && player.resources.wood >= 250 && player.resources.stone >= 100 && !myBuildings.some(b => b.type === 'town_centre' && !b.isConstructed)) {
        const builder = getBuilderWorker();
        if (builder) {
          const spot = this.findExpansionPlacementSpot(basePos.x, basePos.y);
          if (spot) {
            this.processCommand(player.id, {
              type: 'BUILD',
              unitIds: [builder.id],
              buildingType: 'town_centre',
              position: spot
            });
          }
        }
      }

      // -------------------------------------------------------------
      // 7. EXPAND MILITARY & ECONOMIC PRODUCTION INFRASTRUCTURE
      // -------------------------------------------------------------
      const barracksCount = myBuildings.filter(b => b.type === 'barracks').length;
      const archeryCount = myBuildings.filter(b => b.type === 'archery_range').length;
      const stableCount = myBuildings.filter(b => b.type === 'stable').length;
      const workshopCount = myBuildings.filter(b => b.type === 'workshop').length;
      const fortCount = myBuildings.filter(b => b.type === 'fort').length;
      const hasResearch = myBuildings.some(b => b.type === 'research_hall');
      const farmCount = myBuildings.filter(b => b.type === 'farm').length;
      const towerCount = myBuildings.filter(b => b.type === 'watchtower').length;
      const lumberCampCount = myBuildings.filter(b => b.type === 'lumber_camp').length;
      const quarryCount = myBuildings.filter(b => b.type === 'quarry').length;
      const miningCampCount = myBuildings.filter(b => b.type === 'mining_camp').length;
      const marketCount = myBuildings.filter(b => b.type === 'market').length;

      // Scaled maximums based on Age & Difficulty (avoid Founding Age barracks spam blocking age-up)
      const maxBarracks =
        player.age === 'Founding Age' ? (player.resources.wood > 500 && player.resources.stone > 200 ? 2 : 1) :
        player.age === 'Kingdom Age' ? (diffTier === 'toughest' ? 4 : diffTier === 'tough' ? 3 : 2) :
        (diffTier === 'toughest' ? 5 : diffTier === 'tough' ? 4 : 3);
      const maxArchery =
        player.age === 'Founding Age' ? 0 :
        player.age === 'Kingdom Age' ? (diffTier === 'toughest' ? 3 : diffTier === 'tough' ? 2 : 1) :
        (diffTier === 'toughest' ? 4 : diffTier === 'tough' ? 3 : 2);
      const maxStables =
        player.age === 'Founding Age' ? 0 :
        player.age === 'Kingdom Age' ? (diffTier === 'toughest' ? 3 : diffTier === 'tough' ? 2 : 1) :
        (diffTier === 'toughest' ? 4 : diffTier === 'tough' ? 3 : 2);
      const maxWorkshops =
        (player.age === 'Imperial Age' || player.age === 'Industrial Age') ?
        (diffTier === 'toughest' ? 3 : diffTier === 'tough' ? 2 : 1) : 0;
      const maxForts =
        player.age === 'Founding Age' ? 0 :
        player.age === 'Kingdom Age' ? 0 :
        (diffTier === 'toughest' ? 4 : diffTier === 'tough' ? 3 : diffTier === 'standard' ? 2 : 1);
      const maxFarms =
        player.age === 'Founding Age' ? 4 :
        player.age === 'Kingdom Age' ? 6 :
        (diffTier === 'toughest' ? 12 : diffTier === 'tough' ? 10 : 8);
      const maxTowers =
        player.age === 'Founding Age' ? 0 :
        diffTier === 'toughest' ? 8 :
        diffTier === 'tough' ? 6 :
        diffTier === 'standard' ? 4 : 2;
      const maxMarkets = player.age === 'Founding Age' ? 0 : 1;

      const tryBuild = (type: BuildingType, bypassReserve: boolean = false): boolean => {
        const effCost = this.getEffectiveBuildingCost(player, type);
        if (!canSpendWithReserve(effCost, 0, bypassReserve)) return false;
        const builder = getBuilderWorker();
        if (!builder) return false;
        const spot = this.findBuildingPlacementSpot(type, basePos.x, basePos.y);
        if (!spot) return false;
        return this.processCommand(player.id, {
          type: 'BUILD',
          unitIds: [builder.id],
          buildingType: type,
          position: spot
        });
      };

      const needsQuarry = quarryCount < 1 && Array.from(this.resourceNodes.values()).some(
        n => n.type === 'stone' && n.amount > 0 && Math.hypot(n.x - basePos.x, n.y - basePos.y) > 10
      );

      if (barracksCount < maxBarracks && tryBuild('barracks')) {
        // built barracks
      } else if (!hasResearch && tryBuild('research_hall', true)) {
        // built research academy (essential for knowledge & age-up)
      } else if (marketCount < maxMarkets && tryBuild('market')) {
        // built market
      } else if (archeryCount < maxArchery && tryBuild('archery_range')) {
        // built archery range
      } else if (stableCount < maxStables && tryBuild('stable')) {
        // built stable
      } else if (workshopCount < maxWorkshops && tryBuild('workshop')) {
        // built workshop
      } else if (fortCount < maxForts && tryBuild('fort')) {
        // built fort
      } else if (farmCount < maxFarms && tryBuild('farm')) {
        // built farm
      } else if (towerCount < maxTowers && tryBuild('watchtower')) {
        // built watchtower
      } else if (lumberCampCount < 2 && tryBuild('lumber_camp')) {
        // built lumber camp
      } else if (needsQuarry && tryBuild('quarry')) {
        // built stone quarry
      } else if (miningCampCount < 2 && tryBuild('mining_camp')) {
        // built mining camp
      }

      // -------------------------------------------------------------
      // 8. INTELLIGENT WORKER GATHERING (NEVER IDLE, SUSTAINED FOOD)
      // -------------------------------------------------------------
      // Cap idle worker assignments per AI tick so large idle swarms never spike frame time
      const idleWorkers = workers.filter(w => w.state === 'idle');
      const maxIdleAssignPerTick = 6;
      for (let wi = 0; wi < idleWorkers.length && wi < maxIdleAssignPerTick; wi++) {
        const worker = idleWorkers[wi];
        const assigned = this.assignWorkerToBestJob(worker);
        if (!assigned) {
          // Fallback: nearest resource node anywhere
          const node = this.findNearestResourceNode(worker.x, worker.y);
          if (node) {
            this.processCommand(player.id, {
              type: 'GATHER',
              unitIds: [worker.id],
              resourceNodeId: node.id
            });
          }
        }
      }

      // 5. Age Advancement handled above in priority 2.5

      // 6. Technology Research
      const researchBldg = myBuildings.find(b => b.type === 'research_hall' && b.isConstructed && b.productionQueue.length === 0);
      if (researchBldg) {
        const ages = ['Founding Age', 'Kingdom Age', 'Imperial Age', 'Industrial Age'];
        const playerAgeIdx = ages.indexOf(player.age);
        for (const [tid, tdef] of Object.entries(TECHNOLOGIES)) {
          if (player.researchedTechs.includes(tid)) continue;
          const reqAgeIdx = ages.indexOf(tdef.requiredAge);
          if (reqAgeIdx > playerAgeIdx) continue;
          if (tdef.prerequisites && !tdef.prerequisites.every(p => player.researchedTechs.includes(p))) continue;
          if (canSpendWithReserve(tdef.cost, 0, false)) {
            this.processCommand(player.id, {
              type: 'RESEARCH_TECH',
              buildingId: researchBldg.id,
              techId: tid
            });
            break;
          }
        }
      }

      // 7. Parallel Military Recruitment (Continuous Army Reproduction & Emergency Mobilization)
      if (military.length === 0 && state.currentTactic !== 'amassing') {
        state.currentTactic = 'amassing';
        state.assignedTargetId = undefined;
      }

      const barracksList = myBuildings.filter(b => b.type === 'barracks' && b.isConstructed && b.productionQueue.length < 2);
      for (const b of barracksList) {
        const unitTypeToTrain: UnitType = this.prng.next() < 0.5 ? 'basic_infantry' : 'spearman';
        const udef = UNIT_DEFINITIONS[unitTypeToTrain];
        if (canSpendWithReserve(udef.cost, udef.populationCost, military.length < 3)) {
          this.processCommand(player.id, {
            type: 'TRAIN_UNIT',
            buildingId: b.id,
            unitType: unitTypeToTrain
          });
        }
      }

      const marketList = myBuildings.filter(b => b.type === 'market' && b.isConstructed && b.productionQueue.length < 1);
      if (marketList.length > 0 && operationalTCs.length > 0) {
        const cartCount = myUnits.filter(u => u.type === 'trade_cart').length +
          myBuildings.reduce((s, b) => s + b.productionQueue.filter(q => q.itemType === 'trade_cart').length, 0);
        const cartDef = UNIT_DEFINITIONS.trade_cart;
        if (cartCount < 2 && canSpendWithReserve(cartDef.cost, cartDef.populationCost)) {
          this.processCommand(player.id, {
            type: 'TRAIN_UNIT',
            buildingId: marketList[0].id,
            unitType: 'trade_cart'
          });
        }
      }

      const archeryList = myBuildings.filter(b => b.type === 'archery_range' && b.isConstructed && b.productionQueue.length < 2);
      for (const b of archeryList) {
        const udef = UNIT_DEFINITIONS.ranged_infantry;
        if (canSpendWithReserve(udef.cost, udef.populationCost)) {
          this.processCommand(player.id, {
            type: 'TRAIN_UNIT',
            buildingId: b.id,
            unitType: 'ranged_infantry'
          });
        }
      }

      const stableList = myBuildings.filter(b => b.type === 'stable' && b.isConstructed && b.productionQueue.length < 2);
      for (const b of stableList) {
        const udef = UNIT_DEFINITIONS.cavalry;
        if (canSpendWithReserve(udef.cost, udef.populationCost)) {
          this.processCommand(player.id, {
            type: 'TRAIN_UNIT',
            buildingId: b.id,
            unitType: 'cavalry'
          });
        }
      }

      const workshopList = myBuildings.filter(b => b.type === 'workshop' && b.isConstructed && b.productionQueue.length < 2);
      for (const b of workshopList) {
        const udef = UNIT_DEFINITIONS.siege_unit;
        if (canSpendWithReserve(udef.cost, udef.populationCost)) {
          this.processCommand(player.id, {
            type: 'TRAIN_UNIT',
            buildingId: b.id,
            unitType: 'siege_unit'
          });
        }
      }

      const fortList = myBuildings.filter(b => b.type === 'fort' && b.isConstructed && b.productionQueue.length < 2);

      // AERIAL DRAGON RECRUITMENT & AIR DOMINANCE (Imperial & Industrial Age)
      if (player.age === 'Imperial Age' || player.age === 'Industrial Age') {
        const livingDragons = myUnits.filter(u => u.type === 'dragon').length;
        const queuedDragons = myBuildings.reduce(
          (sum, b) => sum + b.productionQueue.filter(q => q.itemType === 'dragon').length, 0
        );
        const totalDragons = livingDragons + queuedDragons;

        const targetDragons =
          diffTier === 'toughest' ? 5 :
          diffTier === 'tough' ? 3 :
          diffTier === 'standard' ? 2 : 1;

        const dragonDef = UNIT_DEFINITIONS.dragon;
        if (totalDragons < targetDragons && canSpendWithReserve(dragonDef.cost, dragonDef.populationCost)) {
          // Check Forts first, then Town Centres
          const dragonProducers = [
            ...fortList,
            ...operationalTCs.filter(b => b.productionQueue.length < 2)
          ];

          for (const prodBldg of dragonProducers) {
            this.processCommand(player.id, {
              type: 'TRAIN_UNIT',
              buildingId: prodBldg.id,
              unitType: 'dragon'
            });
            break;
          }
        }
      }

      // Train Royal Guards at Fort in Imperial/Industrial Age
      const advDef = UNIT_DEFINITIONS.advanced_unit;
      if (player.age === 'Imperial Age' || player.age === 'Industrial Age') {
        for (const b of fortList) {
          if (b.productionQueue.length < 2 && canSpendWithReserve(advDef.cost, advDef.populationCost)) {
            this.processCommand(player.id, {
              type: 'TRAIN_UNIT',
              buildingId: b.id,
              unitType: 'advanced_unit'
            });
          }
        }
      }

      // Ensure AI replaces lost scout if it hasn't discovered an enemy base yet
      const discovered = this.teamDiscoveredEntities.get(player.team) || new Set<string>();
      const hasDiscoveredEnemyBase = Array.from(discovered).some(id => {
        const eb = this.buildings.get(id);
        return eb && eb.team !== player.team && eb.hp > 0;
      });
      if (!hasDiscoveredEnemyBase && scouts.length === 0) {
        const queuedScouts = myBuildings.reduce((s, b) => s + b.productionQueue.filter(q => q.itemType === 'scout').length, 0);
        const scoutDef = UNIT_DEFINITIONS.scout;
        if (queuedScouts === 0 && operationalTCs.length > 0 && canSpendWithReserve(scoutDef.cost, scoutDef.populationCost, true)) {
          this.processCommand(player.id, {
            type: 'TRAIN_UNIT',
            buildingId: operationalTCs[0].id,
            unitType: 'scout'
          });
        }
      }

      // 8. Tactical Scout Exploration (AoE style fog-of-war sweeps & enemy base recon)
      for (const s of scouts) {
        if (s.state === 'idle' || !s.path || s.path.length === 0) {
          const target = this.findNextExplorationTarget(s);
          if (target) {
            this.processCommand(player.id, {
              type: 'MOVE',
              unitIds: [s.id],
              target
            });
          } else {
            const rx = Math.floor(this.prng.next() * (this.mapData.width - 10) + 5);
            const ry = Math.floor(this.prng.next() * (this.mapData.height - 10) + 5);
            const walkable = this.pathfinder.findNearestWalkable(rx, ry, 12);
            if (walkable) {
              this.processCommand(player.id, {
                type: 'MOVE',
                unitIds: [s.id],
                target: walkable
              });
            }
          }
        }
      }

      // 9. Cooperative & Tactical Military Commander System
      const teammates = Array.from(this.players.values()).filter(p => p.team === player.team && !p.isDefeated);
      const enemies = Array.from(this.players.values()).filter(p => p.team !== player.team && !p.isDefeated);

      // Clean up dead/invalid harass units
      state.harassUnitIds = state.harassUnitIds.filter(hid => {
        const u = this.units.get(hid);
        return u && u.ownerId === player.id && u.state !== 'dead';
      });

      // A. Threat Evaluation:
      // Threat to self base: enemy military units or units attacking our buildings/units within 22 tiles
      let selfThreatTarget: UnitData | null = null;
      let minSelfThreatDist = Infinity;
      const nearbyBaseUnits = this.spatialGrid.queryInRadius(basePos.x, basePos.y, 32);
      for (let i = 0; i < nearbyBaseUnits.length; i++) {
        const eu = nearbyBaseUnits[i];
        if (eu.team !== player.team && eu.state !== 'dead') {
          const isThreatType = (eu.type !== 'worker' && eu.type !== 'scout') || eu.state === 'attacking';
          if (!isThreatType) continue;

          for (const b of myBuildings) {
            const d = Math.hypot(eu.x - b.x, eu.y - b.y);
            if (d < 22 && d < minSelfThreatDist) {
              minSelfThreatDist = d;
              selfThreatTarget = eu;
            }
          }
        }
      }

      // Threat to allied teammate's base (Ally Relief!)
      let allyThreatTarget: UnitData | null = null;
      let minAllyThreatDist = Infinity;
      for (const tm of teammates) {
        if (tm.id === player.id) continue;
        const tmBldgs = Array.from(this.buildings.values()).filter(b => b.ownerId === tm.id && b.hp > 0);
        for (const tb of tmBldgs) {
          const nearbyEnemies = this.spatialGrid.queryInRadius(tb.x, tb.y, 22);
          for (let i = 0; i < nearbyEnemies.length; i++) {
            const eu = nearbyEnemies[i];
            if (eu.team !== player.team && eu.state !== 'dead') {
              const isThreatType = (eu.type !== 'worker' && eu.type !== 'scout') || eu.state === 'attacking';
              if (!isThreatType) continue;

              const d = Math.hypot(eu.x - tb.x, eu.y - tb.y);
              if (d < 22 && d < minAllyThreatDist) {
                minAllyThreatDist = d;
                allyThreatTarget = eu;
              }
            }
          }
        }
      }

      // B. State Transitions:
      if (selfThreatTarget) {
        state.currentTactic = 'defend';
        state.assignedTargetId = selfThreatTarget.id;
        state.harassUnitIds = []; // Recall all harassers for total defense
      } else if (allyThreatTarget && military.length > 0) {
        // Ally is in distress! Dispatch relief expedition!
        state.currentTactic = 'defend';
        state.assignedTargetId = allyThreatTarget.id;
        state.lastAllyHelpTick = this.currentTick;
      } else if (state.currentTactic === 'defend') {
        // Threats eliminated! If we have sufficient forces, launch an immediate counter-offensive!
        if (military.length >= (diffTier === 'tough' || diffTier === 'toughest' ? 4 : 5)) {
          state.currentTactic = 'counter';
          state.assignedTargetId = undefined;
        } else {
          state.currentTactic = 'amassing';
          state.assignedTargetId = undefined;
        }
      }

      // C. Cavalry Harass Raids (Standard, Tough, Toughest AI — only targets discovered enemy workers!)
      if (state.currentTactic === 'amassing' && diffTier !== 'easy' && state.harassUnitIds.length === 0) {
        const harassCooldown = diffTier === 'toughest' ? 350 : diffTier === 'tough' ? 600 : 1000;
        if (this.currentTick - state.lastHarassTick >= harassCooldown) {
          const cavUnits = military.filter(u => u.type === 'cavalry' && !state.harassUnitIds.includes(u.id));
          if (cavUnits.length >= 1) {
            const enemyWorkers = Array.from(this.units.values()).filter(
              u => u.team !== player.team && u.type === 'worker' && u.state !== 'dead' && discovered.has(u.id)
            );
            if (enemyWorkers.length > 0) {
              let closestW = enemyWorkers[0];
              let minWDist = Infinity;
              for (const ew of enemyWorkers) {
                const dist = Math.hypot(ew.x - basePos.x, ew.y - basePos.y);
                if (dist < minWDist) {
                  minWDist = dist;
                  closestW = ew;
                }
              }
              const raidUnits = cavUnits.slice(0, diffTier === 'toughest' ? 3 : diffTier === 'tough' ? 2 : 1);
              state.harassUnitIds = raidUnits.map(r => r.id);
              state.lastHarassTick = this.currentTick;
              this.processCommand(player.id, {
                type: 'ATTACK',
                unitIds: state.harassUnitIds,
                targetEntityId: closestW.id
              });
            }
          }
        }
      }

      // Check active harassers: if facing 2+ enemy combat units within 8 tiles, fall back to rally
      if (state.harassUnitIds.length > 0) {
        let shouldDisengage = false;
        for (const hid of state.harassUnitIds) {
          const hu = this.units.get(hid);
          if (hu) {
            const nearbyCombatEnemies = this.spatialGrid.queryInRadius(hu.x, hu.y, 8).filter(
              eu => eu.team !== player.team && eu.type !== 'worker' && eu.state !== 'dead'
            );
            if (nearbyCombatEnemies.length >= 2) {
              shouldDisengage = true;
              break;
            }
          }
        }
        if (shouldDisengage) {
          this.processCommand(player.id, {
            type: 'MOVE',
            unitIds: [...state.harassUnitIds],
            target: { x: state.rallyPoint.x, y: state.rallyPoint.y }
          });
          state.harassUnitIds = [];
        }
      }

      // D. Amassing & Wave Launch Transition
      const mainMilitary = military.filter(m => !state.harassUnitIds.includes(m.id));
      const waveThreshold = diffTier === 'toughest' ? 4 : diffTier === 'tough' ? 5 : diffTier === 'standard' ? 7 : 10;
      const minTimerThreshold = diffTier === 'toughest' ? 3 : diffTier === 'tough' ? 4 : diffTier === 'standard' ? 5 : 6;

      if (state.currentTactic === 'amassing') {
        // Move idle units to rally point if far from staging area
        for (const m of mainMilitary) {
          if (m.state === 'idle') {
            const d = Math.hypot(m.x - state.rallyPoint.x, m.y - state.rallyPoint.y);
            if (d > 5) {
              this.processCommand(player.id, {
                type: 'MOVE',
                unitIds: [m.id],
                target: { x: state.rallyPoint.x, y: state.rallyPoint.y }
              });
            }
          }
        }

        // Trigger assault wave
        const timeTriggered = this.currentTick >= state.nextWaveTick && mainMilitary.length >= minTimerThreshold;
        const sizeTriggered = mainMilitary.length >= waveThreshold;

        if (sizeTriggered || timeTriggered) {
          state.currentTactic = 'assault';
          state.waveNumber++;
          const waveCooldown = diffTier === 'toughest' ? 700 : diffTier === 'tough' ? 1100 : diffTier === 'standard' ? 1600 : 2400;
          state.nextWaveTick = this.currentTick + waveCooldown;
          state.assignedTargetId = undefined;
        }
      }

      // E. Assault & Counter-Offensive Execution (respects discovered-entity fog-of-war)
      if (state.currentTactic === 'assault' || state.currentTactic === 'counter') {
        if (mainMilitary.length < 2) {
          state.currentTactic = 'retreat';
          state.retreatEnteredTick = this.currentTick;
          state.assignedTargetId = undefined;
        } else {
          let target: UnitData | BuildingData | null = null;
          if (state.assignedTargetId) {
            target = this.units.get(state.assignedTargetId) || this.buildings.get(state.assignedTargetId) || null;
            if (target && (('state' in target && target.state === 'dead') || ('hp' in target && target.hp <= 0))) {
              target = null;
              state.assignedTargetId = undefined;
            }
          }

          if (!target) {
            // Priority 1: Allied Teammate Target (Cooperative offensive!)
            for (const tm of teammates) {
              const attackingAllies = Array.from(this.units.values()).filter(u => u.ownerId === tm.id && u.state === 'attacking' && u.targetEntityId);
              for (const au of attackingAllies) {
                if (au.targetEntityId) {
                  const allyTargetU = this.units.get(au.targetEntityId);
                  const allyTargetB = this.buildings.get(au.targetEntityId);
                  if ((allyTargetU && allyTargetU.state !== 'dead') || (allyTargetB && allyTargetB.hp > 0)) {
                    target = allyTargetU || allyTargetB || null;
                    state.assignedTargetId = au.targetEntityId;
                    break;
                  }
                }
              }
              if (target) break;
            }

            // Priority 2: Discovered Enemy Defensive Towers or Forts
            if (!target) {
              let minDefDist = Infinity;
              for (const eb of this.buildings.values()) {
                if (eb.team !== player.team && eb.hp > 0 && discovered.has(eb.id) && (eb.type === 'watchtower' || eb.type === 'fort')) {
                  const d = Math.hypot(eb.x - basePos.x, eb.y - basePos.y);
                  if (d < minDefDist) {
                    minDefDist = d;
                    target = eb;
                    state.assignedTargetId = eb.id;
                  }
                }
              }
            }

            // Priority 3: Discovered Enemy Town Centre
            if (!target) {
              let minTcDist = Infinity;
              for (const eb of this.buildings.values()) {
                if (eb.team !== player.team && eb.hp > 0 && discovered.has(eb.id) && eb.type === 'town_centre') {
                  const d = Math.hypot(eb.x - basePos.x, eb.y - basePos.y);
                  if (d < minTcDist) {
                    minTcDist = d;
                    target = eb;
                    state.assignedTargetId = eb.id;
                  }
                }
              }
            }

            // Priority 4: Discovered Enemy Military Buildings
            if (!target) {
              let minMilDist = Infinity;
              for (const eb of this.buildings.values()) {
                if (eb.team !== player.team && eb.hp > 0 && discovered.has(eb.id) && ['barracks', 'archery_range', 'stable', 'workshop'].includes(eb.type)) {
                  const d = Math.hypot(eb.x - basePos.x, eb.y - basePos.y);
                  if (d < minMilDist) {
                    minMilDist = d;
                    target = eb;
                    state.assignedTargetId = eb.id;
                  }
                }
              }
            }

            // Priority 5: Any other discovered enemy building
            if (!target) {
              let minBldgDist = Infinity;
              for (const eb of this.buildings.values()) {
                if (eb.team !== player.team && eb.hp > 0 && discovered.has(eb.id)) {
                  const d = Math.hypot(eb.x - basePos.x, eb.y - basePos.y);
                  if (d < minBldgDist) {
                    minBldgDist = d;
                    target = eb;
                    state.assignedTargetId = eb.id;
                  }
                }
              }
            }

            // Priority 6: Any discovered enemy unit
            if (!target) {
              let minUnitDist = Infinity;
              for (const eu of this.units.values()) {
                if (eu.team !== player.team && eu.state !== 'dead' && discovered.has(eu.id)) {
                  const d = Math.hypot(eu.x - basePos.x, eu.y - basePos.y);
                  if (d < minUnitDist) {
                    minUnitDist = d;
                    target = eu;
                    state.assignedTargetId = eu.id;
                  }
                }
              }
            }
          }

          if (target) {
            const idleOrRetarget = mainMilitary.filter(m => {
              if (m.state === 'idle') return true;
              if (m.state === 'moving' && (!m.targetEntityId || m.targetEntityId !== target?.id)) return true;
              if (m.state === 'attacking' && m.targetEntityId !== target?.id) {
                const curU = this.units.get(m.targetEntityId!);
                const curB = this.buildings.get(m.targetEntityId!);
                if ((!curU || curU.state === 'dead') && (!curB || curB.hp <= 0)) return true;
              }
              // If unit is supposed to be attacking target, but has exhausted its path while far from target, re-issue
              if (m.state === 'attacking' && m.targetEntityId === target?.id && (!m.path || m.path.length === 0)) {
                const tx = 'x' in target! ? target!.x : 0;
                const ty = 'y' in target! ? target!.y : 0;
                if (Math.hypot(m.x - tx, m.y - ty) > 4) return true;
              }
              return false;
            });

            if (idleOrRetarget.length > 0) {
              this.processCommand(player.id, {
                type: 'ATTACK',
                unitIds: idleOrRetarget.map(m => m.id),
                targetEntityId: target.id
              });
            }
          } else {
            // No discovered enemy target yet: send main army to explore unexplored spawn sectors legitimately
            const grid = this.teamExploredGrids.get(player.team);
            const unexploredSpawn = this.mapData.startPositions.find(sp => grid && grid[sp.y * this.mapData.width + sp.x] === 0);
            if (unexploredSpawn) {
              const idleArmy = mainMilitary.filter(m => m.state === 'idle');
              if (idleArmy.length > 0) {
                this.processCommand(player.id, {
                  type: 'MOVE',
                  unitIds: idleArmy.map(m => m.id),
                  target: { x: unexploredSpawn.x, y: unexploredSpawn.y }
                });
              }
            } else {
              state.currentTactic = 'amassing';
              state.assignedTargetId = undefined;
            }
          }
        }
      }

      // F. Defense Execution
      if (state.currentTactic === 'defend' && state.assignedTargetId) {
        const defTarget = this.units.get(state.assignedTargetId);
        if (defTarget && defTarget.state !== 'dead') {
          const unitsToDefend = mainMilitary.filter(m => m.state !== 'attacking' || m.targetEntityId !== defTarget.id);
          if (unitsToDefend.length > 0) {
            this.processCommand(player.id, {
              type: 'ATTACK',
              unitIds: unitsToDefend.map(m => m.id),
              targetEntityId: defTarget.id
            });
          }
        } else {
          state.assignedTargetId = undefined;
        }
      }

      // G. Retreat Execution
      if (state.currentTactic === 'retreat') {
        const retreatingUnits = mainMilitary.filter(m => m.state !== 'moving' || Math.hypot(m.x - state.rallyPoint.x, m.y - state.rallyPoint.y) > 6);
        if (retreatingUnits.length > 0) {
          this.processCommand(player.id, {
            type: 'MOVE',
            unitIds: retreatingUnits.map(m => m.id),
            target: { x: state.rallyPoint.x, y: state.rallyPoint.y }
          });
        }
        const nearRally = mainMilitary.filter(m => Math.hypot(m.x - state.rallyPoint.x, m.y - state.rallyPoint.y) <= 6);
        const retreatTimedOut = state.retreatEnteredTick !== undefined && this.currentTick - state.retreatEnteredTick >= 200;
        if (mainMilitary.length === 0 || nearRally.length >= mainMilitary.length || retreatTimedOut) {
          state.currentTactic = 'amassing';
          state.retreatEnteredTick = undefined;
        }
      }
    }
  }

  public findExpansionPlacementSpot(nearX: number, nearY: number): Vector2D | null {
    const def = BUILDING_DEFINITIONS['town_centre'];
    for (let r = 18; r <= 38; r += 3) {
      for (let angle = 0; angle < Math.PI * 2; angle += Math.PI / 10) {
        const px = Math.floor(nearX + Math.cos(angle) * r);
        const py = Math.floor(nearY + Math.sin(angle) * r);

        // Require 2-tile gap clearance for spacious municipal settlement
        if (!this.isValidBuildingPlacement('town_centre', px, py, 2)) {
          continue;
        }

        // Open terrain rule: AI expansion Town Centres must be in wide open plains, away from mountains
        let isOpenPlains = true;
        for (let dx = -3; dx < def.width + 3; dx++) {
          for (let dy = -3; dy < def.height + 3; dy++) {
            const tx = px + dx;
            const ty = py + dy;
            if (tx < 0 || tx >= this.mapData.width || ty < 0 || ty >= this.mapData.height) {
              isOpenPlains = false;
              break;
            }
            const tile = this.mapData.tiles[ty * this.mapData.width + tx];
            if (!tile || tile.terrain === 'mountain' || tile.terrain === 'water' || tile.elevation > 1) {
              isOpenPlains = false;
              break;
            }
          }
          if (!isOpenPlains) break;
        }

        if (isOpenPlains) return { x: px, y: py };
      }
    }
    return this.findBuildingPlacementSpot('town_centre', nearX, nearY);
  }

  private findBuildingPlacementSpot(type: BuildingType, nearX: number, nearY: number): Vector2D | null {
    const def = BUILDING_DEFINITIONS[type];
    if (!def) return null;

    // Search outward in rings
    for (let r = 5; r <= 42; r += 2) {
      for (let angle = 0; angle < Math.PI * 2; angle += Math.PI / 10) {
        const px = Math.floor(nearX + Math.cos(angle) * r);
        const py = Math.floor(nearY + Math.sin(angle) * r);

        // 1. Check building placement clearance gap
        if (!this.isValidBuildingPlacement(type, px, py, 1)) {
          continue;
        }

        // 2. Open terrain rule: AI buildings must spawn in the open, NOT inside or touching mountain areas or steep slopes
        let isOpenTerrain = true;
        for (let dx = -2; dx < def.width + 2; dx++) {
          for (let dy = -2; dy < def.height + 2; dy++) {
            const tx = px + dx;
            const ty = py + dy;
            if (tx < 0 || tx >= this.mapData.width || ty < 0 || ty >= this.mapData.height) {
              isOpenTerrain = false;
              break;
            }
            const tile = this.mapData.tiles[ty * this.mapData.width + tx];
            if (!tile || tile.terrain === 'mountain' || tile.terrain === 'water' || tile.elevation > 1) {
              isOpenTerrain = false;
              break;
            }
          }
          if (!isOpenTerrain) break;
        }

        if (isOpenTerrain) {
          return { x: px, y: py };
        }
      }
    }

    // Fallback: If 2-tile open perimeter couldn't be satisfied on dense maps, use standard valid placement
    for (let r = 5; r <= 44; r += 2) {
      for (let angle = 0; angle < Math.PI * 2; angle += Math.PI / 8) {
        const px = Math.floor(nearX + Math.cos(angle) * r);
        const py = Math.floor(nearY + Math.sin(angle) * r);
        if (this.isValidBuildingPlacement(type, px, py, 1)) {
          return { x: px, y: py };
        }
      }
    }

    return null;
  }

  public findAdjacentWalkableToBuilding(
    bx: number,
    by: number,
    width: number,
    height: number,
    fromX?: number,
    fromY?: number,
    slotIndex: number = 0
  ): Vector2D | null {
    const candidates: { spot: Vector2D; dist: number }[] = [];

    for (let r = 1; r <= 8; r++) {
      for (let x = bx - r; x <= bx + width + r - 1; x++) {
        for (let y = by - r; y <= by + height + r - 1; y++) {
          if (x < bx || x >= bx + width || y < by || y >= by + height) {
            if (this.pathfinder.isWalkable(x, y)) {
              const spot = { x: x + 0.5, y: y + 0.5 };
              const d = (fromX !== undefined && fromY !== undefined)
                ? Math.hypot(spot.x - fromX, spot.y - fromY)
                : 0;
              candidates.push({ spot, dist: d });
            }
          }
        }
      }
      if (candidates.length > 0) break;
    }

    if (candidates.length === 0) return null;

    if (fromX !== undefined && fromY !== undefined) {
      candidates.sort((a, b) => a.dist - b.dist);
      const chosen = candidates[slotIndex % candidates.length];
      return chosen.spot;
    }

    return candidates[0].spot;
  }

  public checkVictoryConditions(force: boolean = false): void {
    if (this.isGameOver) return;
    if (!force && this.currentTick < 20) return;

    const activeTeams = new Set<number>();
    for (const player of this.players.values()) {
      if (player.isDefeated) continue;

      const myBuildings = Array.from(this.buildings.values()).filter(b => b.ownerId === player.id);
      const myUnits = Array.from(this.units.values()).filter(u => u.ownerId === player.id && u.state !== 'dead');

      const hasTC = myBuildings.some(b => b.type === 'town_centre' && b.isConstructed);
      const hasWorkers = myUnits.some(u => u.type === 'worker');
      const hasRebuildingTC = myBuildings.some(b => b.type === 'town_centre' && !b.isConstructed && b.hp > 0) && hasWorkers;
      const hasMilitaryBldg = myBuildings.some(b =>
        b.isConstructed && ['barracks', 'archery_range', 'stable', 'workshop', 'fort'].includes(b.type)
      );
      const combatUnits = myUnits.filter(u => u.type !== 'worker' && u.type !== 'scout' && u.type !== 'trade_cart');

      // Elimination condition: keeps players alive while actively rebuilding a TC foundation with workers!
      const isEliminated =
        (myBuildings.length === 0 && (myUnits.length === 0 || !hasWorkers || combatUnits.length <= 1)) ||
        (!hasTC && !hasRebuildingTC && !hasMilitaryBldg && combatUnits.length <= 1) ||
        (!hasTC && !hasRebuildingTC && !hasWorkers && combatUnits.length <= 1) ||
        (!hasTC && !hasRebuildingTC && myBuildings.length === 0) ||
        (!hasTC && !hasRebuildingTC && myUnits.length === 0);

      if (isEliminated) {
        player.isDefeated = true;

        // Clean up remaining abandoned buildings
        for (const b of myBuildings) {
          for (let dx = 0; dx < b.width; dx++) {
            for (let dy = 0; dy < b.height; dy++) {
              this.pathfinder.setWalkable(b.x + dx, b.y + dy, true);
            }
          }
          this.buildings.delete(b.id);
          this.pendingEvents.push({ type: 'BUILDING_DESTROYED', buildingId: b.id });
        }

        // Clean up remaining stray units (such as distant scouts or isolated workers in fog of war)
        for (const u of myUnits) {
          this.pendingEvents.push({ type: 'UNIT_DIED', unitId: u.id });
          this.removeDeadUnit(u.id);
        }

        // Emit PLAYER_DEFEATED event
        this.pendingEvents.push({
          type: 'PLAYER_DEFEATED',
          playerId: player.id,
          playerName: player.name,
          team: player.team
        });
      } else {
        activeTeams.add(player.team);
      }
    }

    // 1. Conquest / Elimination check
    if (activeTeams.size <= 1) {
      this.isGameOver = true;
      this.winnerTeam = activeTeams.size === 1 ? Array.from(activeTeams)[0] : 1;
      this.victoryReason = 'Conquest: All adversary bases and forces eliminated!';
      this.updatePlayerScores();
      for (const p of this.players.values()) {
        p.isVictorious = p.team === this.winnerTeam;
      }
      this.pendingEvents.push({
        type: 'GAME_OVER',
        winnerTeam: this.winnerTeam,
        reason: this.victoryReason
      });
      return;
    }

    // 2. Technology Victory: Industrial Age + all technologies researched
    if (this.settings.victoryCondition === 'technology') {
      const allTechIds = Object.keys(TECHNOLOGIES);
      for (const player of this.players.values()) {
        if (!player.isDefeated && player.age === 'Industrial Age' && allTechIds.every(tid => player.researchedTechs.includes(tid))) {
          this.isGameOver = true;
          this.winnerTeam = player.team;
          this.victoryReason = `Technology Victory: ${player.name} mastered the Industrial Age and all technologies!`;
          this.updatePlayerScores();
          for (const p of this.players.values()) {
            p.isVictorious = p.team === this.winnerTeam;
          }
          this.pendingEvents.push({
            type: 'GAME_OVER',
            winnerTeam: this.winnerTeam,
            reason: this.victoryReason
          });
          return;
        }
      }
    }

    // 3. Territorial Victory: >= 70% of claimable land tiles controlled by one team
    if (this.settings.victoryCondition === 'territorial' && this.totalLandTiles > 0) {
      const teamCounts = new Map<number, number>();
      for (let i = 0; i < this.mapData.tiles.length; i++) {
        const t = this.mapData.tiles[i];
        if (t.terrain !== 'water' && t.terrain !== 'mountain' && t.territoryTeam) {
          teamCounts.set(t.territoryTeam, (teamCounts.get(t.territoryTeam) || 0) + 1);
        }
      }
      for (const [team, count] of teamCounts) {
        if (count / this.totalLandTiles >= 0.70) {
          this.isGameOver = true;
          this.winnerTeam = team;
          this.victoryReason = `Territorial Victory: Team ${team} controls ${Math.round((count / this.totalLandTiles) * 100)}% of the realm!`;
          this.updatePlayerScores();
          for (const p of this.players.values()) {
            p.isVictorious = p.team === this.winnerTeam;
          }
          this.pendingEvents.push({
            type: 'GAME_OVER',
            winnerTeam: this.winnerTeam,
            reason: this.victoryReason
          });
          return;
        }
      }
    }
  }

  public drainTickSnapshotData(): {
    events: GameEvent[];
    clearedWoodTiles: [number, number][];
    territoryDelta: [number, number, number][];
  } {
    const events = this.pendingEvents;
    this.pendingEvents = [];
    const clearedWoodTiles = this.clearedWoodTiles;
    this.clearedWoodTiles = [];
    const territoryDelta = this.pendingTerritoryDelta;
    this.pendingTerritoryDelta = [];
    return { events, clearedWoodTiles, territoryDelta };
  }

  private stripUnitForSnapshot(u: UnitData): UnitData {
    const copy: UnitData = { ...u };
    delete copy.path;
    return copy;
  }

  // Generates authoritative state snapshot for single-player / replay / tests (dead units removed, path stripped)
  public getSnapshot(): ServerSnapshot {
    const { events, clearedWoodTiles, territoryDelta } = this.drainTickSnapshotData();

    const units: UnitData[] = [];
    for (const u of this.units.values()) {
      if (u.state !== 'dead') units.push(this.stripUnitForSnapshot(u));
    }

    return {
      tick: this.currentTick,
      units,
      buildings: Array.from(this.buildings.values()).map(b => ({
        ...b,
        productionQueue: b.productionQueue.map(q => ({ ...q }))
      })),
      resourceNodes: Array.from(this.resourceNodes.values()).map(r => ({ ...r })),
      players: Array.from(this.players.values()).map(p => ({
        ...p,
        resources: { ...p.resources },
        researchedTechs: [...p.researchedTechs],
        stats: { ...p.stats, resourcesGathered: { ...p.stats.resourcesGathered } }
      })),
      clearedWoodTiles: clearedWoodTiles.length > 0 ? clearedWoodTiles : undefined,
      territoryDelta: territoryDelta.length > 0 ? territoryDelta : undefined,
      events
    };
  }

  // Generates fog-of-war filtered, economy-redacted snapshot for a specific multiplayer team
  public getTeamSnapshot(
    team: number,
    drained: { events: GameEvent[]; clearedWoodTiles: [number, number][]; territoryDelta: [number, number, number][] },
    fullTerritory: boolean = false
  ): ServerSnapshot {
    const w = this.mapData.width;
    const h = this.mapData.height;
    const exploredGrid = this.teamExploredGrids.get(team);

    // Collect active vision circles for this team
    const visionCircles: { x: number; y: number; r2: number }[] = [];
    for (const u of this.units.values()) {
      if (u.team === team && u.state !== 'dead') {
        const owner = this.players.get(u.ownerId);
        const r = (UNIT_DEFINITIONS[u.type]?.visionRange || 8) + this.getVisionBonus(owner);
        visionCircles.push({ x: u.x, y: u.y, r2: r * r });
      }
    }
    for (const b of this.buildings.values()) {
      if (b.team === team && b.hp > 0) {
        const owner = this.players.get(b.ownerId);
        const baseR = b.isConstructed ? ((BUILDING_DEFINITIONS[b.type] as any)?.visionRange || 10) : 3;
        const r = baseR + (b.isConstructed ? this.getVisionBonus(owner) : 0);
        visionCircles.push({ x: b.x + b.width / 2, y: b.y + b.height / 2, r2: r * r });
      }
    }

    const isVisiblePoint = (x: number, y: number): boolean => {
      for (let i = 0; i < visionCircles.length; i++) {
        const c = visionCircles[i];
        const dx = x - c.x;
        const dy = y - c.y;
        if (dx * dx + dy * dy <= c.r2) return true;
      }
      return false;
    };

    const visibleUnitIds = new Set<string>();
    const units: UnitData[] = [];
    for (const u of this.units.values()) {
      if (u.state === 'dead') continue;
      if (u.team === team || isVisiblePoint(u.x, u.y)) {
        visibleUnitIds.add(u.id);
        units.push(this.stripUnitForSnapshot(u));
      }
    }

    const visibleBldgIds = new Set<string>();
    const buildings: BuildingData[] = [];
    for (const b of this.buildings.values()) {
      if (b.hp <= 0) continue;
      const cx = Math.min(w - 1, Math.max(0, Math.floor(b.x + b.width / 2)));
      const cy = Math.min(h - 1, Math.max(0, Math.floor(b.y + b.height / 2)));
      const isExplored = exploredGrid ? exploredGrid[cy * w + cx] === 1 : true;
      if (b.team === team || isExplored) {
        visibleBldgIds.add(b.id);
        buildings.push({
          ...b,
          productionQueue: b.team === team ? b.productionQueue.map(q => ({ ...q })) : []
        });
      }
    }

    const players: PlayerState[] = Array.from(this.players.values()).map(p => {
      if (p.team === team || this.isGameOver) {
        return {
          ...p,
          resources: { ...p.resources },
          researchedTechs: [...p.researchedTechs],
          stats: { ...p.stats, resourcesGathered: { ...p.stats.resourcesGathered } }
        };
      }
      // Redact opponent private economy, tech tree, and resource counters
      return {
        ...p,
        resources: { food: 0, wood: 0, stone: 0, metal: 0, knowledge: 0 },
        researchedTechs: [],
        isRedacted: true,
        stats: {
          score: p.stats.score,
          enemiesDefeated: p.stats.enemiesDefeated,
          buildingsConstructed: 0,
          technologiesResearched: 0,
          resourcesGathered: { food: 0, wood: 0, stone: 0, metal: 0, knowledge: 0 }
        }
      };
    });

    const filteredEvents = drained.events.filter(ev => {
      if (ev.type === 'ATTACK_HIT') {
        return visibleUnitIds.has(ev.attackerId) || visibleUnitIds.has(ev.targetId) ||
          visibleBldgIds.has(ev.attackerId) || visibleBldgIds.has(ev.targetId);
      }
      if (ev.type === 'TRADE_COMPLETED') {
        const owner = this.players.get(ev.ownerId);
        return owner?.team === team;
      }
      return true;
    });

    return {
      tick: this.currentTick,
      units,
      buildings,
      resourceNodes: Array.from(this.resourceNodes.values()).map(r => ({ ...r })),
      players,
      territoryGrid: fullTerritory ? Array.from(this.prevTerritoryTeam) : undefined,
      territoryDelta: !fullTerritory && drained.territoryDelta.length > 0 ? drained.territoryDelta : undefined,
      clearedWoodTiles: drained.clearedWoodTiles.length > 0 ? drained.clearedWoodTiles : undefined,
      isFogFiltered: true,
      events: filteredEvents
    };
  }

  /**
   * Applies Single-Player cheat commands (Rise of Nations style)
   */
  public applyCheat(playerId: string, rawCheat: string): { success: boolean; message: string; effect?: string } {
    const player = this.players.get(playerId);
    if (!player) {
      return { success: false, message: 'Commander not found.' };
    }

    const trimmed = rawCheat.trim();
    if (!trimmed) {
      return { success: false, message: 'Empty command.' };
    }

    const lower = trimmed.toLowerCase();
    const parts = lower.split(/\s+/);

    if (parts[0] === 'help' || (parts[0] === 'cheat' && parts[1] === 'help')) {
      return {
        success: true,
        message: 'Cheats: cheat resource all [amt], cheat age [advance|1-4], cheat reveal, cheat victory, cheat defeat, cheat pop [amt], cheat tech all, cheat heal'
      };
    }

    if (parts[0] !== 'cheat') {
      return { success: false, message: `Unknown command "${trimmed}". Type "cheat help" for commands.` };
    }

    const sub = parts[1];

    // cheat resource ... or cheat resources ...
    if (sub === 'resource' || sub === 'resources') {
      const target = parts[2];
      const defaultAmount = 10000;
      const parseNonNegativeInt = (raw: string | undefined): number | null => {
        if (raw === undefined) return defaultAmount;
        if (!/^-?\d+$/.test(raw)) return null;
        const val = parseInt(raw, 10);
        if (!Number.isFinite(val) || val < 0) return null;
        return val;
      };

      if (!target || target === 'all') {
        const amount = target === 'all' ? parseNonNegativeInt(parts[3]) : defaultAmount;
        if (amount === null) {
          return { success: false, message: 'Resource amount must be a non-negative integer.' };
        }
        player.resources.food += amount;
        player.resources.wood += amount;
        player.resources.stone += amount;
        player.resources.metal += amount;
        player.resources.knowledge += amount;
        return { success: true, message: `Granted +${amount.toLocaleString()} to all resources!` };
      }

      const validTypes: ResourceType[] = ['food', 'wood', 'stone', 'metal', 'knowledge'];
      if (validTypes.includes(target as ResourceType)) {
        const amount = parseNonNegativeInt(parts[3]);
        if (amount === null) {
          return { success: false, message: 'Resource amount must be a non-negative integer.' };
        }
        player.resources[target as ResourceType] += amount;
        return { success: true, message: `Granted +${amount.toLocaleString()} ${target}!` };
      }

      const parsedNum = parseNonNegativeInt(target);
      if (parsedNum !== null) {
        player.resources.food += parsedNum;
        player.resources.wood += parsedNum;
        player.resources.stone += parsedNum;
        player.resources.metal += parsedNum;
        player.resources.knowledge += parsedNum;
        return { success: true, message: `Granted +${parsedNum.toLocaleString()} to all resources!` };
      }

      return { success: false, message: `Invalid resource option "${target}". Valid: food, wood, stone, metal, knowledge, all (non-negative integer amount).` };
    }

    // cheat age [advance|1-4|founding|kingdom|imperial|industrial]
    if (sub === 'age') {
      const ageArg = parts[2];
      const ageSequence: AgeName[] = ['Founding Age', 'Kingdom Age', 'Imperial Age', 'Industrial Age'];
      const currentIndex = ageSequence.indexOf(player.age);

      let targetAge: AgeName | null = null;
      if (!ageArg || ageArg === 'advance' || ageArg === 'up' || ageArg === 'next') {
        if (currentIndex < ageSequence.length - 1) {
          targetAge = ageSequence[currentIndex + 1];
        } else {
          return { success: false, message: `Civilization is already in the pinnacle age (${player.age})!` };
        }
      } else if (ageArg === '1' || ageArg === 'founding') {
        targetAge = 'Founding Age';
      } else if (ageArg === '2' || ageArg === 'kingdom') {
        targetAge = 'Kingdom Age';
      } else if (ageArg === '3' || ageArg === 'imperial') {
        targetAge = 'Imperial Age';
      } else if (ageArg === '4' || ageArg === 'industrial') {
        targetAge = 'Industrial Age';
      } else {
        return { success: false, message: `Invalid age option "${ageArg}". Use: advance, 1-4, founding, kingdom, imperial, industrial.` };
      }

      player.age = targetAge;
      this.pendingEvents.push({ type: 'AGE_ADVANCED', playerId: player.id, newAge: targetAge });

      if (targetAge === 'Industrial Age') {
        for (const b of this.buildings.values()) {
          if (b.ownerId === player.id && b.isConstructed) {
            const queuedUnits = b.productionQueue.filter(q => q.category === 'unit');
            b.productionQueue = b.productionQueue.filter(q => q.category !== 'unit');
            for (const q of queuedUnits) {
              this.spawnTrainedUnit(b, q.itemType as UnitType);
            }
          }
        }
      }
      return { success: true, message: `Civilization advanced to ${targetAge}! (Troops now recruit instantly)`, effect: 'age_advanced' };
    }

    // cheat reveal / cheat map
    if (sub === 'reveal' || sub === 'map' || sub === 'vision' || sub === 'fog') {
      return { success: true, message: 'All territory shrouded in darkness is now fully revealed!', effect: 'reveal_map' };
    }

    // cheat victory / cheat win
    if (sub === 'victory' || sub === 'win') {
      this.isGameOver = true;
      this.winnerTeam = player.team;
      this.victoryReason = 'Victory achieved through commander decree!';
      for (const p of this.players.values()) {
        p.isVictorious = p.team === this.winnerTeam;
      }
      this.pendingEvents.push({
        type: 'GAME_OVER',
        winnerTeam: this.winnerTeam,
        reason: this.victoryReason
      });
      return { success: true, message: 'Victory declared for your nation!', effect: 'victory' };
    }

    // cheat defeat / cheat lose
    if (sub === 'defeat' || sub === 'lose' || sub === 'surrender') {
      player.isDefeated = true;
      for (const b of Array.from(this.buildings.values())) {
        if (b.ownerId === player.id) this.destroyBuilding(b.id);
      }
      for (const u of Array.from(this.units.values())) {
        if (u.ownerId === player.id) {
          this.pendingEvents.push({ type: 'UNIT_DIED', unitId: u.id });
          this.removeDeadUnit(u.id);
        }
      }
      this.pendingEvents.push({ type: 'PLAYER_DEFEATED', playerId: player.id, playerName: player.name, team: player.team });
      this.checkVictoryConditions(true);
      return { success: true, message: 'Civilization surrendered.', effect: 'defeat' };
    }

    // cheat pop / cheat population
    if (sub === 'pop' || sub === 'population') {
      const amt = parts[2] ? parseInt(parts[2], 10) : 200;
      player.maxPopulation = Math.max(player.maxPopulation, isNaN(amt) ? 200 : amt);
      return { success: true, message: `Population capacity expanded to ${player.maxPopulation}!` };
    }

    // cheat tech [all] (strictly idempotent!)
    if (sub === 'tech') {
      const techArg = parts[2];
      if (!techArg || techArg === 'all') {
        const newlyAdded: string[] = [];
        for (const tid of Object.keys(TECHNOLOGIES)) {
          if (!player.researchedTechs.includes(tid)) {
            player.researchedTechs.push(tid);
            player.stats.technologiesResearched++;
            newlyAdded.push(tid);
            this.pendingEvents.push({ type: 'TECH_RESEARCHED', playerId: player.id, techId: tid });
          }
        }
        if (newlyAdded.includes('urban_planning')) {
          player.maxPopulation += TECHNOLOGIES.urban_planning.effects.maxPopBonus ?? 15;
        }
        if (newlyAdded.includes('barding_stirrups')) {
          const bonus = 1 + (TECHNOLOGIES.barding_stirrups.effects.cavalryHpBonus ?? 0.25);
          for (const u of this.units.values()) {
            if (u.ownerId === player.id && u.type === 'cavalry') {
              u.maxHp = Math.round(u.maxHp * bonus);
              u.hp = Math.round(u.hp * bonus);
            }
          }
        }
        if (newlyAdded.includes('masonry')) {
          const bonus = 1 + (TECHNOLOGIES.masonry.effects.buildingHpBonus ?? 0.25);
          for (const b of this.buildings.values()) {
            if (b.ownerId === player.id) {
              b.maxHp = Math.round(b.maxHp * bonus);
              b.hp = Math.round(b.hp * bonus);
            }
          }
        }
        return { success: true, message: newlyAdded.length > 0 ? `Unlocked ${newlyAdded.length} technologies!` : 'All civilization technologies are already unlocked!' };
      }
    }

    // cheat heal / cheat heal all
    if (sub === 'heal') {
      let count = 0;
      for (const u of this.units.values()) {
        if (u.ownerId === player.id && u.state !== 'dead') {
          u.hp = u.maxHp;
          count++;
        }
      }
      for (const b of this.buildings.values()) {
        if (b.ownerId === player.id) {
          b.hp = b.maxHp;
          b.isConstructed = true;
          b.constructionProgress = 100;
          count++;
        }
      }
      return { success: true, message: `Fully healed and restored ${count} military units & structures!` };
    }

    return { success: false, message: `Unrecognized cheat: "${trimmed}". Type "cheat help" for available codes.` };
  }
}
