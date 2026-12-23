import * as THREE from 'three';
import {
  MapTile,
  ResourceNodeData,
  UnitData,
  BuildingData,
  PlayerState,
  Vector2D,
  BuildingType,
  UnitType,
  BUILDING_DEFINITIONS,
  UNIT_DEFINITIONS,
  MapType
} from '@agefront/shared';
import { CameraController } from '../camera/cameraController.js';
import { TerrainMesh } from './terrainMesh.js';
import { getCloudShadowTexture } from './proceduralTextures.js';
import { FogOfWar } from './fogOfWar.js';
import { createBuildingModel } from './buildingModels.js';
import { createUnitModel } from './unitModels.js';

export interface InteractiveHit {
  type: 'unit' | 'building' | 'resource';
  id: string;
  point: THREE.Vector3;
}

interface VisualProjectile {
  mesh: THREE.Object3D;
  startPos: THREE.Vector3;
  targetPos: THREE.Vector3;
  arcHeight: number;
  progress: number;
  speed: number;
  type: 'dragon_fire' | 'arrow' | 'boulder' | 'cannon' | 'melee';
  onHit?: () => void;
  lastTrailPos?: THREE.Vector3;
}

interface VisualEffect {
  mesh: THREE.Object3D;
  createdAt: number;
  duration: number;
  update?: (progress: number) => void;
}

interface EntityLookupEntry {
  x: number;
  z: number;
  minX?: number;
  maxX?: number;
  minZ?: number;
  maxZ?: number;
}

interface PartRestPose {
  px: number;
  py: number;
  pz: number;
  rx: number;
  ry: number;
  rz: number;
}

interface UnitAnimState {
  lastSimX: number;
  lastSimZ: number;
  lastSimChangeAt: number;
  simIntervalMs: number;
  simVelX: number;
  simVelZ: number;
  simSpeed: number;
  smoothedSpeed: number;
  frameDistMoved: number;
  frameSpeed: number;
  lastMeshX: number;
  lastMeshZ: number;
  hasFacingInit: boolean;
  wasVisible: boolean;

  phaseOffset: number;
  rateScale: number;
  walkCycle: number;
  wheelAngle: number;
  walkBlend: number;
  attackBlend: number;
  workBlend: number;
  attackPhase: number;
  workPhase: number;
  lastAttackHitAt: number;
  hitPulse: number;
  isMovingLatched: boolean;
  wasAttacking: boolean;
  restPoses: Map<string, PartRestPose>;
}

function clamp01(t: number): number {
  return t < 0 ? 0 : t > 1 ? 1 : t;
}

function smoothstep(t: number): number {
  const c = clamp01(t);
  return c * c * (3 - 2 * c);
}

function easeOutCubic(t: number): number {
  const c = clamp01(t);
  const inv = 1 - c;
  return 1 - inv * inv * inv;
}

function damp(current: number, target: number, lambda: number, dt: number): number {
  if (dt <= 0) return current;
  return current + (target - current) * (1 - Math.exp(-lambda * dt));
}

function dampAngle(current: number, target: number, lambda: number, dt: number): number {
  if (dt <= 0) return current;
  const delta = Math.atan2(Math.sin(target - current), Math.cos(target - current));
  return current + delta * (1 - Math.exp(-lambda * dt));
}

function hashUnitId(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967296;
}


function createSelectionDecalTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;

  const cx = 64;
  const cy = 64;

  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 3.5;
  ctx.beginPath();
  ctx.arc(cx, cy, 54, 0, Math.PI * 2);
  ctx.stroke();

  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(cx, cy, 45, 0, Math.PI * 2);
  ctx.stroke();

  const pips = [0, Math.PI / 2, Math.PI, (3 * Math.PI) / 2];
  pips.forEach(ang => {
    const px = cx + Math.cos(ang) * 54;
    const py = cy + Math.sin(ang) * 54;
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(px, py, 4, 0, Math.PI * 2);
    ctx.fill();
  });

  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.moveTo(cx, cy - 61);
  ctx.lineTo(cx - 7, cy - 50);
  ctx.lineTo(cx + 7, cy - 50);
  ctx.closePath();
  ctx.fill();

  const texture = new THREE.CanvasTexture(canvas);
  return texture;
}

function createScorchTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;

  const grad = ctx.createRadialGradient(64, 64, 6, 64, 64, 58);
  grad.addColorStop(0, 'rgba(15, 10, 8, 0.95)');
  grad.addColorStop(0.35, 'rgba(38, 20, 10, 0.85)');
  grad.addColorStop(0.7, 'rgba(65, 35, 15, 0.45)');
  grad.addColorStop(1, 'rgba(0, 0, 0, 0)');

  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(64, 64, 60, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = '#f97316';
  for (let i = 0; i < 16; i++) {
    const r = Math.random() * 32 + 5;
    const theta = Math.random() * Math.PI * 2;
    ctx.beginPath();
    ctx.arc(64 + Math.cos(theta) * r, 64 + Math.sin(theta) * r, Math.random() * 1.5 + 0.5, 0, Math.PI * 2);
    ctx.fill();
  }

  const texture = new THREE.CanvasTexture(canvas);
  return texture;
}

// Pre-allocated static day-night cycle color palette (zero GC allocation)
const NOON_SUN = new THREE.Color(0xfff8e8);
const GOLDEN_SUN = new THREE.Color(0xff9a3c);
const DUSK_MOON = new THREE.Color(0x9bc2ea);
const DAWN_SUN = new THREE.Color(0xfec89a);

const NOON_SKY = new THREE.Color(0xdceaf8);
const NOON_GROUND = new THREE.Color(0x485836);

const GOLDEN_SKY = new THREE.Color(0xfde68a);
const GOLDEN_GROUND = new THREE.Color(0x4a321e);

const DUSK_SKY = new THREE.Color(0x1e293b);
const DUSK_GROUND = new THREE.Color(0x0f172a);

const DAWN_SKY = new THREE.Color(0xe0e7ff);
const DAWN_GROUND = new THREE.Color(0x2d3a22);

export class GameRenderer {
  public scene: THREE.Scene;
  public camera: THREE.PerspectiveCamera;
  public renderer: THREE.WebGLRenderer;
  public cameraController: CameraController;
  public fogOfWar: FogOfWar | null = null;
  public terrainMesh: TerrainMesh | null = null;

  public unitMeshes: Map<string, THREE.Group> = new Map();
  public buildingMeshes: Map<string, THREE.Group> = new Map();
  private selectionRings: Map<string, THREE.Mesh> = new Map();
  private cloudShadowMesh: THREE.Mesh | null = null;
  private cloudShadowTexture: THREE.CanvasTexture | null = null;
  private dustMotes: THREE.Points | null = null;
  private activeMapWidth: number = 240;
  private activeMapHeight: number = 240;

  private selectionDecalTexture: THREE.CanvasTexture | null = null;
  private scorchTexture: THREE.CanvasTexture | null = null;
  private groundScars: { mesh: THREE.Mesh; createdAt: number; maxLifetime: number }[] = [];
  private battlefieldRemains: { group: THREE.Group; createdAt: number; maxLifetime: number; baseElevation: number }[] = [];

  private healthBars: Map<string, THREE.Sprite> = new Map();
  private buildingStatusBars: Map<string, THREE.Sprite> = new Map();
  private healthBarLastHp: Map<string, number> = new Map();
  private buildingStatusLastState: Map<string, string> = new Map();
  private buildingStatusLastTime: Map<string, number> = new Map();
  private rotatorObjects: { bldgId: string; obj: THREE.Object3D; speed: number; axis: string }[] = [];
  private windObjects: {
    bldgId: string;
    obj: THREE.Object3D;
    type: 'wheat' | 'banner';
    baseRotX: number;
    baseRotY: number;
    baseRotZ: number;
    phase: number;
  }[] = [];
  public hemiLight: THREE.HemisphereLight;
  public sunLight: THREE.DirectionalLight;
  private townCenterNightLight: THREE.PointLight;
  private lanternMeshes: THREE.Mesh[] = [];
  private ambientGlowMultiplier: number = 1.0;

  private placementGhostGroup: THREE.Group | null = null;
  private placementFootprintMesh: THREE.Mesh | null = null;
  private currentGhostType: BuildingType | null = null;

  private raycaster: THREE.Raycaster = new THREE.Raycaster();
  private groundPlane: THREE.Plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  private canvas: HTMLCanvasElement;

  private orderMarkers: { mesh: THREE.Mesh; createdAt: number; duration: number }[] = [];
  private visualProjectiles: VisualProjectile[] = [];
  private visualEffects: VisualEffect[] = [];
  private lastDragonBreathTime: Map<string, number> = new Map();

  private rallyFlag: THREE.Group | null = null;
  private tempVec1: THREE.Vector3 = new THREE.Vector3();
  private tempVec2: THREE.Vector3 = new THREE.Vector3();
  private activeSunColor: THREE.Color = new THREE.Color();
  private activeSkyColor: THREE.Color = new THREE.Color();
  private activeGroundColor: THREE.Color = new THREE.Color();

  private rallyLine: THREE.Line | null = null;
  private pendingDragonBreaths: { fireAt: number; attackerPos: THREE.Vector3; targetPos: THREE.Vector3 }[] = [];
  private webglAvailable: boolean = true;
  private webglLost: boolean = false;
  private resizeHandler: (() => void) | null = null;
  public onWebglError: ((msg: string) => void) | null = null;
  private shadowEnabled: boolean = true;
  private basePixelRatioCap: number = 1.25;

  private disposeObject3D(obj: THREE.Object3D): void {
    obj.traverse((child: any) => {
      if (child.geometry && typeof child.geometry.dispose === 'function' && !child.geometry.userData?.shared) {
        child.geometry.dispose();
      }
      if (child.material) {
        const mats = Array.isArray(child.material) ? child.material : [child.material];
        for (const mat of mats) {
          if (mat && !mat.userData?.shared && typeof mat.dispose === 'function') {
            if (mat.map && mat.map.userData?.ephemeral && typeof mat.map.dispose === 'function') {
              mat.map.dispose();
            }
            mat.dispose();
          }
        }
      }
    });
  }

  public isWebglAvailable(): boolean {
    return this.webglAvailable;
  }

  public setShadowsEnabled(enabled: boolean): void {
    this.shadowEnabled = enabled;
    if (this.webglAvailable && this.renderer) {
      this.renderer.shadowMap.enabled = enabled;
      this.sunLight.castShadow = enabled;
    }
  }

  public setQuality(quality: 'low' | 'medium' | 'high'): void {
    this.basePixelRatioCap = quality === 'low' ? 1.0 : quality === 'high' ? 2.0 : 1.25;
    if (this.webglAvailable && this.renderer) {
      this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, this.basePixelRatioCap));
    }
    this.setShadowsEnabled(quality !== 'low');
  }

  public clearWoodTile(x: number, y: number): void {
    this.terrainMesh?.clearWoodTile(x, y);
  }

  public updateTerritory(tiles: MapTile[], players: PlayerState[]): void {
    if (!this.terrainMesh) return;
    const colorMap = new Map<string, string>();
    for (const p of players) colorMap.set(p.id, p.color);
    this.terrainMesh.updateTerritoryBorders(tiles, colorMap);
  }

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x6b8ea8); // Soft historical daytime sky (Rise of Nations / AoE)
    this.scene.fog = new THREE.Fog(0x6b8ea8, 120, 280); // Crisp playable area with gentle horizon fade

    const aspect = Math.max(1, window.innerWidth) / Math.max(1, window.innerHeight);
    this.camera = new THREE.PerspectiveCamera(32, aspect, 0.5, 500);
    this.cameraController = new CameraController(this.camera);

    // Safe WebGL initialization with clear fallback banner for unsupported GPUs/browsers
    try {
      this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
      this.renderer.setSize(window.innerWidth, window.innerHeight);
      this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, this.basePixelRatioCap));
      this.renderer.shadowMap.enabled = true;
      this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
      this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
      this.renderer.toneMappingExposure = 1.15;

      canvas.addEventListener('webglcontextlost', (e) => {
        e.preventDefault();
        this.webglLost = true;
        this.onWebglError?.('WebGL graphics context lost. Attempting to restore...');
      });
      canvas.addEventListener('webglcontextrestored', () => {
        this.webglLost = false;
        this.onWebglError?.('');
      });
    } catch (err: any) {
      this.webglAvailable = false;
      this.renderer = null as any;
      console.error('[Renderer] Failed to initialize WebGL:', err);
      const fallback = document.createElement('div');
      fallback.id = 'webgl-fallback-banner';
      fallback.style.cssText = `
        position: fixed; inset: 0; z-index: 99999;
        display: flex; flex-direction: column; align-items: center; justify-content: center;
        background: radial-gradient(circle, #2b1809 0%, #0d0603 100%);
        color: #fef08a; font-family: Georgia, serif; padding: 32px; text-align: center; gap: 14px;
      `;
      fallback.innerHTML = `
        <h1 style="font-size: 28px; margin: 0;">3D WebGL Renderer Unavailable</h1>
        <p style="max-width: 520px; color: #f8fafc; font-family: system-ui, sans-serif; font-size: 14px; line-height: 1.5;">
          Agefront: Nations at War requires WebGL hardware acceleration to render the 3D battlefield.
          Please enable Hardware Acceleration in your browser settings, update GPU drivers, or switch to a WebGL-capable browser (Chrome, Edge, Firefox).
        </p>
      `;
      document.body.appendChild(fallback);
    }

    // Atmospheric Warm Natural Lighting (Age of Empires II style)
    this.hemiLight = new THREE.HemisphereLight(0xdceaf8, 0x485836, 0.95);
    this.scene.add(this.hemiLight);

    // North-West Sun casting crisp high-contrast shadows towards South-East (follows camera target!)
    this.sunLight = new THREE.DirectionalLight(0xfff8e8, 1.65);
    this.sunLight.position.set(-70, 110, -50);
    this.sunLight.castShadow = true;
    this.sunLight.shadow.mapSize.width = 2048;
    this.sunLight.shadow.mapSize.height = 2048;
    this.sunLight.shadow.camera.near = 10;
    this.sunLight.shadow.camera.far = 350;
    this.sunLight.shadow.camera.left = -95;
    this.sunLight.shadow.camera.right = 95;
    this.sunLight.shadow.camera.top = 95;
    this.sunLight.shadow.camera.bottom = -95;
    this.sunLight.shadow.bias = -0.0003;
    this.scene.add(this.sunLight);
    this.scene.add(this.sunLight.target);

    // Dynamic Settlement Night Hearth / Lantern point light
    this.townCenterNightLight = new THREE.PointLight(0xff9a3c, 0.0, 38, 1.8);
    this.townCenterNightLight.position.set(24, 4.5, 24);
    this.scene.add(this.townCenterNightLight);

    this.resizeHandler = () => {
      if (!this.webglAvailable || !this.renderer) return;
      this.camera.aspect = Math.max(1, window.innerWidth) / Math.max(1, window.innerHeight);
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(window.innerWidth, window.innerHeight);
      this.cameraController.clampCameraToMap();
    };
    window.addEventListener('resize', this.resizeHandler);
  }

  public dispose(): void {
    this.clearGameScene();
    if (this.resizeHandler) {
      window.removeEventListener('resize', this.resizeHandler);
      this.resizeHandler = null;
    }
    if (this.webglAvailable && this.renderer) {
      this.renderer.dispose();
    }
  }

  public clearGameScene(): void {
    if (this.cloudShadowMesh) {
      this.scene.remove(this.cloudShadowMesh);
      this.disposeObject3D(this.cloudShadowMesh);
      this.cloudShadowMesh = null;
      this.cloudShadowTexture = null;
    }
    if (this.dustMotes) {
      this.scene.remove(this.dustMotes);
      this.disposeObject3D(this.dustMotes);
      this.dustMotes = null;
    }

    // 1. Remove & dispose all units
    for (const mesh of this.unitMeshes.values()) {
      this.scene.remove(mesh);
      this.disposeObject3D(mesh);
    }
    this.unitMeshes.clear();

    // 2. Remove & dispose all buildings
    for (const mesh of this.buildingMeshes.values()) {
      this.scene.remove(mesh);
      this.disposeObject3D(mesh);
    }
    this.buildingMeshes.clear();
    this.rotatorObjects = [];
    this.windObjects = [];
    this.lanternMeshes = [];

    // 3. Remove & dispose all selection rings
    for (const ring of this.selectionRings.values()) {
      this.scene.remove(ring);
      this.disposeObject3D(ring);
    }
    this.selectionRings.clear();

    // 4. Remove & dispose all health bars & status bars
    for (const hb of this.healthBars.values()) {
      this.scene.remove(hb);
      this.disposeObject3D(hb);
    }
    this.healthBars.clear();
    this.healthBarLastHp.clear();

    for (const sb of this.buildingStatusBars.values()) {
      this.scene.remove(sb);
      this.disposeObject3D(sb);
    }
    this.buildingStatusBars.clear();
    this.buildingStatusLastState.clear();
    this.buildingStatusLastTime.clear();

    // 5. Remove & dispose terrain & fog
    if (this.terrainMesh) {
      this.scene.remove(this.terrainMesh.group);
      this.terrainMesh.dispose();
      this.terrainMesh = null;
    }
    if (this.fogOfWar) {
      this.scene.remove(this.fogOfWar.mesh);
      this.fogOfWar.dispose();
      this.fogOfWar = null;
    }

    // 6. Remove & dispose rally indicators & ghost placement
    if (this.rallyFlag) {
      this.scene.remove(this.rallyFlag);
      this.disposeObject3D(this.rallyFlag);
      this.rallyFlag = null;
    }
    if (this.rallyLine) {
      this.scene.remove(this.rallyLine);
      this.disposeObject3D(this.rallyLine);
      this.rallyLine = null;
    }
    if (this.placementGhostGroup) {
      this.scene.remove(this.placementGhostGroup);
      this.disposeObject3D(this.placementGhostGroup);
      this.placementGhostGroup = null;
    }
    this.placementFootprintMesh = null;
    this.currentGhostType = null;

    // 7. Remove & dispose ground scars, battlefield remains, projectiles, effects, order markers, and pending timers
    for (const scar of this.groundScars) {
      this.scene.remove(scar.mesh);
      this.disposeObject3D(scar.mesh);
    }
    this.groundScars = [];

    for (const rem of this.battlefieldRemains) {
      this.scene.remove(rem.group);
      this.disposeObject3D(rem.group);
    }
    this.battlefieldRemains = [];

    this.lastDragonBreathTime.clear();
    this.pendingDragonBreaths = [];

    for (const p of this.visualProjectiles) {
      this.scene.remove(p.mesh);
      this.disposeObject3D(p.mesh);
    }
    this.visualProjectiles = [];

    for (const eff of this.visualEffects) {
      this.scene.remove(eff.mesh);
      this.disposeObject3D(eff.mesh);
    }
    this.visualEffects = [];

    for (const om of this.orderMarkers) {
      this.scene.remove(om.mesh);
      this.disposeObject3D(om.mesh);
    }
    this.orderMarkers = [];

    // 8. Render a clean blank frame
    if (this.webglAvailable && this.renderer && !this.webglLost) {
      this.renderer.clear();
      this.renderer.render(this.scene, this.camera);
    }
  }

  public initMap(
    width: number,
    height: number,
    tiles: MapTile[],
    resourceNodes: ResourceNodeData[],
    myTeam: number,
    mapType: MapType = 'green_frontier'
  ): void {
    this.clearGameScene();

    this.cameraController.setMapBounds(width, height);
    this.terrainMesh = new TerrainMesh(width, height, tiles, resourceNodes, mapType);
    this.scene.add(this.terrainMesh.group);

    this.fogOfWar = new FogOfWar(width, height, myTeam);
    this.scene.add(this.fogOfWar.mesh);
    this.activeMapWidth = width;
    this.activeMapHeight = height;

    // Drifting Cloud Shadows (MultiplyBlending layer over terrain and structures)
    const cloudTex = getCloudShadowTexture();
    const cloudGeom = new THREE.PlaneGeometry(width * 2.2, height * 2.2);
    cloudGeom.rotateX(-Math.PI / 2);
    cloudGeom.translate(width / 2, 0, height / 2);
    const cloudMat = new THREE.MeshBasicMaterial({
      map: cloudTex,
      transparent: true,
      blending: THREE.MultiplyBlending,
      depthWrite: false,
      opacity: 0.62
    });
    this.cloudShadowMesh = new THREE.Mesh(cloudGeom, cloudMat);
    this.cloudShadowMesh.position.y = 0.22;
    this.scene.add(this.cloudShadowMesh);
    this.cloudShadowTexture = cloudTex;

    // Atmospheric Sunlight Pollen / Dust Motes
    const moteCount = 160;
    const moteGeom = new THREE.BufferGeometry();
    const motePositions = new Float32Array(moteCount * 3);
    for (let i = 0; i < moteCount; i++) {
      motePositions[i * 3] = Math.random() * width;
      motePositions[i * 3 + 1] = Math.random() * 3.5 + 0.3;
      motePositions[i * 3 + 2] = Math.random() * height;
    }
    moteGeom.setAttribute('position', new THREE.BufferAttribute(motePositions, 3));
    const moteMat = new THREE.PointsMaterial({
      color: 0xfef08a,
      size: 0.12,
      transparent: true,
      opacity: 0.52,
      blending: THREE.AdditiveBlending,
      depthWrite: false
    });
    this.dustMotes = new THREE.Points(moteGeom, moteMat);
    this.scene.add(this.dustMotes);

  }

  // Exact 3D Interactive Raycasting for Units, Buildings, and Resources (uses canvas bounding rect)
  public raycastInteractive(screenX: number, screenY: number): InteractiveHit | null {
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(1, rect.width || window.innerWidth);
    const h = Math.max(1, rect.height || window.innerHeight);
    const ndcX = ((screenX - rect.left) / w) * 2 - 1;
    const ndcY = -((screenY - rect.top) / h) * 2 + 1;
    this.raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), this.camera);

    const interactiveGroups: THREE.Object3D[] = [
      ...Array.from(this.unitMeshes.values()),
      ...Array.from(this.buildingMeshes.values()),
      ...(this.terrainMesh ? Array.from(this.terrainMesh.resourceMeshes.values()) : [])
    ];

    const intersects = this.raycaster.intersectObjects(interactiveGroups, true);

    for (const hit of intersects) {
      let curr: THREE.Object3D | null = hit.object;
      while (curr && curr !== this.scene) {
        if (curr.userData && curr.userData.entityId && curr.userData.entityType) {
          return {
            type: curr.userData.entityType,
            id: curr.userData.entityId,
            point: hit.point
          };
        }
        curr = curr.parent;
      }
    }

    return null;
  }

  public raycastGround(screenX: number, screenY: number): THREE.Vector3 | null {
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(1, rect.width || window.innerWidth);
    const h = Math.max(1, rect.height || window.innerHeight);
    const ndcX = ((screenX - rect.left) / w) * 2 - 1;
    const ndcY = -((screenY - rect.top) / h) * 2 + 1;
    this.raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), this.camera);

    const hit = new THREE.Vector3();
    const result = this.raycaster.ray.intersectPlane(this.groundPlane, hit);
    return result ? hit : null;
  }

  // Visual animated order pulse marker on ground
  public spawnOrderMarker(x: number, z: number, type: 'move' | 'attack' | 'gather'): void {
    const color = type === 'move' ? 0x22c55e : type === 'attack' ? 0xef4444 : 0xf59e0b;
    const geom = new THREE.RingGeometry(0.3, 0.45, 16);
    geom.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide, transparent: true, opacity: 0.9 });
    const ring = new THREE.Mesh(geom, mat);
    const groundY = this.terrainMesh?.getElevationAt(x, z) || 0;
    ring.position.set(x, groundY + 0.14, z);
    this.scene.add(ring);
    this.orderMarkers.push({ mesh: ring, createdAt: performance.now(), duration: 400 });
  }

  public updateEntities(
    units: UnitData[],
    buildings: BuildingData[],
    players: PlayerState[],
    selectedIds: Set<string>,
    myPlayerId: string,
    myTeam: number,
    dt: number
  ): void {
    const playerColorMap = new Map<string, string>();
    players.forEach(p => playerColorMap.set(p.id, p.color));

    if (this.fogOfWar) {
      const myPlayer = players.find(p => p.id === myPlayerId);
      const hasCartography = myPlayer?.researchedTechs.includes('cartography') ?? false;
      const civVisionBonus = myPlayer?.civ === 'Nambara Alliance' ? 3 : 0;
      this.fogOfWar.updateVisibility(units, buildings, myPlayerId, myTeam, hasCartography, civVisionBonus);
    }

    // Fast O(1) position lookup map for all entities (with building bounds for exact edge-range checks)
    const entityPosMap = new Map<string, EntityLookupEntry>();
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      if (u.state !== 'dead') entityPosMap.set(u.id, { x: u.x, z: u.y });
    }
    for (let i = 0; i < buildings.length; i++) {
      const b = buildings[i];
      if (b.hp > 0) {
        entityPosMap.set(b.id, {
          x: b.x + b.width / 2,
          z: b.y + b.height / 2,
          minX: b.x,
          maxX: b.x + b.width,
          minZ: b.y,
          maxZ: b.y + b.height
        });
      }
    }

    const nowPerf = performance.now();

    // 1. Update Units
    const currentUnitIds = new Set<string>();
    for (const unit of units) {
      if (unit.state === 'dead') continue;
      currentUnitIds.add(unit.id);

      const isVisible = this.fogOfWar ? this.fogOfWar.isTileVisible(unit.x, unit.y) : true;
      const shouldRender = unit.team === myTeam || isVisible;

      let group = this.unitMeshes.get(unit.id);
      if (!group) {
        const teamColor = playerColorMap.get(unit.ownerId) || '#3b82f6';
        group = createUnitModel(unit, teamColor);
        group.userData.unitType = unit.type;
        const initGroundY = this.terrainMesh?.getElevationAt(unit.x, unit.y) || 0;
        group.position.set(unit.x, unit.type === 'dragon' ? initGroundY + 2.8 : initGroundY, unit.y);
        if (unit.facingAngle !== undefined) {
          group.rotation.y = -unit.facingAngle + Math.PI / 2;
        }
        this.getOrCreateUnitAnimState(group, unit, nowPerf, shouldRender);
        this.unitMeshes.set(unit.id, group);
        this.scene.add(group);
      }

      const anim = this.getOrCreateUnitAnimState(group, unit, nowPerf, shouldRender);
      group.visible = shouldRender;
      if (shouldRender) {
        const udef = UNIT_DEFINITIONS[unit.type];
        const maxPredictSpeed = (udef?.speed ?? 3.5) * 1.45;

        // If unit just re-entered fog-of-war vision, snap cleanly so it doesn't streak across screen
        if (!anim.wasVisible) {
          group.position.x = unit.x;
          group.position.z = unit.y;
          anim.lastSimX = unit.x;
          anim.lastSimZ = unit.y;
          anim.lastMeshX = unit.x;
          anim.lastMeshZ = unit.y;
          anim.simVelX = 0;
          anim.simVelZ = 0;
          anim.simSpeed = 0;
          anim.smoothedSpeed = 0;
          anim.lastSimChangeAt = nowPerf;
          anim.hasFacingInit = false;
        }
        anim.wasVisible = true;

        // Velocity estimation from authoritative snapshot updates (smooths 10Hz MP & 20Hz SP ticks)
        const simDx = unit.x - anim.lastSimX;
        const simDz = unit.y - anim.lastSimZ;
        const simJump = Math.hypot(simDx, simDz);
        if (simJump > 1e-4) {
          if (simJump > 6.0) {
            // Teleport / spawn / resync snap
            group.position.x = unit.x;
            group.position.z = unit.y;
            anim.lastMeshX = unit.x;
            anim.lastMeshZ = unit.y;
            anim.simVelX = 0;
            anim.simVelZ = 0;
            anim.simSpeed = 0;
            anim.smoothedSpeed = 0;
          } else {
            const elapsedMs = Math.max(16, nowPerf - anim.lastSimChangeAt);
            const rawVx = simDx / (elapsedMs * 0.001);
            const rawVz = simDz / (elapsedMs * 0.001);
            const rawMag = Math.hypot(rawVx, rawVz);
            const scale = rawMag > maxPredictSpeed ? maxPredictSpeed / rawMag : 1;
            const clampedVx = rawVx * scale;
            const clampedVz = rawVz * scale;
            if (elapsedMs <= 260) {
              anim.simIntervalMs = anim.simIntervalMs * 0.65 + elapsedMs * 0.35;
              anim.simVelX += (clampedVx - anim.simVelX) * 0.55;
              anim.simVelZ += (clampedVz - anim.simVelZ) * 0.55;
            } else {
              anim.simIntervalMs = 80;
              anim.simVelX = clampedVx;
              anim.simVelZ = clampedVz;
            }
            anim.simSpeed = Math.hypot(anim.simVelX, anim.simVelZ);
          }
          anim.lastSimX = unit.x;
          anim.lastSimZ = unit.y;
          anim.lastSimChangeAt = nowPerf;
        } else {
          const staleMs = nowPerf - anim.lastSimChangeAt;
          const staleThreshold = Math.max(130, anim.simIntervalMs * 1.7);
          if (staleMs > staleThreshold) {
            anim.simVelX = damp(anim.simVelX, 0, 14, dt);
            anim.simVelZ = damp(anim.simVelZ, 0, 14, dt);
            anim.simSpeed = Math.hypot(anim.simVelX, anim.simVelZ);
          }
        }

        // Bounded dead-reckoning prediction prevents sawtooth stepping between server/sim snapshots
        const allowLead = unit.state !== 'idle' && !(unit.state === 'attacking' && anim.simSpeed < 0.08);
        const leadSec = allowLead ? Math.min(0.11, Math.max(0, (nowPerf - anim.lastSimChangeAt) * 0.001)) : 0;
        const targetX = unit.x + anim.simVelX * leadSec;
        const targetZ = unit.y + anim.simVelZ * leadSec;

        group.position.x = damp(group.position.x, targetX, 15, dt);
        group.position.z = damp(group.position.z, targetZ, 15, dt);

        // Track actual rendered displacement before camera culling so panning back never produces huge jumps
        const moveDx = group.position.x - anim.lastMeshX;
        const moveDz = group.position.z - anim.lastMeshZ;
        anim.frameDistMoved = Math.hypot(moveDx, moveDz);
        anim.frameSpeed = anim.frameDistMoved / Math.max(0.0001, dt);
        anim.lastMeshX = group.position.x;
        anim.lastMeshZ = group.position.z;

        const isNavigating = unit.state === 'moving' || unit.state === 'returning_resources';
        const rawSpeed = Math.max(
          Math.min(maxPredictSpeed, anim.frameSpeed),
          isNavigating ? anim.simSpeed : anim.simSpeed * 0.85
        );
        anim.smoothedSpeed = damp(anim.smoothedSpeed, rawSpeed, 10, dt);

        const currentGroundElev = this.terrainMesh?.getElevationAt(group.position.x, group.position.z) || 0;

        if (unit.type === 'dragon') {
          // Elevated flight height + smooth hovering wave with per-unit phase offset
          const hoverOffset = Math.sin(nowPerf * 0.0035 + anim.phaseOffset) * 0.35;
          const targetDragonY = currentGroundElev + 2.8 + hoverOffset;
          group.position.y = damp(group.position.y, targetDragonY, 10, dt);

          if (unit.facingAngle !== undefined) {
            const targetYaw = -unit.facingAngle + Math.PI / 2;
            if (!anim.hasFacingInit) {
              group.rotation.y = targetYaw;
              anim.hasFacingInit = true;
            } else {
              group.rotation.y = dampAngle(group.rotation.y, targetYaw, 10, dt);
            }
          }

          // Ground shadow / selection ring directly beneath dragon on terrain
          const isSelected = selectedIds.has(unit.id);
          if (isSelected || this.selectionRings.has(unit.id)) {
            this.tempVec1.set(group.position.x, currentGroundElev + 0.05, group.position.z);
            this.updateSelectionRing(unit.id, this.tempVec1, 1.3, isSelected, unit.facingAngle || 0, unit.team === myTeam ? 0xfacc15 : 0xef4444);
          }

          // Floating health bar above the soaring dragon (only if damaged or sprite exists)
          if (unit.hp < unit.maxHp || this.healthBars.has(unit.id)) {
            this.tempVec2.set(group.position.x, group.position.y + 1.25, group.position.z);
            this.updateHealthBar(unit.id, this.tempVec2, unit.hp, unit.maxHp, 1.8);
          }
        } else {
          // Ground units: smoothly adhere to terrain elevation!
          group.position.y = damp(group.position.y, currentGroundElev, 22, dt);

          if (unit.facingAngle !== undefined) {
            const targetYaw = -unit.facingAngle + Math.PI / 2;
            if (!anim.hasFacingInit) {
              group.rotation.y = targetYaw;
              anim.hasFacingInit = true;
            } else {
              group.rotation.y = dampAngle(group.rotation.y, targetYaw, 14, dt);
            }
          }

          // Selection ring resting precisely on terrain
          const isSelected = selectedIds.has(unit.id);
          if (isSelected || this.selectionRings.has(unit.id)) {
            this.updateSelectionRing(unit.id, group.position, 0.75, isSelected, unit.facingAngle || 0, unit.team === myTeam ? 0xfacc15 : 0xef4444);
          }

          // Floating health bar above the unit
          if (unit.hp < unit.maxHp || this.healthBars.has(unit.id)) {
            this.tempVec2.set(group.position.x, group.position.y + 1.5, group.position.z);
            this.updateHealthBar(unit.id, this.tempVec2, unit.hp, unit.maxHp, 1.5);
          }
        }

        // Procedural articulated unit animations for all unit actions & dragon flight/combat
        this.animateUnitActions(unit, group, anim, nowPerf, dt, units, buildings, entityPosMap);
      } else {
        anim.wasVisible = false;
      }
    }

    // Remove & dispose deleted units
    for (const [id, mesh] of this.unitMeshes.entries()) {
      if (!currentUnitIds.has(id)) {
        this.spawnBattlefieldRemains(mesh.position.x, mesh.position.z, mesh.userData?.unitType);
        this.scene.remove(mesh);
        this.disposeObject3D(mesh);
        this.unitMeshes.delete(id);
        this.removeSelectionRing(id);
        this.removeHealthBar(id);
      }
    }

    // Pre-calculate active workers per building in a single linear pass
    const buildingWorkerCounts = new Map<string, number>();
    for (const u of units) {
      if (u.state !== 'dead' && u.targetEntityId) {
        buildingWorkerCounts.set(u.targetEntityId, (buildingWorkerCounts.get(u.targetEntityId) || 0) + 1);
      }
    }

    // 2. Update Buildings
    const currentBldgIds = new Set<string>();
    for (const bldg of buildings) {
      currentBldgIds.add(bldg.id);

      const isExplored = this.fogOfWar ? this.fogOfWar.isTileExplored(bldg.x + bldg.width / 2, bldg.y + bldg.height / 2) : true;
      const shouldRender = bldg.team === myTeam || isExplored;

      let group = this.buildingMeshes.get(bldg.id);
      // Re-create building mesh if construction status changed from unfinished to completed!
      const wasConstructed = group?.userData?.isConstructed;
      if (!group || wasConstructed !== bldg.isConstructed) {
        if (group) {
          this.scene.remove(group);
          this.disposeObject3D(group);
          this.rotatorObjects = this.rotatorObjects.filter(r => r.bldgId !== bldg.id);
          this.windObjects = this.windObjects.filter(w => w.bldgId !== bldg.id);
          this.lanternMeshes = this.lanternMeshes.filter(m => m.userData?.bldgId !== bldg.id);
        }
        const teamColor = playerColorMap.get(bldg.ownerId) || '#3b82f6';
        group = createBuildingModel(bldg, teamColor);
        const bldgCenterX = bldg.x + bldg.width / 2;
        const bldgCenterZ = bldg.y + bldg.height / 2;
        const bldgElev = this.terrainMesh?.getElevationAt(bldgCenterX, bldgCenterZ) || 0;
        group.position.set(bldgCenterX, bldgElev, bldgCenterZ);
        group.userData = {
          isConstructed: bldg.isConstructed,
          width: bldg.width,
          height: bldg.height,
          buildingType: bldg.type
        };
        this.buildingMeshes.set(bldg.id, group);
        this.scene.add(group);

        // Cache rotators & wind-animated foliage/banners & lanterns for 0-overhead animation loop
        group.traverse((child: any) => {
          if (child.userData?.isRotator) {
            this.rotatorObjects.push({
              bldgId: bldg.id,
              obj: child,
              speed: child.userData.rotSpeed || 1.0,
              axis: child.userData.rotAxis || 'z'
            });
          } else if (child.userData?.isWindWheat) {
            this.windObjects.push({
              bldgId: bldg.id,
              obj: child,
              type: 'wheat',
              baseRotX: child.rotation.x,
              baseRotY: child.rotation.y,
              baseRotZ: child.rotation.z,
              phase: bldg.x * 2.1 + bldg.y * 1.7 + (child.userData.baseZ || 0) * 3.0
            });
          } else if (child.userData?.isWindBanner) {
            this.windObjects.push({
              bldgId: bldg.id,
              obj: child,
              type: 'banner',
              baseRotX: child.rotation.x,
              baseRotY: child.rotation.y,
              baseRotZ: child.rotation.z,
              phase: bldg.x * 1.5 + bldg.y * 1.2
            });
          } else if (child.userData?.isLantern) {
            child.userData.bldgId = bldg.id;
            this.lanternMeshes.push(child);
          }
        });
      }

      if (bldg.type === 'town_centre' && bldg.ownerId === myPlayerId) {
        const tcElev = this.terrainMesh?.getElevationAt(bldg.x + bldg.width / 2, bldg.y + bldg.height / 2) || 0;
        this.townCenterNightLight.position.set(bldg.x + bldg.width / 2, tcElev + 4.5, bldg.y + bldg.height / 2);
      }

      group.visible = shouldRender;
      if (shouldRender) {
        const isSelected = selectedIds.has(bldg.id);
        if (isSelected || this.selectionRings.has(bldg.id)) {
          const ringRadius = Math.max(bldg.width, bldg.height) * 0.75;
          this.updateSelectionRing(bldg.id, group.position, ringRadius, isSelected);
        }

        const activeWorkers = buildingWorkerCounts.get(bldg.id) || 0;
        this.updateBuildingStatusBar(bldg, group.position, activeWorkers, isSelected);
      }
    }

    // Remove destroyed buildings & simulate structural collapse debris
    for (const [id, mesh] of this.buildingMeshes.entries()) {
      if (!currentBldgIds.has(id)) {
        if (mesh.userData?.isConstructed) {
          this.spawnBuildingDestruction(
            mesh.position.x,
            mesh.position.z,
            mesh.userData?.width || 2,
            mesh.userData?.height || 2,
            mesh.userData?.buildingType || 'house'
          );
        }
        this.scene.remove(mesh);
        this.buildingMeshes.delete(id);
        this.removeSelectionRing(id);
        this.removeHealthBar(id);
        this.removeBuildingStatusBar(id);
        this.rotatorObjects = this.rotatorObjects.filter(r => r.bldgId !== id);
        this.windObjects = this.windObjects.filter(w => w.bldgId !== id);
        this.lanternMeshes = this.lanternMeshes.filter(m => m.userData?.bldgId !== id);
      }
    }

    // 3. Update Checkpoint / Rally Point visual for selected friendly building
    let selectedProductionBldg: BuildingData | null = null;
    for (const bldg of buildings) {
      if (selectedIds.has(bldg.id) && bldg.ownerId === myPlayerId) {
        selectedProductionBldg = bldg;
        break;
      }
    }
    const myTeamColor = playerColorMap.get(myPlayerId) || '#38bdf8';
    this.updateRallyPointVisual(selectedProductionBldg, myTeamColor);
  }

  public updateRallyPointVisual(bldg: BuildingData | null, teamColor: string = '#38bdf8'): void {
    const isProductionBldg = bldg && ['town_centre', 'barracks', 'archery_range', 'stable', 'workshop', 'fort'].includes(bldg.type);
    if (!bldg || !isProductionBldg || !bldg.rallyPoint) {
      if (this.rallyFlag) {
        this.rallyFlag.visible = false;
      }
      if (this.rallyLine) {
        this.rallyLine.visible = false;
      }
      return;
    }

    const startX = bldg.x + bldg.width / 2;
    const startZ = bldg.y + bldg.height / 2;
    const endX = bldg.rallyPoint.x;
    const endZ = bldg.rallyPoint.y;

    const colorNum = new THREE.Color(teamColor).getHex();

    // 1. Create or update Rally Flag
    if (!this.rallyFlag) {
      this.rallyFlag = new THREE.Group();

      // Flag pole
      const poleGeom = new THREE.CylinderGeometry(0.04, 0.05, 1.8, 8);
      const poleMat = new THREE.MeshStandardMaterial({ color: 0x94a3b8, metalness: 0.8, roughness: 0.3 });
      const pole = new THREE.Mesh(poleGeom, poleMat);
      pole.position.y = 0.9;
      pole.castShadow = true;
      this.rallyFlag.add(pole);

      // Top golden spearhead/finial
      const spearGeom = new THREE.ConeGeometry(0.09, 0.22, 8);
      const spearMat = new THREE.MeshStandardMaterial({ color: 0xfbbf24, metalness: 0.9, roughness: 0.2 });
      const spear = new THREE.Mesh(spearGeom, spearMat);
      spear.position.y = 1.9;
      this.rallyFlag.add(spear);

      // Pennant / Triangular flag
      const pennantShape = new THREE.Shape();
      pennantShape.moveTo(0, 0);
      pennantShape.lineTo(0.75, 0.25);
      pennantShape.lineTo(0, 0.5);
      pennantShape.closePath();

      const pennantGeom = new THREE.ShapeGeometry(pennantShape);
      const pennantMat = new THREE.MeshStandardMaterial({
        color: colorNum,
        side: THREE.DoubleSide,
        roughness: 0.5
      });
      const pennant = new THREE.Mesh(pennantGeom, pennantMat);
      pennant.name = 'pennant';
      pennant.position.set(0.04, 1.25, 0);
      this.rallyFlag.add(pennant);

      // Ground beacon ring
      const ringGeom = new THREE.RingGeometry(0.35, 0.55, 24);
      const ringMat = new THREE.MeshBasicMaterial({
        color: colorNum,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.75
      });
      const ring = new THREE.Mesh(ringGeom, ringMat);
      ring.name = 'groundRing';
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = 0.05;
      this.rallyFlag.add(ring);

      this.scene.add(this.rallyFlag);
    }

    // Update flag position & materials
    this.rallyFlag.visible = true;
    this.rallyFlag.position.set(endX, 0, endZ);

    const pennantMesh = this.rallyFlag.getObjectByName('pennant') as THREE.Mesh;
    if (pennantMesh) {
      (pennantMesh.material as THREE.MeshStandardMaterial).color.setHex(colorNum);
      pennantMesh.rotation.y = Math.sin(performance.now() * 0.005) * 0.2;
    }

    const groundRing = this.rallyFlag.getObjectByName('groundRing') as THREE.Mesh;
    if (groundRing) {
      (groundRing.material as THREE.MeshBasicMaterial).color.setHex(colorNum);
      const pulse = 1.0 + Math.sin(performance.now() * 0.006) * 0.15;
      groundRing.scale.set(pulse, pulse, pulse);
    }

    // 2. Create or update Rally Line (dashed path from building to rally point)
    if (!this.rallyLine) {
      const lineGeom = new THREE.BufferGeometry();
      const lineMat = new THREE.LineDashedMaterial({
        color: colorNum,
        dashSize: 0.6,
        gapSize: 0.35,
        linewidth: 2,
        transparent: true,
        opacity: 0.85
      });
      this.rallyLine = new THREE.Line(lineGeom, lineMat);
      this.scene.add(this.rallyLine);
    }

    this.rallyLine.visible = true;
    (this.rallyLine.material as THREE.LineDashedMaterial).color.setHex(colorNum);

    const startY = (this.terrainMesh?.getElevationAt(startX, startZ) || 0) + 0.18;
    const endY = (this.terrainMesh?.getElevationAt(endX, endZ) || 0) + 0.18;
    const points = [
      new THREE.Vector3(startX, startY, startZ),
      new THREE.Vector3(endX, endY, endZ)
    ];
    this.rallyLine.geometry.dispose();
    this.rallyLine.geometry = new THREE.BufferGeometry().setFromPoints(points);
    this.rallyLine.computeLineDistances();
  }

  public setPlacementPreview(buildingType: BuildingType | null, groundX?: number, groundZ?: number, isValid: boolean = true): void {
    if (!buildingType || groundX === undefined || groundZ === undefined) {
      if (this.placementGhostGroup) {
        this.scene.remove(this.placementGhostGroup);
        this.disposeObject3D(this.placementGhostGroup);
        this.placementGhostGroup = null;
        this.placementFootprintMesh = null;
        this.currentGhostType = null;
      }
      return;
    }

    const def = BUILDING_DEFINITIONS[buildingType];
    if (!def) return;

    const px = Math.floor(groundX);
    const pz = Math.floor(groundZ);

    if (this.currentGhostType !== buildingType || !this.placementGhostGroup) {
      if (this.placementGhostGroup) {
        this.scene.remove(this.placementGhostGroup);
        this.disposeObject3D(this.placementGhostGroup);
      }
      this.currentGhostType = buildingType;
      this.placementGhostGroup = new THREE.Group();

      const dummyBldg: BuildingData = {
        id: 'placement_ghost',
        type: buildingType,
        ownerId: '',
        team: 0,
        x: 0,
        y: 0,
        width: def.width,
        height: def.height,
        hp: def.hp,
        maxHp: def.hp,
        isConstructed: true,
        constructionProgress: 100,
        productionQueue: []
      };

      const ghostModel = createBuildingModel(dummyBldg, '#38bdf8');
      ghostModel.traverse((child: any) => {
        if ((child as THREE.Mesh).isMesh) {
          const mesh = child as THREE.Mesh;
          mesh.castShadow = false;
          mesh.receiveShadow = false;
          if (mesh.material) {
            const mat = (mesh.material as THREE.Material).clone();
            mat.transparent = true;
            mat.opacity = 0.6;
            mesh.material = mat;
          }
        }
      });
      // Building models are created with center offset at (width/2, height/2)
      this.placementGhostGroup.add(ghostModel);

      // Footprint grid
      const planeGeom = new THREE.PlaneGeometry(def.width * 0.96, def.height * 0.96);
      planeGeom.rotateX(-Math.PI / 2);
      const planeMat = new THREE.MeshBasicMaterial({
        color: isValid ? 0x22c55e : 0xef4444,
        transparent: true,
        opacity: 0.45,
        side: THREE.DoubleSide
      });
      this.placementFootprintMesh = new THREE.Mesh(planeGeom, planeMat);
      this.placementFootprintMesh.position.set(def.width / 2, 0.08, def.height / 2);
      this.placementGhostGroup.add(this.placementFootprintMesh);

      this.scene.add(this.placementGhostGroup);
    }

    const ghostGroundY = this.terrainMesh?.getElevationAt(px + def.width / 2, pz + def.height / 2) || 0;
    this.placementGhostGroup.position.set(px, ghostGroundY, pz);
    if (this.placementFootprintMesh) {
      (this.placementFootprintMesh.material as THREE.MeshBasicMaterial).color.setHex(isValid ? 0x22c55e : 0xef4444);
    }
  }

  private updateSelectionRing(id: string, pos: THREE.Vector3, radius: number, isSelected: boolean, facingAngle: number = 0, colorHex: number = 0xfacc15): void {
    let ring = this.selectionRings.get(id);
    if (isSelected) {
      if (!this.selectionDecalTexture) {
        this.selectionDecalTexture = createSelectionDecalTexture();
      }
      if (!ring) {
        const ringGeom = new THREE.PlaneGeometry(radius * 2.3, radius * 2.3);
        ringGeom.rotateX(-Math.PI / 2);
        const ringMat = new THREE.MeshBasicMaterial({
          map: this.selectionDecalTexture,
          color: colorHex,
          side: THREE.DoubleSide,
          transparent: true,
          opacity: 0.9,
          depthWrite: false
        });
        ring = new THREE.Mesh(ringGeom, ringMat);
        this.scene.add(ring);
        this.selectionRings.set(id, ring);
      }
      const groundElev = this.terrainMesh?.getElevationAt(pos.x, pos.z) || 0;
      ring.position.set(pos.x, groundElev + 0.04, pos.z);
      ring.rotation.y = -facingAngle + Math.PI / 2;
      const pulse = 0.82 + Math.sin(performance.now() * 0.005) * 0.12;
      (ring.material as THREE.MeshBasicMaterial).opacity = pulse;
      (ring.material as THREE.MeshBasicMaterial).color.setHex(colorHex);
      ring.visible = true;
    } else if (ring) {
      ring.visible = false;
    }
  }

  
  
  public spawnFloatingText(x: number, z: number, text: string, colorHex: string = '#facc15'): void {
    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 64;
    const ctx = canvas.getContext('2d')!;

    ctx.font = 'bold 32px "Cinzel", Georgia, serif';
    ctx.fillStyle = colorHex;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = 'rgba(0,0,0,0.85)';
    ctx.shadowBlur = 6;
    ctx.fillText(text, 128, 32);

    const texture = new THREE.CanvasTexture(canvas);
    const mat = new THREE.SpriteMaterial({ map: texture, transparent: true, depthWrite: false });
    const sprite = new THREE.Sprite(mat);

    const groundElev = this.terrainMesh?.getElevationAt(x, z) || 0;
    const startY = groundElev + 1.6;
    sprite.position.set(x, startY, z);
    sprite.scale.set(2.4, 0.6, 1.0);

    this.scene.add(sprite);
    this.visualEffects.push({
      mesh: sprite,
      createdAt: performance.now(),
      duration: 1400,
      update: (t) => {
        sprite.position.y = startY + t * 1.2;
        mat.opacity = Math.max(0, 1.0 - t * t);
      }
    });
  }

  public spawnGroundScorch(x: number, z: number, radius: number = 1.0): void {
    if (!this.scorchTexture) {
      this.scorchTexture = createScorchTexture();
    }
    const groundElev = this.terrainMesh?.getElevationAt(x, z) || 0;
    const geom = new THREE.PlaneGeometry(radius * 2.2, radius * 2.2);
    geom.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({
      map: this.scorchTexture,
      transparent: true,
      opacity: 0.88,
      depthWrite: false
    });
    const mesh = new THREE.Mesh(geom, mat);
    mesh.position.set(x, groundElev + 0.02, z);
    mesh.rotation.y = Math.random() * Math.PI * 2;
    this.scene.add(mesh);

    this.groundScars.push({
      mesh,
      createdAt: performance.now(),
      maxLifetime: 45000
    });

    if (this.groundScars.length > 100) {
      const oldest = this.groundScars.shift();
      if (oldest) this.scene.remove(oldest.mesh);
    }
  }

  public spawnBattlefieldRemains(x: number, z: number, unitType?: UnitType): void {
    const groundElev = this.terrainMesh?.getElevationAt(x, z) || 0;
    const group = new THREE.Group();
    group.position.set(x, groundElev + 0.015, z);
    group.rotation.y = Math.random() * Math.PI * 2;

    const stainGeom = new THREE.CircleGeometry(0.48, 12);
    stainGeom.rotateX(-Math.PI / 2);
    const stainMat = new THREE.MeshBasicMaterial({
      color: 0x220c0c,
      transparent: true,
      opacity: 0.65,
      depthWrite: false
    });
    const stainMesh = new THREE.Mesh(stainGeom, stainMat);
    group.add(stainMesh);

    const boneMat = new THREE.MeshStandardMaterial({
      color: 0xd8d4cb,
      roughness: 0.9,
      metalness: 0.1
    });

    const spineGeom = new THREE.CylinderGeometry(0.04, 0.04, 0.45, 6);
    spineGeom.rotateZ(Math.PI / 2);
    const spine = new THREE.Mesh(spineGeom, boneMat);
    spine.position.set(0, 0.04, 0);
    group.add(spine);

    for (let r = -2; r <= 2; r++) {
      const ribGeom = new THREE.TorusGeometry(0.09, 0.02, 4, 8, Math.PI);
      ribGeom.rotateX(Math.PI / 2);
      const rib = new THREE.Mesh(ribGeom, boneMat);
      rib.position.set(r * 0.07, 0.05, 0);
      group.add(rib);
    }

    const skullGeom = new THREE.BoxGeometry(0.12, 0.11, 0.14);
    const skull = new THREE.Mesh(skullGeom, boneMat);
    skull.position.set(0.3, 0.06, 0);
    group.add(skull);

    const weaponMat = new THREE.MeshStandardMaterial({
      color: 0x475569,
      metalness: 0.8,
      roughness: 0.4
    });
    const shaftMat = new THREE.MeshStandardMaterial({
      color: 0x78350f,
      roughness: 0.9
    });

    if (unitType === 'spearman') {
      const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.02, 0.7, 5), shaftMat);
      shaft.rotateZ(Math.PI / 2 - 0.2);
      shaft.position.set(-0.1, 0.03, 0.22);
      group.add(shaft);
      const tip = new THREE.Mesh(new THREE.ConeGeometry(0.04, 0.14, 4), weaponMat);
      tip.rotateZ(-Math.PI / 2);
      tip.position.set(0.28, 0.03, 0.26);
      group.add(tip);
    } else {
      const blade = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.02, 0.06), weaponMat);
      blade.position.set(-0.05, 0.03, 0.22);
      group.add(blade);
      const crossguard = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.03, 0.14), weaponMat);
      crossguard.position.set(0.14, 0.03, 0.22);
      group.add(crossguard);
    }

    this.scene.add(group);
    this.battlefieldRemains.push({
      group,
      createdAt: performance.now(),
      maxLifetime: 60000,
      baseElevation: groundElev
    });

    if (this.battlefieldRemains.length > 80) {
      const oldest = this.battlefieldRemains.shift();
      if (oldest) this.scene.remove(oldest.group);
    }
  }

  // Structural collapse simulation: tumbling masonry blocks, shattered beams, and billowing dust clouds
  public spawnBuildingDestruction(
    x: number,
    z: number,
    width: number,
    height: number,
    buildingType: string
  ): void {
    const groundElev = this.terrainMesh?.getElevationAt(x, z) || 0;
    const size = Math.max(width, height);

    // 1. Blackened scorch foundation crater
    this.spawnGroundScorch(x, z, size * 0.85);

    // 2. Shockwave blast & fiery collapse explosion
    this.spawnExplosion(new THREE.Vector3(x, groundElev + 1.2, z), 0xf97316, size * 1.15);

    // 3. Volumetric Billowing Mortar & Masonry Dust Clouds
    const dustCount = Math.min(18, Math.max(8, Math.round(size * 4)));
    const dustGeom = new THREE.DodecahedronGeometry(0.55, 0);
    const dustColors = [0xa8a29e, 0x78716c, 0xd6d3d1, 0x57534e];

    for (let i = 0; i < dustCount; i++) {
      const dustMat = new THREE.MeshBasicMaterial({
        color: dustColors[i % dustColors.length],
        transparent: true,
        opacity: 0.82,
        depthWrite: false
      });
      const dust = new THREE.Mesh(dustGeom, dustMat);
      const angle = (i / dustCount) * Math.PI * 2 + Math.random() * 0.5;
      const dist = Math.random() * size * 0.45;
      const startX = x + Math.cos(angle) * dist;
      const startZ = z + Math.sin(angle) * dist;
      const startY = groundElev + Math.random() * 0.8 + 0.3;
      dust.position.set(startX, startY, startZ);
      this.scene.add(dust);

      const expandRate = 1.4 + Math.random() * 1.2;
      const riseSpeed = 0.6 + Math.random() * 0.7;
      const duration = 1600 + Math.random() * 600;

      this.visualEffects.push({
        mesh: dust,
        createdAt: performance.now(),
        duration,
        update: (t) => {
          const s = 0.6 + t * expandRate * size * 0.7;
          dust.scale.set(s, s, s);
          dust.position.y = startY + t * riseSpeed;
          dustMat.opacity = Math.max(0, 0.82 * (1.0 - t * t));
        }
      });
    }

    // 4. Structural Collapse Masonry Blocks & Timber Debris Group
    const debrisGroup = new THREE.Group();
    debrisGroup.position.set(x, groundElev, z);

    const stoneMat = new THREE.MeshStandardMaterial({ color: 0x64748b, roughness: 0.9 });
    const darkStoneMat = new THREE.MeshStandardMaterial({ color: 0x475569, roughness: 0.95 });
    const woodMat = new THREE.MeshStandardMaterial({ color: 0x5c4033, roughness: 0.85 });
    const tileMat = new THREE.MeshStandardMaterial({ color: 0xb45309, roughness: 0.8 });

    const debrisPieces: {
      mesh: THREE.Mesh;
      vel: THREE.Vector3;
      rotVel: THREE.Vector3;
      groundY: number;
      settled: boolean;
    }[] = [];

    const pieceCount = Math.min(24, Math.max(12, Math.round(size * 5)));
    for (let i = 0; i < pieceCount; i++) {
      let geom: THREE.BufferGeometry;
      let mat: THREE.Material;
      const pieceKind = i % 3;

      if (pieceKind === 0) {
        // Ashlar masonry stone block
        const bw = 0.3 + Math.random() * 0.25;
        const bh = 0.2 + Math.random() * 0.2;
        const bd = 0.3 + Math.random() * 0.3;
        geom = new THREE.BoxGeometry(bw, bh, bd);
        mat = i % 2 === 0 ? stoneMat : darkStoneMat;
      } else if (pieceKind === 1) {
        // Shattered timber rafter / beam
        const bw = 0.12 + Math.random() * 0.08;
        const bl = 0.7 + Math.random() * 0.8;
        geom = new THREE.BoxGeometry(bw, bw, bl);
        mat = woodMat;
      } else {
        // Slate or terracotta roof tile chunk
        geom = new THREE.BoxGeometry(0.32, 0.08, 0.32);
        mat = tileMat;
      }

      const mesh = new THREE.Mesh(geom, mat);
      const px = (Math.random() - 0.5) * (width * 0.8);
      const pz = (Math.random() - 0.5) * (height * 0.8);
      const py = Math.random() * 1.8 + 0.6;
      mesh.position.set(px, py, pz);

      mesh.castShadow = true;
      mesh.receiveShadow = true;
      debrisGroup.add(mesh);

      debrisPieces.push({
        mesh,
        vel: new THREE.Vector3(
          (Math.random() - 0.5) * 4.2,
          Math.random() * 3.5 + 1.8,
          (Math.random() - 0.5) * 4.2
        ),
        rotVel: new THREE.Vector3(
          (Math.random() - 0.5) * 12,
          (Math.random() - 0.5) * 12,
          (Math.random() - 0.5) * 12
        ),
        groundY: 0.08 + Math.random() * 0.08,
        settled: false
      });
    }

    this.scene.add(debrisGroup);

    // Debris tumbling physics update
    const physicsDuration = 1400;
    this.visualEffects.push({
      mesh: debrisGroup,
      createdAt: performance.now(),
      duration: physicsDuration,
      update: (t) => {
        const dtStep = 0.016;
        for (let j = 0; j < debrisPieces.length; j++) {
          const p = debrisPieces[j];
          if (p.settled) continue;

          p.vel.y -= 16.0 * dtStep; // gravity
          p.mesh.position.addScaledVector(p.vel, dtStep);
          p.mesh.rotation.x += p.rotVel.x * dtStep;
          p.mesh.rotation.y += p.rotVel.y * dtStep;
          p.mesh.rotation.z += p.rotVel.z * dtStep;

          if (p.mesh.position.y <= p.groundY) {
            p.mesh.position.y = p.groundY;
            p.vel.set(0, 0, 0);
            p.rotVel.set(0, 0, 0);
            p.settled = true;
          }
        }
      }
    });

    // Register settled ruins as persistent battlefield remains (sink & fade over 45s)
    this.battlefieldRemains.push({
      group: debrisGroup,
      createdAt: performance.now(),
      maxLifetime: 45000,
      baseElevation: groundElev
    });

    if (this.battlefieldRemains.length > 80) {
      const oldest = this.battlefieldRemains.shift();
      if (oldest) this.scene.remove(oldest.group);
    }
  }

  private removeSelectionRing(id: string): void {
    const ring = this.selectionRings.get(id);
    if (ring) {
      this.scene.remove(ring);
      this.selectionRings.delete(id);
    }
  }

  private updateHealthBar(id: string, pos: THREE.Vector3, hp: number, maxHp: number, heightOffset: number): void {
    if (hp >= maxHp) {
      this.removeHealthBar(id);
      return;
    }

    let sprite = this.healthBars.get(id);
    if (!sprite) {
      const canvas = document.createElement('canvas');
      canvas.width = 64;
      canvas.height = 8;
      const texture = new THREE.CanvasTexture(canvas);
      const mat = new THREE.SpriteMaterial({ map: texture, depthTest: false });
      sprite = new THREE.Sprite(mat);
      sprite.scale.set(1.5, 0.2, 1);
      this.scene.add(sprite);
      this.healthBars.set(id, sprite);
    }

    sprite.position.set(pos.x, pos.y + heightOffset, pos.z);

    const lastHp = this.healthBarLastHp.get(id);
    if (lastHp === hp) {
      return; // Health hasn't changed; avoid expensive canvas redraw and WebGL texture upload
    }
    this.healthBarLastHp.set(id, hp);

    const canvas = (sprite.material.map as THREE.CanvasTexture).image as HTMLCanvasElement;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#090d16';
    ctx.fillRect(0, 0, 64, 8);

    const pct = Math.max(0, Math.min(1, hp / maxHp));
    ctx.fillStyle = pct > 0.5 ? '#22c55e' : pct > 0.25 ? '#eab308' : '#ef4444';
    ctx.fillRect(1, 1, Math.floor(62 * pct), 6);

    (sprite.material.map as THREE.CanvasTexture).needsUpdate = true;
  }

  private removeHealthBar(id: string): void {
    const sprite = this.healthBars.get(id);
    if (sprite) {
      this.scene.remove(sprite);
      this.healthBars.delete(id);
    }
    this.healthBarLastHp.delete(id);
  }

  private updateBuildingStatusBar(
    bldg: BuildingData,
    pos: THREE.Vector3,
    activeWorkers: number,
    isSelected: boolean
  ): void {
    const def = BUILDING_DEFINITIONS[bldg.type];

    // In Age of Empires, overhead progress indicators appear ONLY during active construction, active recruitment/research, or damage
    const isUnderConstruction = !bldg.isConstructed;
    const hasQueue = bldg.productionQueue && bldg.productionQueue.length > 0;
    const isDamaged = bldg.hp < bldg.maxHp;

    const shouldShow = isUnderConstruction || hasQueue || isDamaged;

    if (!shouldShow) {
      this.removeBuildingStatusBar(bldg.id);
      return;
    }

    let sprite = this.buildingStatusBars.get(bldg.id);
    if (!sprite) {
      const canvas = document.createElement('canvas');
      canvas.width = 180;
      canvas.height = 46;
      const texture = new THREE.CanvasTexture(canvas);
      texture.minFilter = THREE.LinearFilter;
      const mat = new THREE.SpriteMaterial({ map: texture, depthTest: false });
      sprite = new THREE.Sprite(mat);
      sprite.scale.set(3.4, 0.87, 1);
      this.scene.add(sprite);
      this.buildingStatusBars.set(bldg.id, sprite);
    }

    const heightOffset = bldg.type === 'town_centre' ? 4.6 : (bldg.type === 'fort' || bldg.type === 'watchtower') ? 4.2 : (bldg.type === 'farm') ? 2.2 : 3.5;
    sprite.position.set(pos.x, pos.y + heightOffset, pos.z);

    // Throttle canvas texture re-draws (10 FPS or on state change)
    const now = performance.now();
    const lastTime = this.buildingStatusLastTime.get(bldg.id) || 0;
    const queueProgress = bldg.productionQueue && bldg.productionQueue.length > 0
      ? `${bldg.productionQueue[0].itemType}_${Math.floor(bldg.productionQueue[0].progress)}_${bldg.productionQueue.length}`
      : 'none';
    const stateKey = `${Math.floor(bldg.constructionProgress)}_${queueProgress}_${activeWorkers}_${Math.floor(bldg.hp)}_${isSelected}`;
    const lastState = this.buildingStatusLastState.get(bldg.id);

    if (lastState === stateKey && now - lastTime < 100) {
      return;
    }
    this.buildingStatusLastTime.set(bldg.id, now);
    this.buildingStatusLastState.set(bldg.id, stateKey);

    const canvas = (sprite.material.map as THREE.CanvasTexture).image as HTMLCanvasElement;
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, 180, 46);

    // 1. Aged Deckled Parchment Card Background (AoE theme)
    const cardGrad = ctx.createLinearGradient(0, 0, 0, 46);
    cardGrad.addColorStop(0, '#fffbf0');
    cardGrad.addColorStop(0.5, '#edd8a8');
    cardGrad.addColorStop(1, '#d8b975');
    ctx.fillStyle = cardGrad;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(0, 0, 180, 46, 5);
    else ctx.rect(0, 0, 180, 46);
    ctx.fill();

    // 2. Antique Gilded Bronze Outer Border
    ctx.lineWidth = isSelected ? 2.5 : 1.8;
    ctx.strokeStyle = isSelected ? '#b45309' : '#8c6a34';
    ctx.stroke();

    // 3. Four Iron Corner Rivets
    const rivets = [[5, 5], [175, 5], [5, 41], [175, 41]];
    rivets.forEach(([rx, ry]) => {
      ctx.fillStyle = '#334155';
      ctx.beginPath();
      ctx.arc(rx, ry, 2, 0, Math.PI * 2);
      ctx.fill();
    });

    // Determine state, title, progress fill, and colors
    let stateLabel = '';
    let percentText = '';
    let fillGradStart = '#b91c1c';
    let fillGradEnd = '#6b0e0e';
    let progress = 0;

    if (isUnderConstruction) {
      stateLabel = '🔨 RAISING STRUCTURE';
      progress = Math.min(1.0, Math.max(0, bldg.constructionProgress / 100));
      percentText = `${Math.floor(bldg.constructionProgress)}%`;
      fillGradStart = '#d97706';
      fillGradEnd = '#92400e';
    } else if (hasQueue) {
      const item = bldg.productionQueue[0];
      const isTech = item.category === 'tech';
      const isAge = item.category === 'age';
      const itemName = item.itemType.replace(/_/g, ' ').toUpperCase();
      const countSuffix = bldg.productionQueue.length > 1 ? ` (+${bldg.productionQueue.length - 1})` : '';
      stateLabel = isAge ? `🏛️ ${itemName}${countSuffix}` : isTech ? `🔬 ${itemName}${countSuffix}` : `⚜️ ${itemName}${countSuffix}`;
      progress = Math.min(1.0, Math.max(0, item.progress / 100));
      percentText = `${Math.floor(item.progress)}%`;
      fillGradStart = isTech ? '#6366f1' : isAge ? '#d97706' : '#0284c7';
      fillGradEnd = isTech ? '#4338ca' : isAge ? '#92400e' : '#0369a1';
    } else if (isDamaged) {
      stateLabel = '🛡️ FORTIFICATION INTEGRITY';
      progress = Math.min(1.0, Math.max(0, bldg.hp / bldg.maxHp));
      percentText = `${Math.ceil(bldg.hp)}/${bldg.maxHp}`;
      fillGradStart = progress > 0.5 ? '#15803d' : progress > 0.25 ? '#ca8a04' : '#b91c1c';
      fillGradEnd = progress > 0.5 ? '#14532d' : progress > 0.25 ? '#854d0e' : '#7f1d1d';
    }

    // 4. Header Label Text (Classical Roman Serif Typography)
    ctx.font = '800 10.5px "Cinzel", Georgia, serif';
    ctx.fillStyle = '#381c08'; // Deep antique walnut
    ctx.fillText(stateLabel, 10, 16);

    // 5. Percent / Status Badge Text
    ctx.font = '800 10.5px "Cinzel", Georgia, serif';
    ctx.fillStyle = '#854d0e';
    const textWidth = ctx.measureText(percentText).width;
    ctx.fillText(percentText, 170 - textWidth, 16);

    // 6. Main Progress Bar Trough (Carved dark walnut wood)
    const barY = 22;
    const barH = 14;
    const barW = 158;

    ctx.fillStyle = '#261307';
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(11, barY, barW, barH, 3);
    else ctx.rect(11, barY, barW, barH);
    ctx.fill();

    // Trough Bronze Border
    ctx.lineWidth = 1;
    ctx.strokeStyle = '#8c6a34';
    ctx.stroke();

    // 7. Progress Bar Fill (Royal Crimson / Amber Gold)
    const fillW = Math.max(2, Math.floor(barW * progress));
    const fillGrad = ctx.createLinearGradient(11, barY, 11, barY + barH);
    fillGrad.addColorStop(0, fillGradStart);
    fillGrad.addColorStop(1, fillGradEnd);
    ctx.fillStyle = fillGrad;

    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(11, barY, fillW, barH, 3);
    else ctx.rect(11, barY, fillW, barH);
    ctx.fill();

    // Beveled gold top highlight lip on progress bar
    ctx.fillStyle = 'rgba(254, 240, 138, 0.45)';
    ctx.fillRect(11, barY, fillW, 2);

    (sprite.material.map as THREE.CanvasTexture).needsUpdate = true;
  }

  private removeBuildingStatusBar(id: string): void {
    const sprite = this.buildingStatusBars.get(id);
    if (sprite) {
      this.scene.remove(sprite);
      this.buildingStatusBars.delete(id);
    }
    this.buildingStatusLastState.delete(id);
    this.buildingStatusLastTime.delete(id);
  }


  private getNamedPart(group: THREE.Group, name: string): THREE.Object3D | null {
    let cache: Map<string, THREE.Object3D> = group.userData.partsCache;
    if (!cache) {
      cache = new Map<string, THREE.Object3D>();
      group.traverse(child => {
        if (child.name) cache.set(child.name, child);
      });
      group.userData.partsCache = cache;
    }
    return cache.get(name) || null;
  }

  private getOrCreateUnitAnimState(
    group: THREE.Group,
    unit: UnitData,
    nowPerf: number,
    isVisible: boolean = true
  ): UnitAnimState {
    let anim: UnitAnimState | undefined = group.userData.anim;
    if (!anim) {
      const h = hashUnitId(unit.id);
      const restPoses = new Map<string, PartRestPose>();
      // Snapshot initial factory rest poses once before any animation mutates transforms
      group.traverse(child => {
        if (child.name && !restPoses.has(child.name)) {
          restPoses.set(child.name, {
            px: child.position.x,
            py: child.position.y,
            pz: child.position.z,
            rx: child.rotation.x,
            ry: child.rotation.y,
            rz: child.rotation.z
          });
        }
      });

      anim = {
        lastSimX: unit.x,
        lastSimZ: unit.y,
        lastSimChangeAt: nowPerf,
        simIntervalMs: 60,
        simVelX: 0,
        simVelZ: 0,
        simSpeed: 0,
        smoothedSpeed: 0,
        frameDistMoved: 0,
        frameSpeed: 0,
        lastMeshX: group.position.x,
        lastMeshZ: group.position.z,
        hasFacingInit: unit.facingAngle !== undefined,
        wasVisible: isVisible,

        phaseOffset: h * Math.PI * 2,
        rateScale: 0.94 + h * 0.12,
        walkCycle: h * Math.PI * 2,
        wheelAngle: 0,
        walkBlend: 0,
        attackBlend: 0,
        workBlend: 0,
        attackPhase: 0,
        workPhase: h,
        lastAttackHitAt: -10000,
        hitPulse: 0,
        isMovingLatched: false,
        wasAttacking: false,
        restPoses
      };
      group.userData.anim = anim;
    }
    return anim;
  }

  private getPartRest(anim: UnitAnimState, name: string, fallback: PartRestPose): PartRestPose {
    return anim.restPoses.get(name) || fallback;
  }

  private animateUnitActions(
    unit: UnitData,
    group: THREE.Group,
    anim: UnitAnimState,
    now: number,
    dt: number,
    units: UnitData[],
    buildings: BuildingData[],
    entityPosMap?: Map<string, EntityLookupEntry>
  ): void {
    // Decay impact impulse even for units outside camera culling
    if (anim.hitPulse > 0) {
      anim.hitPulse = Math.max(0, anim.hitPulse - dt * 4.2);
    }

    // Skip heavy articulated skeletal math for units outside camera viewpoint
    const camTarget = this.cameraController?.target;
    if (camTarget) {
      const dCamSq = (group.position.x - camTarget.x) ** 2 + (group.position.z - camTarget.z) ** 2;
      if (dCamSq > 70 * 70) return;
    } else if (this.camera.position.distanceTo(group.position) > 130) {
      return;
    }

    const time = now * 0.001;
    const udef = UNIT_DEFINITIONS[unit.type];
    const attackPeriod = Math.max(0.75, udef?.attackCooldown ?? 1.25);

    // Hysteresis movement latch eliminates flickering when speed oscillates between snapshots
    const isNavigating = unit.state === 'moving' || unit.state === 'returning_resources';
    const hasMotion = isNavigating && anim.simSpeed > 0.08;
    if (anim.isMovingLatched) {
      if (!hasMotion && anim.smoothedSpeed < 0.14) anim.isMovingLatched = false;
    } else {
      if (hasMotion || anim.smoothedSpeed > 0.28) anim.isMovingLatched = true;
    }
    const isMoving = anim.isMovingLatched && unit.state !== 'dead';

    // Exact perimeter-aware combat range check (fixes melee units failing to swing at large buildings!)
    let inRangeOfTarget = false;
    if (unit.targetEntityId) {
      const targetPos = entityPosMap
        ? entityPosMap.get(unit.targetEntityId)
        : this.findEntityPosition(unit.targetEntityId, units, buildings);
      if (targetPos) {
        let tx = targetPos.x;
        let tz = targetPos.z;
        const bounds = targetPos as EntityLookupEntry;
        if (bounds.minX !== undefined && bounds.maxX !== undefined && bounds.minZ !== undefined && bounds.maxZ !== undefined) {
          tx = Math.max(bounds.minX, Math.min(bounds.maxX, group.position.x));
          tz = Math.max(bounds.minZ, Math.min(bounds.maxZ, group.position.z));
        }
        const d = Math.hypot(tx - group.position.x, tz - group.position.z);
        const maxRange = (udef?.attackRange ?? 1.2) + 1.25;
        inRangeOfTarget = d <= maxRange;
      }
    }

    const recentHit = now - anim.lastAttackHitAt < (unit.state === 'attacking' ? Math.max(420, attackPeriod * 950) : 320);
    const isBusyNonCombat =
      unit.state === 'moving' ||
      unit.state === 'returning_resources' ||
      unit.state === 'gathering' ||
      unit.state === 'building' ||
      unit.state === 'repairing';
    const isAttacking =
      unit.state !== 'dead' &&
      !isMoving &&
      ((unit.state === 'attacking' && (inRangeOfTarget || recentHit || anim.simSpeed < 0.08)) ||
        (recentHit && !isBusyNonCombat));

    // Smoothly track continuous blend weights and phase accumulators
    anim.walkBlend = damp(anim.walkBlend, isMoving ? 1 : 0, isMoving ? 12 : 9, dt);
    anim.attackBlend = damp(anim.attackBlend, isAttacking ? 1 : 0, isAttacking ? 14 : 9, dt);
    const isWorking = !isMoving && (unit.state === 'gathering' || unit.state === 'building' || unit.state === 'repairing');
    anim.workBlend = damp(anim.workBlend, isWorking ? 1 : 0, isWorking ? 12 : 9, dt);

    if (isAttacking) {
      if (!anim.wasAttacking && anim.attackBlend < 0.2) {
        anim.attackPhase = 0; // Start cleanly at windup rather than popping mid-swing
      }
      anim.attackPhase = (anim.attackPhase + (dt / attackPeriod) * anim.rateScale) % 1.0;
    }
    anim.wasAttacking = isAttacking;

    // Advance velocity-matched locomotion cycle
    if (anim.walkBlend > 0.015) {
      const baseRate = unit.type === 'cavalry' || unit.type === 'scout'
        ? Math.min(13.5, Math.max(7.2, anim.smoothedSpeed * 2.45))
        : unit.type === 'trade_cart'
          ? Math.min(10.5, Math.max(5.5, anim.smoothedSpeed * 2.5))
          : Math.min(10.5, Math.max(5.4, anim.smoothedSpeed * 2.65));
      anim.walkCycle += baseRate * anim.rateScale * dt;
    }

    // Named articulated pivots
    const lLeg = this.getNamedPart(group, 'left_leg');
    const rLeg = this.getNamedPart(group, 'right_leg');
    const lShin = this.getNamedPart(group, 'left_leg_shin');
    const rShin = this.getNamedPart(group, 'right_leg_shin');
    const lArm = this.getNamedPart(group, 'left_arm');
    const rArm = this.getNamedPart(group, 'right_arm');
    const torso = this.getNamedPart(group, 'unit_torso');

    const isHumanoid =
      unit.type !== 'cavalry' &&
      unit.type !== 'scout' &&
      unit.type !== 'siege_unit' &&
      unit.type !== 'dragon' &&
      unit.type !== 'trade_cart';

    // Target pose registers for unified smooth damping (prevents conflicting multi-writes)
    const lLegRest = this.getPartRest(anim, 'left_leg', { px: 0, py: 0, pz: 0, rx: 0, ry: 0, rz: 0 });
    const rLegRest = this.getPartRest(anim, 'right_leg', { px: 0, py: 0, pz: 0, rx: 0, ry: 0, rz: 0 });
    const lShinRest = this.getPartRest(anim, 'left_leg_shin', { px: 0, py: 0, pz: 0, rx: 0, ry: 0, rz: 0 });
    const rShinRest = this.getPartRest(anim, 'right_leg_shin', { px: 0, py: 0, pz: 0, rx: 0, ry: 0, rz: 0 });
    const lArmRest = this.getPartRest(anim, 'left_arm', { px: 0, py: 0, pz: 0, rx: 0, ry: 0, rz: 0 });
    const torsoRest = this.getPartRest(anim, 'unit_torso', { px: 0, py: 0.44, pz: 0, rx: 0, ry: 0, rz: 0 });

    const wb = anim.walkBlend;
    const cycle = anim.walkCycle;
    const strideL = Math.sin(cycle);
    const strideR = Math.sin(cycle + Math.PI);
    const breath = Math.sin(time * 2.1 + anim.phaseOffset);

    let lLegTargetRX = lLegRest.rx + strideL * 0.62 * wb;
    let rLegTargetRX = rLegRest.rx + strideR * 0.62 * wb;
    let lShinTargetRX = lShinRest.rx + Math.max(0, -strideL) * 0.85 * wb;
    let rShinTargetRX = rShinRest.rx + Math.max(0, -strideR) * 0.85 * wb;
    const lArmSwingScale = unit.type === 'spearman' ? 0.16 : 0.48;
    const lArmTargetRX = lArmRest.rx - strideL * lArmSwingScale * wb;
    const lArmTargetRZ = lArmRest.rz + Math.sin(cycle) * (unit.type === 'spearman' ? 0.02 : 0.06) * wb;

    let torsoTargetPY = torsoRest.py + breath * 0.011 * (1 - wb) + Math.abs(Math.sin(cycle)) * 0.032 * wb;
    let torsoTargetPZ = torsoRest.pz;
    let torsoTargetRX = torsoRest.rx + 0.07 * wb;
    let torsoTargetRY = torsoRest.ry - strideL * 0.10 * wb;
    let torsoTargetRZ = torsoRest.rz + Math.cos(cycle) * 0.028 * wb;
    let torsoLambda = 13;

    switch (unit.type) {
      case 'worker': {
        const toolPivot = this.getNamedPart(group, 'tool_pivot');
        if (!toolPivot) break;
        const rArmRest = this.getPartRest(anim, 'right_arm', { px: 0.18, py: 0.18, pz: 0, rx: 0, ry: 0, rz: 0 });
        const toolRest = this.getPartRest(anim, 'tool_pivot', { px: 0, py: -0.15, pz: 0.01, rx: 0, ry: 0, rz: 0 });

        const resType = (unit as any).carriedResourceType || 'wood';
        const isWoodTask = unit.state === 'gathering' && resType === 'wood';
        const isFarmTask = unit.state === 'gathering' && resType === 'food';
        const isBuildTask = unit.state === 'building' || unit.state === 'repairing';

        let rArmRX = rArmRest.rx + strideL * 0.35 * wb;
        let rArmRY = rArmRest.ry;
        let rArmRZ = rArmRest.rz - 0.08 * (1 - wb) - 0.10 * wb;
        let toolRX = toolRest.rx + strideL * 0.12 * wb;
        let rArmLambda = 12;

        if (wb > 0.1 && (unit.carriedResourceAmount || 0) > 0) {
          torsoTargetRX += 0.09 * wb;
        }

        if (isWorking) {
          if (isWoodTask) {
            anim.workPhase = (anim.workPhase + dt * 1.15 * anim.rateScale) % 1.0;
            const p = anim.workPhase;
            let swing = 0;
            if (p < 0.46) {
              swing = -smoothstep(p / 0.46);
            } else if (p < 0.64) {
              swing = -1 + easeOutCubic((p - 0.46) / 0.18) * 1.85;
              rArmLambda = 20;
            } else {
              swing = 0.85 * (1 - smoothstep((p - 0.64) / 0.36));
            }
            rArmRX = rArmRest.rx + swing * 1.25;
            toolRX = toolRest.rx + swing * 0.65;
            torsoTargetRX = torsoRest.rx + swing * 0.18;
            torsoTargetPY = torsoRest.py - swing * 0.028;
          } else if (isFarmTask) {
            anim.workPhase = (anim.workPhase + dt * 1.1 * anim.rateScale) % 1.0;
            const reap = Math.sin(anim.workPhase * Math.PI * 2);
            rArmRX = rArmRest.rx + 0.35 + reap * 0.42;
            toolRX = toolRest.rx + reap * 0.28;
            torsoTargetPY = torsoRest.py - 0.04 + reap * 0.018;
            torsoTargetRX = torsoRest.rx + 0.30 + reap * 0.07;
          } else if (isBuildTask) {
            anim.workPhase = (anim.workPhase + dt * 1.75 * anim.rateScale) % 2.0;
            let hAngle = 0;
            if (anim.workPhase < 0.34) {
              hAngle = Math.sin((anim.workPhase / 0.34) * Math.PI) * 0.85;
            } else if (anim.workPhase > 0.46 && anim.workPhase < 0.80) {
              hAngle = Math.sin(((anim.workPhase - 0.46) / 0.34) * Math.PI) * 0.85;
            }
            rArmRX = rArmRest.rx + 0.22 + hAngle * 0.72;
            toolRX = toolRest.rx + hAngle * 0.75;
            torsoTargetPY = torsoRest.py - hAngle * 0.03;
            torsoTargetRX = torsoRest.rx + 0.08 + hAngle * 0.10;
            rArmLambda = 18;
          } else {
            // Gold / Stone Mining: smooth eased overhead pickaxe drive
            anim.workPhase = (anim.workPhase + dt * 1.25 * anim.rateScale) % 1.0;
            const p = anim.workPhase;
            let swing = 0;
            let twist = 0;
            if (p < 0.48) {
              const e = smoothstep(p / 0.48);
              swing = -e;
              twist = e;
            } else if (p < 0.66) {
              const e = easeOutCubic((p - 0.48) / 0.18);
              swing = -1 + e * 1.9;
              twist = 1 - e * 1.2;
              rArmLambda = 20;
            } else {
              const e = smoothstep((p - 0.66) / 0.34);
              swing = 0.9 * (1 - e);
              twist = -0.2 * (1 - e);
            }
            rArmRX = rArmRest.rx + swing * 1.32;
            rArmRY = rArmRest.ry + twist * 0.24;
            toolRX = toolRest.rx + swing * 0.72;
            torsoTargetRX = torsoRest.rx + swing * 0.22;
            torsoTargetRY = torsoRest.ry + twist * 0.18;
            torsoTargetPY = torsoRest.py - swing * 0.032;
          }
        } else if (isAttacking) {
          const p = anim.attackPhase;
          let swing = 0;
          if (p < 0.36) {
            swing = -smoothstep(p / 0.36);
          } else if (p < 0.56) {
            swing = -1 + easeOutCubic((p - 0.36) / 0.20) * 2.0;
            rArmLambda = 22;
          } else {
            swing = 1.0 - smoothstep((p - 0.56) / 0.44);
          }
          const punch = anim.hitPulse * 0.2;
          rArmRX = rArmRest.rx + swing * 1.1 + punch;
          toolRX = toolRest.rx + swing * 0.6 + punch * 0.6;
          torsoTargetRY = torsoRest.ry + swing * 0.22;
          torsoTargetPZ = torsoRest.pz + Math.max(0, swing) * 0.06;
        }

        if (rArm) {
          rArm.rotation.x = damp(rArm.rotation.x, rArmRX, rArmLambda, dt);
          rArm.rotation.y = damp(rArm.rotation.y, rArmRY, rArmLambda, dt);
          rArm.rotation.z = damp(rArm.rotation.z, rArmRZ, 12, dt);
        }
        toolPivot.rotation.x = damp(toolPivot.rotation.x, toolRX, rArmLambda, dt);
        break;
      }

      case 'basic_infantry': {
        const swordPivot = this.getNamedPart(group, 'sword_pivot');
        const shieldPivot = this.getNamedPart(group, 'shield_pivot');
        const swordRest = this.getPartRest(anim, 'sword_pivot', { px: 0.24, py: 0.48, pz: 0.12, rx: 0, ry: 0, rz: 0 });
        const shieldRest = this.getPartRest(anim, 'shield_pivot', { px: -0.25, py: 0.48, pz: 0.1, rx: 0, ry: 0, rz: 0 });

        let swordRX = swordRest.rx;
        let swordRY = swordRest.ry;
        let shieldPZ = shieldRest.pz;
        let shieldRY = shieldRest.ry;
        let wLambda = 13;

        if (isAttacking) {
          const p = anim.attackPhase;
          const punch = anim.hitPulse * 0.22;
          if (p < 0.34) {
            const e = smoothstep(p / 0.34);
            swordRX = swordRest.rx - e * 1.12;
            swordRY = swordRest.ry - e * 0.42;
            shieldPZ = shieldRest.pz + e * 0.09;
            shieldRY = shieldRest.ry + e * 0.32;
            torsoTargetRY = torsoRest.ry - e * 0.26;
            torsoTargetPZ = torsoRest.pz - e * 0.04;
          } else if (p < 0.56) {
            const e = easeOutCubic((p - 0.34) / 0.22);
            swordRX = swordRest.rx - 1.12 + e * 2.38 + punch;
            swordRY = swordRest.ry - 0.42 + e * 0.90;
            shieldPZ = shieldRest.pz + 0.09;
            shieldRY = shieldRest.ry + 0.32;
            torsoTargetRY = torsoRest.ry - 0.26 + e * 0.62;
            torsoTargetPZ = torsoRest.pz - 0.04 + e * 0.14 + punch * 0.2;
            lLegTargetRX = lLegRest.rx + e * 0.28;
            rLegTargetRX = rLegRest.rx - e * 0.28;
            wLambda = 24;
            torsoLambda = 20;
          } else {
            const e = smoothstep((p - 0.56) / 0.44);
            swordRX = swordRest.rx + 1.26 * (1 - e);
            swordRY = swordRest.ry + 0.48 * (1 - e);
            shieldPZ = shieldRest.pz + 0.09 * (1 - e);
            shieldRY = shieldRest.ry + 0.32 * (1 - e);
            torsoTargetRY = torsoRest.ry + 0.36 * (1 - e);
            torsoTargetPZ = torsoRest.pz + 0.10 * (1 - e);
            lLegTargetRX = lLegRest.rx + 0.28 * (1 - e);
            rLegTargetRX = rLegRest.rx - 0.28 * (1 - e);
          }
        } else if (isMoving) {
          swordRX = swordRest.rx + Math.sin(cycle) * 0.28 * wb;
          shieldPZ = shieldRest.pz + 0.03 * wb;
        }

        if (swordPivot) {
          swordPivot.rotation.x = damp(swordPivot.rotation.x, swordRX, wLambda, dt);
          swordPivot.rotation.y = damp(swordPivot.rotation.y, swordRY, wLambda, dt);
        }
        if (shieldPivot) {
          shieldPivot.position.x = damp(shieldPivot.position.x, shieldRest.px, 12, dt);
          shieldPivot.position.y = damp(shieldPivot.position.y, shieldRest.py, 12, dt);
          shieldPivot.position.z = damp(shieldPivot.position.z, shieldPZ, 12, dt);
          shieldPivot.rotation.y = damp(shieldPivot.rotation.y, shieldRY, 12, dt);
        }
        break;
      }

      case 'spearman': {
        const pikePivot = this.getNamedPart(group, 'pike_pivot');
        const pikeRest = this.getPartRest(anim, 'pike_pivot', { px: 0.24, py: 0.52, pz: 0.12, rx: 0, ry: 0, rz: 0 });

        let pikePZ = pikeRest.pz;
        let pikeRX = pikeRest.rx;
        let pLambda = 13;

        if (isAttacking) {
          const p = anim.attackPhase;
          const punch = anim.hitPulse * 0.18;
          if (p < 0.32) {
            const e = smoothstep(p / 0.32);
            pikePZ = pikeRest.pz - e * 0.24;
            pikeRX = pikeRest.rx + e * 0.12;
            torsoTargetPZ = torsoRest.pz - e * 0.08;
          } else if (p < 0.52) {
            const e = easeOutCubic((p - 0.32) / 0.20);
            pikePZ = pikeRest.pz - 0.24 + e * 0.92 + punch;
            pikeRX = pikeRest.rx + 0.12 - e * 0.08;
            torsoTargetPZ = torsoRest.pz - 0.08 + e * 0.24;
            lLegTargetRX = lLegRest.rx + e * 0.38;
            rLegTargetRX = rLegRest.rx - e * 0.38;
            pLambda = 24;
            torsoLambda = 20;
          } else {
            const e = smoothstep((p - 0.52) / 0.48);
            pikePZ = pikeRest.pz + 0.68 * (1 - e);
            pikeRX = pikeRest.rx + 0.04 * (1 - e);
            torsoTargetPZ = torsoRest.pz + 0.16 * (1 - e);
            lLegTargetRX = lLegRest.rx + 0.38 * (1 - e);
            rLegTargetRX = rLegRest.rx - 0.38 * (1 - e);
          }
        } else if (isMoving) {
          pikeRX = pikeRest.rx + (0.14 + Math.sin(cycle) * 0.08) * wb;
        }

        if (pikePivot) {
          pikePivot.position.x = damp(pikePivot.position.x, pikeRest.px, 12, dt);
          pikePivot.position.y = damp(pikePivot.position.y, pikeRest.py, 12, dt);
          pikePivot.position.z = damp(pikePivot.position.z, pikePZ, pLambda, dt);
          pikePivot.rotation.x = damp(pikePivot.rotation.x, pikeRX, pLambda, dt);
        }
        break;
      }

      case 'ranged_infantry': {
        const bowPivot = this.getNamedPart(group, 'bow_pivot');
        const bowRest = this.getPartRest(anim, 'bow_pivot', { px: 0.22, py: 0.48, pz: 0.18, rx: 0, ry: 0, rz: 0 });

        let bowPZ = bowRest.pz;
        let bowRX = bowRest.rx;
        let bLambda = 13;

        if (isAttacking) {
          const p = anim.attackPhase;
          const kick = anim.hitPulse * 0.12;
          if (p < 0.45) {
            const e = smoothstep(p / 0.45);
            bowPZ = bowRest.pz - e * 0.22;
            bowRX = bowRest.rx - e * 0.30;
            torsoTargetRY = torsoRest.ry + e * 0.42;
          } else if (p < 0.68) {
            const steadyTremor = Math.sin(time * 9 + anim.phaseOffset) * 0.008;
            bowPZ = bowRest.pz - 0.22 + steadyTremor;
            bowRX = bowRest.rx - 0.30;
            torsoTargetRY = torsoRest.ry + 0.42;
          } else if (p < 0.80) {
            const e = easeOutCubic((p - 0.68) / 0.12);
            bowPZ = bowRest.pz - 0.22 + e * 0.18 + kick;
            bowRX = bowRest.rx - 0.30 + e * 0.14;
            torsoTargetRY = torsoRest.ry + 0.42 - e * 0.18;
            bLambda = 24;
          } else {
            const e = smoothstep((p - 0.80) / 0.20);
            bowPZ = bowRest.pz - 0.04 * (1 - e);
            bowRX = bowRest.rx - 0.16 * (1 - e);
            torsoTargetRY = torsoRest.ry + 0.24 * (1 - e);
          }
        } else if (isMoving) {
          bowRX = bowRest.rx + Math.sin(cycle) * 0.15 * wb;
        }

        if (bowPivot) {
          bowPivot.position.x = damp(bowPivot.position.x, bowRest.px, 12, dt);
          bowPivot.position.y = damp(bowPivot.position.y, bowRest.py, 12, dt);
          bowPivot.position.z = damp(bowPivot.position.z, bowPZ, bLambda, dt);
          bowPivot.rotation.x = damp(bowPivot.rotation.x, bowRX, bLambda, dt);
        }
        break;
      }

      case 'cavalry':
      case 'scout': {
        const horse = this.getNamedPart(group, 'horse_body');
        const horseNeck = this.getNamedPart(group, 'horse_neck');
        const lancePivot = this.getNamedPart(group, 'lance_pivot');
        const legFL = this.getNamedPart(group, 'horse_leg_fl');
        const legFR = this.getNamedPart(group, 'horse_leg_fr');
        const legBL = this.getNamedPart(group, 'horse_leg_bl');
        const legBR = this.getNamedPart(group, 'horse_leg_br');

        const horseRest = this.getPartRest(anim, 'horse_body', { px: 0, py: 0.55, pz: 0, rx: 0, ry: 0, rz: 0 });
        const neckRest = this.getPartRest(anim, 'horse_neck', { px: 0, py: 0.12, pz: 0.42, rx: 0, ry: 0, rz: 0 });
        const lanceRest = this.getPartRest(anim, 'lance_pivot', {
          px: unit.type === 'cavalry' ? 0.28 : 0.24,
          py: unit.type === 'cavalry' ? 0.98 : 0.88,
          pz: 0.1,
          rx: -0.32,
          ry: 0,
          rz: 0
        });

        let horsePY = horseRest.py;
        let horseRX = horseRest.rx;
        let neckRX = neckRest.rx + breath * 0.03;
        let lancePZ = lanceRest.pz;
        let lanceRX = lanceRest.rx;
        let flRX = 0, frRX = 0, blRX = 0, brRX = 0;
        let cLambda = 12;

        if (isAttacking) {
          const p = anim.attackPhase;
          const punch = anim.hitPulse * 0.22;
          let lunge = 0;
          if (p < 0.35) {
            lunge = -smoothstep(p / 0.35) * 0.45;
          } else if (p < 0.58) {
            lunge = -0.45 + easeOutCubic((p - 0.35) / 0.23) * 1.45;
            cLambda = 22;
          } else {
            lunge = 1.0 * (1 - smoothstep((p - 0.58) / 0.42));
          }
          horseRX = horseRest.rx - Math.max(0, -lunge * 0.36) + Math.max(0, lunge) * 0.08;
          horsePY = horseRest.py + Math.max(0, -lunge * 0.22) + Math.max(0, lunge) * 0.05;
          neckRX = neckRest.rx - 0.12 - lunge * 0.08;
          lancePZ = lanceRest.pz + 0.18 + lunge * 0.32 + punch * 0.3;
          lanceRX = lanceRest.rx + 0.26 + lunge * 0.08;
          flRX = 0.28 + lunge * 0.22;
          frRX = 0.18 - lunge * 0.14;
          blRX = -0.20 - lunge * 0.10;
          brRX = -0.20 - lunge * 0.10;
        } else if (wb > 0.01) {
          // Authentic 4-beat equine gallop cadence driven by real movement speed
          const g = anim.walkCycle;
          const isCharging = unit.state === 'attacking';
          blRX = Math.sin(g) * 0.62 * wb;
          brRX = Math.sin(g + 0.9) * 0.62 * wb;
          flRX = Math.sin(g + 2.1) * 0.66 * wb;
          frRX = Math.sin(g + 3.0) * 0.66 * wb;

          horsePY = horseRest.py + Math.abs(Math.sin(g)) * 0.075 * wb;
          horseRX = horseRest.rx + Math.sin(g) * 0.045 * wb;
          neckRX = neckRest.rx + Math.sin(g * 2) * 0.06 * wb + (isCharging ? 0.08 * wb : 0);
          lancePZ = lanceRest.pz + (isCharging ? 0.14 * wb : 0);
          lanceRX = lanceRest.rx + (isCharging ? 0.24 * wb : 0.07 * wb) + Math.sin(g) * 0.045 * wb;
        }

        if (horse) {
          horse.position.y = damp(horse.position.y, horsePY, cLambda, dt);
          horse.rotation.x = damp(horse.rotation.x, horseRX, cLambda, dt);
        }
        if (horseNeck) horseNeck.rotation.x = damp(horseNeck.rotation.x, neckRX, 12, dt);
        if (lancePivot) {
          lancePivot.position.x = damp(lancePivot.position.x, lanceRest.px, 12, dt);
          lancePivot.position.y = damp(lancePivot.position.y, lanceRest.py, 12, dt);
          lancePivot.position.z = damp(lancePivot.position.z, lancePZ, cLambda, dt);
          lancePivot.rotation.x = damp(lancePivot.rotation.x, lanceRX, cLambda, dt);
        }
        if (legFL) legFL.rotation.x = damp(legFL.rotation.x, flRX, 14, dt);
        if (legFR) legFR.rotation.x = damp(legFR.rotation.x, frRX, 14, dt);
        if (legBL) legBL.rotation.x = damp(legBL.rotation.x, blRX, 14, dt);
        if (legBR) legBR.rotation.x = damp(legBR.rotation.x, brRX, 14, dt);
        break;
      }

      case 'siege_unit': {
        const armPivot = this.getNamedPart(group, 'arm_pivot');
        const chassis = this.getNamedPart(group, 'siege_chassis');
        const wheelFL = this.getNamedPart(group, 'wheel_fl');
        const wheelFR = this.getNamedPart(group, 'wheel_fr');
        const wheelBL = this.getNamedPart(group, 'wheel_bl');
        const wheelBR = this.getNamedPart(group, 'wheel_br');

        const armRest = this.getPartRest(anim, 'arm_pivot', { px: 0, py: 0, pz: 0, rx: -Math.PI / 4.2, ry: 0, rz: 0 });
        const chassisRest = this.getPartRest(anim, 'siege_chassis', { px: 0, py: 0.32, pz: 0, rx: 0, ry: 0, rz: 0 });

        let armRX = armRest.rx;
        let chassisPY = chassisRest.py;
        let chassisPZ = chassisRest.pz;
        let chassisRX = chassisRest.rx;
        let sLambda = 10;

        if (isMoving) {
          // Proportional wheel rotation matching actual ground distance traveled
          const wheelDelta = Math.min(0.4, anim.frameDistMoved / 0.36);
          anim.wheelAngle += wheelDelta;
          [wheelFL, wheelFR, wheelBL, wheelBR].forEach(w => {
            if (w) w.rotation.x = anim.wheelAngle;
          });
          armRX = armRest.rx + Math.sin(anim.wheelAngle * 1.4) * 0.04;
          chassisPY = chassisRest.py + Math.abs(Math.sin(anim.wheelAngle * 2.0)) * 0.015;
        } else if (isAttacking) {
          // Synced to full bombard cooldown so the catapult winches back smoothly before each real launch
          const p = anim.attackPhase;
          const recoil = anim.hitPulse * 0.14;
          if (p < 0.62) {
            const e = smoothstep(p / 0.62);
            armRX = armRest.rx - e * 0.52;
            chassisPZ = chassisRest.pz - recoil;
          } else if (p < 0.74) {
            const e = easeOutCubic((p - 0.62) / 0.12);
            armRX = armRest.rx - 0.52 + e * 1.55;
            chassisPZ = chassisRest.pz - e * 0.18 - recoil * 0.5;
            chassisRX = chassisRest.rx - e * 0.08;
            anim.wheelAngle -= dt * 1.6;
            [wheelFL, wheelFR, wheelBL, wheelBR].forEach(w => {
              if (w) w.rotation.x = anim.wheelAngle;
            });
            sLambda = 24;
          } else {
            const e = smoothstep((p - 0.74) / 0.26);
            armRX = armRest.rx + 1.03 * (1 - e);
            chassisPZ = chassisRest.pz - 0.18 * (1 - e) - recoil * 0.3;
            chassisRX = chassisRest.rx - 0.08 * (1 - e);
          }
        } else if (anim.hitPulse > 0.01) {
          chassisPZ = chassisRest.pz - anim.hitPulse * 0.12;
          chassisRX = chassisRest.rx - anim.hitPulse * 0.05;
        }

        if (armPivot) armPivot.rotation.x = damp(armPivot.rotation.x, armRX, sLambda, dt);
        if (chassis) {
          chassis.position.y = damp(chassis.position.y, chassisPY, 12, dt);
          chassis.position.z = damp(chassis.position.z, chassisPZ, sLambda, dt);
          chassis.rotation.x = damp(chassis.rotation.x, chassisRX, sLambda, dt);
        }
        break;
      }

      case 'advanced_unit': {
        const halberdPivot = this.getNamedPart(group, 'halberd_pivot');
        const halberdRest = this.getPartRest(anim, 'halberd_pivot', { px: 0.28, py: 0.52, pz: 0.16, rx: 0, ry: 0, rz: 0 });

        let halberdPY = halberdRest.py;
        let halberdRX = halberdRest.rx;
        let hLambda = 13;

        if (isAttacking) {
          // Royal Guard Two-Handed Halberd Cleave anchored to TRUE rest coordinates (no torso/halberd teleport!)
          const p = anim.attackPhase;
          const punch = anim.hitPulse * 0.2;
          if (p < 0.40) {
            const e = smoothstep(p / 0.40);
            halberdRX = halberdRest.rx - e * 1.48;
            halberdPY = halberdRest.py + e * 0.16;
            torsoTargetRY = torsoRest.ry - e * 0.32;
            torsoTargetPY = torsoRest.py + e * 0.04;
            torsoTargetPZ = torsoRest.pz - e * 0.04;
          } else if (p < 0.60) {
            const e = easeOutCubic((p - 0.40) / 0.20);
            halberdRX = halberdRest.rx - 1.48 + e * 2.75 + punch;
            halberdPY = halberdRest.py + 0.16 - e * 0.24;
            torsoTargetRY = torsoRest.ry - 0.32 + e * 0.72;
            torsoTargetPY = torsoRest.py + 0.04 - e * 0.07;
            torsoTargetPZ = torsoRest.pz - 0.04 + e * 0.16 + punch * 0.2;
            lLegTargetRX = lLegRest.rx + e * 0.32;
            rLegTargetRX = rLegRest.rx - e * 0.32;
            hLambda = 24;
            torsoLambda = 20;
          } else {
            const e = smoothstep((p - 0.60) / 0.40);
            halberdRX = halberdRest.rx + 1.27 * (1 - e);
            halberdPY = halberdRest.py - 0.08 * (1 - e);
            torsoTargetRY = torsoRest.ry + 0.40 * (1 - e);
            torsoTargetPY = torsoRest.py - 0.03 * (1 - e);
            torsoTargetPZ = torsoRest.pz + 0.12 * (1 - e);
            lLegTargetRX = lLegRest.rx + 0.32 * (1 - e);
            rLegTargetRX = rLegRest.rx - 0.32 * (1 - e);
          }
        } else if (isMoving) {
          halberdRX = halberdRest.rx + Math.sin(cycle) * 0.24 * wb;
        }

        if (halberdPivot) {
          halberdPivot.position.x = damp(halberdPivot.position.x, halberdRest.px, 12, dt);
          halberdPivot.position.y = damp(halberdPivot.position.y, halberdPY, hLambda, dt);
          halberdPivot.position.z = damp(halberdPivot.position.z, halberdRest.pz, 12, dt);
          halberdPivot.rotation.x = damp(halberdPivot.rotation.x, halberdRX, hLambda, dt);
        }
        break;
      }

      case 'trade_cart': {
        const chassis = this.getNamedPart(group, 'siege_chassis');
        const wheelFL = this.getNamedPart(group, 'wheel_fl');
        const wheelFR = this.getNamedPart(group, 'wheel_fr');
        const horse = this.getNamedPart(group, 'horse_body');
        const horseNeck = this.getNamedPart(group, 'horse_neck');
        const legFL = this.getNamedPart(group, 'horse_leg_fl');
        const legFR = this.getNamedPart(group, 'horse_leg_fr');
        const legBL = this.getNamedPart(group, 'horse_leg_bl');
        const legBR = this.getNamedPart(group, 'horse_leg_br');

        const chassisRest = this.getPartRest(anim, 'siege_chassis', { px: 0, py: 0.42, pz: -0.25, rx: 0, ry: 0, rz: 0 });
        const horseRest = this.getPartRest(anim, 'horse_body', { px: 0, py: 0.55, pz: 0, rx: 0, ry: 0, rz: 0 });
        const neckRest = this.getPartRest(anim, 'horse_neck', { px: 0, py: 0.12, pz: 0.42, rx: 0, ry: 0, rz: 0 });

        if (isMoving) {
          anim.wheelAngle += Math.min(0.4, anim.frameDistMoved / 0.38);
          if (wheelFL) wheelFL.rotation.x = anim.wheelAngle;
          if (wheelFR) wheelFR.rotation.x = anim.wheelAngle;
        }
        if (chassis) {
          const rock = wb > 0.01 ? Math.sin(anim.wheelAngle * 2.0) * 0.014 * wb : 0;
          chassis.position.y = damp(chassis.position.y, chassisRest.py + Math.abs(rock), 12, dt);
          chassis.rotation.z = damp(chassis.rotation.z, rock * 1.2, 10, dt);
        }

        const g = anim.walkCycle;
        if (horse) {
          horse.position.y = damp(horse.position.y, horseRest.py + Math.abs(Math.sin(g)) * 0.045 * wb, 12, dt);
        }
        if (horseNeck) {
          horseNeck.rotation.x = damp(horseNeck.rotation.x, neckRest.rx + breath * 0.03 + Math.sin(g) * 0.05 * wb, 10, dt);
        }
        if (legFL) legFL.rotation.x = damp(legFL.rotation.x, Math.sin(g) * 0.45 * wb, 14, dt);
        if (legFR) legFR.rotation.x = damp(legFR.rotation.x, Math.sin(g + Math.PI) * 0.45 * wb, 14, dt);
        if (legBL) legBL.rotation.x = damp(legBL.rotation.x, Math.sin(g + Math.PI) * 0.45 * wb, 14, dt);
        if (legBR) legBR.rotation.x = damp(legBR.rotation.x, Math.sin(g) * 0.45 * wb, 14, dt);
        break;
      }

      case 'dragon': {
        const leftWing = this.getNamedPart(group, 'left_wing');
        const rightWing = this.getNamedPart(group, 'right_wing');
        const dragonJaw = this.getNamedPart(group, 'dragon_jaw');
        const dragonNeck = this.getNamedPart(group, 'dragon_neck');
        const dragonTail = this.getNamedPart(group, 'dragon_tail');
        const flameEmitter = this.getNamedPart(group, 'flame_emitter');

        // Smooth per-dragon flap cycle (no global lockstep, no frequency jump)
        if (group.userData.wingPhase === undefined) group.userData.wingPhase = anim.phaseOffset;
        const flapRate = (11.0 + wb * 5.0) * anim.rateScale;
        group.userData.wingPhase += flapRate * dt;
        const wp = group.userData.wingPhase;
        const flap = Math.sin(wp) * 0.62;
        if (leftWing) {
          leftWing.rotation.z = flap;
          leftWing.rotation.y = Math.sin(wp * 0.5) * 0.18;
        }
        if (rightWing) {
          rightWing.rotation.z = -flap;
          rightWing.rotation.y = -Math.sin(wp * 0.5) * 0.18;
        }

        // Serpentine tail swaying in the slipstream
        if (dragonTail) {
          dragonTail.rotation.y = Math.sin(time * 5.0 + anim.phaseOffset) * 0.35;
          dragonTail.rotation.z = Math.cos(time * 4.0 + anim.phaseOffset) * 0.15;
        }

        const jawTarget = isAttacking ? 0.42 + anim.hitPulse * 0.08 : 0.0;
        const neckTarget = isAttacking ? 0.22 + Math.sin(time * 12 + anim.phaseOffset) * 0.07 : 0.0;
        const emitterScale = isAttacking ? 1.55 + Math.sin(time * 35 + anim.phaseOffset) * 0.35 : 1.0;

        if (dragonJaw) dragonJaw.rotation.x = damp(dragonJaw.rotation.x, jawTarget, 12, dt);
        if (dragonNeck) dragonNeck.rotation.x = damp(dragonNeck.rotation.x, neckTarget, 10, dt);
        if (flameEmitter) {
          const curScale = damp(flameEmitter.scale.x, emitterScale, 14, dt);
          flameEmitter.scale.set(curScale, curScale, curScale);
        }

        if (isAttacking) {
          // Continuous Fire Breath Stream!
          const lastBreath = this.lastDragonBreathTime.get(unit.id) || 0;
          if (now - lastBreath > 110) {
            this.lastDragonBreathTime.set(unit.id, now);
            const targetPos = this.findEntityPosition(unit.targetEntityId, units, buildings);
            if (targetPos) {
              const emitterPos = new THREE.Vector3();
              if (flameEmitter) {
                flameEmitter.getWorldPosition(emitterPos);
              } else {
                emitterPos.set(group.position.x, group.position.y + 0.8, group.position.z);
              }
              this.spawnFireBreathParticle(emitterPos, targetPos);
            }
          }
        }
        break;
      }
    }

    // Apply unified smooth damping to humanoid base joints (guarantees zero popping on any transition)
    if (isHumanoid) {
      if (lLeg) lLeg.rotation.x = damp(lLeg.rotation.x, lLegTargetRX, 14, dt);
      if (rLeg) rLeg.rotation.x = damp(rLeg.rotation.x, rLegTargetRX, 14, dt);
      if (lShin) lShin.rotation.x = damp(lShin.rotation.x, lShinTargetRX, 14, dt);
      if (rShin) rShin.rotation.x = damp(rShin.rotation.x, rShinTargetRX, 14, dt);
      if (lArm) {
        lArm.rotation.x = damp(lArm.rotation.x, lArmTargetRX, 12, dt);
        lArm.rotation.z = damp(lArm.rotation.z, lArmTargetRZ, 12, dt);
      }
      if (torso) {
        torso.position.y = damp(torso.position.y, torsoTargetPY, torsoLambda, dt);
        torso.position.z = damp(torso.position.z, torsoTargetPZ, torsoLambda, dt);
        torso.rotation.x = damp(torso.rotation.x, torsoTargetRX, torsoLambda, dt);
        torso.rotation.y = damp(torso.rotation.y, torsoTargetRY, torsoLambda, dt);
        torso.rotation.z = damp(torso.rotation.z, torsoTargetRZ, torsoLambda, dt);
      }
    }
  }

  private findEntityPosition(
    id: string | undefined,
    units: UnitData[],
    buildings: BuildingData[]
  ): THREE.Vector3 | null {
    if (!id) return null;
    const u = units.find(unit => unit.id === id);
    if (u) {
      const mesh = this.unitMeshes.get(id);
      return mesh ? mesh.position.clone() : new THREE.Vector3(u.x, u.type === 'dragon' ? 2.8 : 0.5, u.y);
    }
    const b = buildings.find(bldg => bldg.id === id);
    if (b) {
      return new THREE.Vector3(b.x + b.width / 2, 1.0, b.y + b.height / 2);
    }
    return null;
  }

  private spawnFireBreathParticle(startPos: THREE.Vector3, targetPos: THREE.Vector3): void {
    const fireMesh = new THREE.Group();

    // Outer flame orb
    const outerGeom = new THREE.SphereGeometry(0.24, 6, 6);
    const outerMat = new THREE.MeshBasicMaterial({
      color: 0xff3b00,
      transparent: true,
      opacity: 0.85
    });
    const outer = new THREE.Mesh(outerGeom, outerMat);
    fireMesh.add(outer);

    // Inner incandescent white-hot core
    const innerGeom = new THREE.SphereGeometry(0.12, 5, 5);
    const innerMat = new THREE.MeshBasicMaterial({
      color: 0xfff066
    });
    const inner = new THREE.Mesh(innerGeom, innerMat);
    fireMesh.add(inner);

    fireMesh.position.copy(startPos);
    this.scene.add(fireMesh);

    // Slight turbulent spray jitter
    const jitterTarget = targetPos.clone().add(
      new THREE.Vector3(
        (Math.random() - 0.5) * 0.45,
        (Math.random() - 0.5) * 0.35,
        (Math.random() - 0.5) * 0.45
      )
    );

    this.visualProjectiles.push({
      mesh: fireMesh,
      startPos: startPos.clone(),
      targetPos: jitterTarget,
      arcHeight: 0.15,
      progress: 0,
      speed: 3.6,
      type: 'dragon_fire',
      onHit: () => {
        // Small ground splash/scorch puff
        this.spawnExplosion(jitterTarget, 0xff5500, 0.65);
      }
    });
  }

  private spawnExplosion(pos: THREE.Vector3, colorHex: number, maxRadius: number): void {
    this.spawnGroundScorch(pos.x, pos.z, maxRadius * 0.85);
    // 1. Expanding fiery blast sphere
    const blastGeom = new THREE.SphereGeometry(maxRadius * 0.6, 7, 7);
    const blastMat = new THREE.MeshBasicMaterial({
      color: colorHex,
      transparent: true,
      opacity: 0.9
    });
    const blast = new THREE.Mesh(blastGeom, blastMat);
    blast.position.copy(pos);
    this.scene.add(blast);

    this.visualEffects.push({
      mesh: blast,
      createdAt: performance.now(),
      duration: 320,
      update: (t) => {
        const s = 0.5 + t * 1.8;
        blast.scale.set(s, s, s);
        blastMat.opacity = Math.max(0, 0.9 * (1.0 - t));
      }
    });

    // 2. Fiery ground scorch ring
    const ringGeom = new THREE.RingGeometry(0.2, maxRadius * 1.1, 16);
    ringGeom.rotateX(-Math.PI / 2);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0xff7700,
      transparent: true,
      opacity: 0.85,
      side: THREE.DoubleSide
    });
    const ring = new THREE.Mesh(ringGeom, ringMat);
    ring.position.set(pos.x, 0.06, pos.z);
    this.scene.add(ring);

    this.visualEffects.push({
      mesh: ring,
      createdAt: performance.now(),
      duration: 420,
      update: (t) => {
        const s = 0.6 + t * 1.2;
        ring.scale.set(s, s, s);
        ringMat.opacity = Math.max(0, 0.85 * (1.0 - t));
      }
    });
  }

  private spawnImpactSparks(pos: THREE.Vector3, count: number): void {
    const sparksGroup = new THREE.Group();
    sparksGroup.position.copy(pos);
    const sparkGeom = new THREE.SphereGeometry(0.06, 4, 4);
    const sparkMat = new THREE.MeshBasicMaterial({ color: 0xffe066 });

    const velocities: THREE.Vector3[] = [];
    for (let i = 0; i < count; i++) {
      const spark = new THREE.Mesh(sparkGeom, sparkMat);
      sparksGroup.add(spark);
      velocities.push(
        new THREE.Vector3(
          (Math.random() - 0.5) * 2.5,
          Math.random() * 2.0 + 0.5,
          (Math.random() - 0.5) * 2.5
        )
      );
    }
    this.scene.add(sparksGroup);

    this.visualEffects.push({
      mesh: sparksGroup,
      createdAt: performance.now(),
      duration: 250,
      update: (t) => {
        for (let i = 0; i < sparksGroup.children.length; i++) {
          const child = sparksGroup.children[i];
          const v = velocities[i];
          child.position.x += v.x * 0.016;
          child.position.y += v.y * 0.016 - 0.05; // gravity
          child.position.z += v.z * 0.016;
          const s = Math.max(0, 1.0 - t);
          child.scale.set(s, s, s);
        }
      }
    });
  }

  public spawnAttackVisual(
    attackerId: string,
    targetId: string,
    units: UnitData[],
    buildings: BuildingData[]
  ): void {
    const targetPos = this.findEntityPosition(targetId, units, buildings);
    if (!targetPos) return;

    let attackerPos: THREE.Vector3 | null = null;
    let attackerType: string = 'basic_infantry';

    const u = units.find(unit => unit.id === attackerId);
    if (u) {
      attackerType = u.type;
      const mesh = this.unitMeshes.get(attackerId);
      if (mesh) {
        const anim = this.getOrCreateUnitAnimState(mesh, u, performance.now(), mesh.visible);
        anim.lastAttackHitAt = performance.now();
        anim.hitPulse = 1.0;
      }
      attackerPos = mesh ? mesh.position.clone() : new THREE.Vector3(u.x, u.type === 'dragon' ? 2.8 : 0.5, u.y);
      if (u.type === 'dragon') attackerPos.y += 0.8;
    } else {
      const b = buildings.find(bldg => bldg.id === attackerId);
      if (b) {
        attackerType = b.type;
        attackerPos = new THREE.Vector3(b.x + b.width / 2, 3.2, b.y + b.height / 2);
      }
    }

    if (!attackerPos) return;

    if (attackerType === 'dragon') {
      // Multi-fireball burst stream driven inside render loop (cleared cleanly on match reset!)
      const nowMs = performance.now();
      for (let i = 0; i < 3; i++) {
        this.pendingDragonBreaths.push({
          fireAt: nowMs + i * 65,
          attackerPos: attackerPos.clone(),
          targetPos: targetPos.clone()
        });
      }
      this.spawnExplosion(targetPos, 0xff3300, 1.4);
    } else if (attackerType === 'ranged_infantry') {
      // Flying Arrow
      const arrowGroup = new THREE.Group();
      const shaft = new THREE.Mesh(
        new THREE.CylinderGeometry(0.025, 0.025, 0.85, 4),
        new THREE.MeshStandardMaterial({ color: 0x78350f })
      );
      shaft.rotation.x = Math.PI / 2;
      arrowGroup.add(shaft);

      const tip = new THREE.Mesh(
        new THREE.ConeGeometry(0.06, 0.22, 4),
        new THREE.MeshStandardMaterial({ color: 0x94a3b8 })
      );
      tip.position.z = 0.48;
      tip.rotation.x = Math.PI / 2;
      arrowGroup.add(tip);

      const fletch = new THREE.Mesh(
        new THREE.BoxGeometry(0.02, 0.12, 0.18),
        new THREE.MeshStandardMaterial({ color: 0xef4444 })
      );
      fletch.position.z = -0.38;
      arrowGroup.add(fletch);

      arrowGroup.position.copy(attackerPos);
      this.scene.add(arrowGroup);

      this.visualProjectiles.push({
        mesh: arrowGroup,
        startPos: attackerPos.clone(),
        targetPos: targetPos.clone(),
        arcHeight: 1.8,
        progress: 0,
        speed: 2.2,
        type: 'arrow',
        onHit: () => {
          this.spawnImpactSparks(targetPos, 3);
        }
      });
    } else if (attackerType === 'siege_unit') {
      // Fiery Catapult Boulder
      const boulder = new THREE.Mesh(
        new THREE.DodecahedronGeometry(0.4, 0),
        new THREE.MeshStandardMaterial({ color: 0x475569, roughness: 0.9 })
      );
      boulder.position.copy(attackerPos);
      this.scene.add(boulder);

      this.visualProjectiles.push({
        mesh: boulder,
        startPos: attackerPos.clone(),
        targetPos: targetPos.clone(),
        arcHeight: 4.8,
        progress: 0,
        speed: 1.3,
        type: 'boulder',
        onHit: () => {
          this.spawnExplosion(targetPos, 0xf97316, 1.8);
          this.spawnImpactSparks(targetPos, 8);
        }
      });
    } else if (attackerType === 'watchtower' || attackerType === 'fort' || attackerType === 'town_centre') {
      // Defensive Cannon / Heavy Bolt
      const bolt = new THREE.Mesh(
        new THREE.CylinderGeometry(0.04, 0.04, 1.2, 5),
        new THREE.MeshBasicMaterial({ color: 0xf59e0b })
      );
      bolt.position.copy(attackerPos);
      this.scene.add(bolt);

      this.visualProjectiles.push({
        mesh: bolt,
        startPos: attackerPos.clone(),
        targetPos: targetPos.clone(),
        arcHeight: 0.8,
        progress: 0,
        speed: 2.8,
        type: 'cannon',
        onHit: () => {
          this.spawnImpactSparks(targetPos, 5);
        }
      });
    } else {
      // Melee strike with dynamic sweeping arc slash trail
      this.spawnMeleeWeaponTrail(attackerPos, targetPos, attackerType);
    }
  }

  // Dynamic sweeping crescent weapon swing trail (AoE / Warcraft style)
  private spawnMeleeWeaponTrail(attackerPos: THREE.Vector3, targetPos: THREE.Vector3, attackerType: string): void {
    const dir = targetPos.clone().sub(attackerPos);
    dir.y = 0;
    const len = dir.length();
    if (len > 0.001) dir.normalize();

    const yaw = Math.atan2(dir.x, dir.z);
    const midPos = attackerPos.clone().lerp(targetPos, 0.45);
    midPos.y = attackerPos.y + 0.62;

    // Distinct trail colors by unit specialization
    let trailColor = 0xf8fafc; // Clean polished steel
    if (attackerType === 'cavalry') {
      trailColor = 0x60a5fa; // Azure knightly saber arc
    } else if (attackerType === 'advanced_unit') {
      trailColor = 0xfbbf24; // Imperial gold champion slash
    } else if (attackerType === 'spearman') {
      trailColor = 0x38bdf8; // Piercing spear thrust trail
    }

    // Wide sweeping crescent arc
    const arcRadius = attackerType === 'cavalry' ? 1.35 : attackerType === 'spearman' ? 1.45 : 1.1;
    const ringGeom = new THREE.RingGeometry(arcRadius * 0.52, arcRadius, 16, 1, -Math.PI * 0.45, Math.PI * 0.9);
    ringGeom.rotateX(Math.PI / 2);
    ringGeom.rotateY(yaw - Math.PI / 2);

    const ringMat = new THREE.MeshBasicMaterial({
      color: trailColor,
      transparent: true,
      opacity: 0.95,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      depthWrite: false
    });

    const slashMesh = new THREE.Mesh(ringGeom, ringMat);
    slashMesh.position.copy(midPos);
    this.scene.add(slashMesh);

    this.visualEffects.push({
      mesh: slashMesh,
      createdAt: performance.now(),
      duration: 190,
      update: (t) => {
        const s = 1.0 + t * 0.28;
        slashMesh.scale.set(s, s, s);
        ringMat.opacity = Math.max(0, 0.95 * (1.0 - t * t));
      }
    });

    this.spawnImpactSparks(targetPos, 6);
  }

  // Trailing projectile smoke ribbons and sparks
  private spawnProjectileTrail(pos: THREE.Vector3, type: string): void {
    if (type === 'boulder') {
      // Billowing smoke puff behind catapult firestone
      const puffGeom = new THREE.DodecahedronGeometry(0.24, 0);
      const isFire = Math.random() > 0.45;
      const puffMat = new THREE.MeshBasicMaterial({
        color: isFire ? 0xf97316 : 0x334155,
        transparent: true,
        opacity: 0.75,
        depthWrite: false
      });
      const puff = new THREE.Mesh(puffGeom, puffMat);
      puff.position.copy(pos);
      this.scene.add(puff);

      this.visualEffects.push({
        mesh: puff,
        createdAt: performance.now(),
        duration: 380,
        update: (t) => {
          const s = 1.0 + t * 1.6;
          puff.scale.set(s, s, s);
          puff.position.y += 0.008; // Gentle rising smoke
          puffMat.opacity = Math.max(0, 0.75 * (1.0 - t));
        }
      });
    } else if (type === 'cannon') {
      // Hot gunpowder flash & smoke whisp
      const puffGeom = new THREE.SphereGeometry(0.18, 6, 6);
      const puffMat = new THREE.MeshBasicMaterial({
        color: 0x94a3b8,
        transparent: true,
        opacity: 0.65,
        depthWrite: false
      });
      const puff = new THREE.Mesh(puffGeom, puffMat);
      puff.position.copy(pos);
      this.scene.add(puff);

      this.visualEffects.push({
        mesh: puff,
        createdAt: performance.now(),
        duration: 260,
        update: (t) => {
          const s = 1.0 + t * 1.3;
          puff.scale.set(s, s, s);
          puffMat.opacity = Math.max(0, 0.65 * (1.0 - t));
        }
      });
    } else if (type === 'arrow') {
      // Arrow flight vapor ribbon whisp
      const whispGeom = new THREE.SphereGeometry(0.07, 4, 4);
      const whispMat = new THREE.MeshBasicMaterial({
        color: 0xe2e8f0,
        transparent: true,
        opacity: 0.42,
        depthWrite: false
      });
      const whisp = new THREE.Mesh(whispGeom, whispMat);
      whisp.position.copy(pos);
      this.scene.add(whisp);

      this.visualEffects.push({
        mesh: whisp,
        createdAt: performance.now(),
        duration: 180,
        update: (t) => {
          const s = 1.0 + t * 0.8;
          whisp.scale.set(s, s, s);
          whispMat.opacity = Math.max(0, 0.42 * (1.0 - t));
        }
      });
    }
  }

  public render(dt: number): void {
    if (!this.webglAvailable || !this.renderer || this.webglLost) return;
    // Animate order markers
    const now = performance.now();

    // Drain scheduled dragon firebreath bursts inside render loop (no orphaned setTimeouts!)
    for (let i = this.pendingDragonBreaths.length - 1; i >= 0; i--) {
      const pending = this.pendingDragonBreaths[i];
      if (now >= pending.fireAt) {
        this.spawnFireBreathParticle(pending.attackerPos, pending.targetPos);
        this.pendingDragonBreaths.splice(i, 1);
      }
    }

    for (let i = this.orderMarkers.length - 1; i >= 0; i--) {
      const marker = this.orderMarkers[i];
      const elapsed = now - marker.createdAt;
      if (elapsed > marker.duration) {
        this.scene.remove(marker.mesh);
        this.disposeObject3D(marker.mesh);
        this.orderMarkers.splice(i, 1);
      } else {
        const scale = 1.0 + (elapsed / marker.duration) * 0.8;
        marker.mesh.scale.set(scale, scale, scale);
        (marker.mesh.material as THREE.MeshBasicMaterial).opacity = 0.9 * (1.0 - elapsed / marker.duration);
      }
    }

    // Animate visual projectiles (flying fire breath, arrows, boulders, cannons)
    for (let i = this.visualProjectiles.length - 1; i >= 0; i--) {
      const p = this.visualProjectiles[i];
      p.progress += p.speed * dt;
      if (p.progress >= 1.0) {
        p.progress = 1.0;
        if (p.onHit) p.onHit();
        this.scene.remove(p.mesh);
        this.disposeObject3D(p.mesh);
        this.visualProjectiles.splice(i, 1);
      } else {
        const t = p.progress;
        p.mesh.position.lerpVectors(p.startPos, p.targetPos, t);
        p.mesh.position.y += 4 * p.arcHeight * t * (1 - t);

        const nextT = Math.min(1.0, t + 0.03);
        const nextPos = new THREE.Vector3().lerpVectors(p.startPos, p.targetPos, nextT);
        nextPos.y += 4 * p.arcHeight * nextT * (1 - nextT);
        p.mesh.lookAt(nextPos);

        // Projectile smoke & vapor ribbon emitter
        if (!p.lastTrailPos) {
          p.lastTrailPos = p.mesh.position.clone();
        } else if (p.mesh.position.distanceTo(p.lastTrailPos) >= 0.42) {
          this.spawnProjectileTrail(p.mesh.position, p.type);
          p.lastTrailPos.copy(p.mesh.position);
        }

        if (p.type === 'dragon_fire') {
          p.mesh.rotation.x += dt * 8;
          p.mesh.rotation.y += dt * 10;
          const s = 1.0 + Math.sin(t * 15) * 0.25;
          p.mesh.scale.set(s, s, s);
        } else if (p.type === 'boulder') {
          p.mesh.rotation.x += dt * 7.5;
          p.mesh.rotation.z += dt * 5.0;
        }
      }
    }

    // Animate visual effects (sparks, explosions, scorch rings)
    for (let i = this.visualEffects.length - 1; i >= 0; i--) {
      const eff = this.visualEffects[i];
      const elapsed = now - eff.createdAt;
      const t = elapsed / eff.duration;
      if (t >= 1.0) {
        this.scene.remove(eff.mesh);
        this.disposeObject3D(eff.mesh);
        this.visualEffects.splice(i, 1);
      } else {
        if (eff.update) eff.update(t);
      }
    }

    // Animate building rotators (windmill sails, celestial astrolabe, saw blades)
    for (let i = 0; i < this.rotatorObjects.length; i++) {
      const rot = this.rotatorObjects[i];
      const bldgMesh = this.buildingMeshes.get(rot.bldgId);
      if (!bldgMesh || !bldgMesh.visible) continue;
      if (rot.axis === 'z') rot.obj.rotation.z += rot.speed * dt;
      else if (rot.axis === 'y') rot.obj.rotation.y += rot.speed * dt;
      else if (rot.axis === 'x') rot.obj.rotation.x += rot.speed * dt;
    }

    // Animate wind physics on wheat crops and royal banners
    const nowSec = now * 0.001;
    for (let i = 0; i < this.windObjects.length; i++) {
      const w = this.windObjects[i];
      const bldgMesh = this.buildingMeshes.get(w.bldgId);
      if (!bldgMesh || !bldgMesh.visible) continue;
      if (w.type === 'wheat') {
        // Organic undulating sway across the field
        w.obj.rotation.x = w.baseRotX + Math.sin(nowSec * 3.4 + w.phase) * 0.12;
        w.obj.rotation.z = w.baseRotZ + Math.cos(nowSec * 2.6 + w.phase) * 0.06;
      } else if (w.type === 'banner') {
        // Fluttering cloth in the breeze
        w.obj.rotation.y = w.baseRotY + Math.sin(nowSec * 4.4 + w.phase) * 0.32 + 0.18;
        w.obj.rotation.z = w.baseRotZ + Math.cos(nowSec * 5.8 + w.phase) * 0.12;
      }
    }

    
    // Animate persistent battlefield ground scars / scorch marks
    for (let i = this.groundScars.length - 1; i >= 0; i--) {
      const scar = this.groundScars[i];
      const elapsed = now - scar.createdAt;
      if (elapsed > scar.maxLifetime) {
        this.scene.remove(scar.mesh);
        this.disposeObject3D(scar.mesh);
        this.groundScars.splice(i, 1);
      } else if (elapsed > 25000) {
        const fadeProgress = (elapsed - 25000) / (scar.maxLifetime - 25000);
        (scar.mesh.material as THREE.MeshBasicMaterial).opacity = 0.88 * (1.0 - fadeProgress);
      }
    }

    // Animate battlefield fallen skeletons and remains (weathering & sinking)
    for (let i = this.battlefieldRemains.length - 1; i >= 0; i--) {
      const remains = this.battlefieldRemains[i];
      const elapsed = now - remains.createdAt;
      if (elapsed > remains.maxLifetime) {
        this.scene.remove(remains.group);
        this.disposeObject3D(remains.group);
        this.battlefieldRemains.splice(i, 1);
      } else if (elapsed > 35000) {
        const sinkProgress = (elapsed - 35000) / (remains.maxLifetime - 35000);
        remains.group.position.y = remains.baseElevation + 0.015 - sinkProgress * 0.25;
        remains.group.traverse(child => {
          if (child instanceof THREE.Mesh && child.material && !child.material.userData?.shared) {
            child.material.transparent = true;
            child.material.opacity = Math.max(0, 1.0 - sinkProgress);
          }
        });
      }
    }

    
    // Animate drifting cloud shadows across the landscape
    if (this.cloudShadowTexture) {
      this.cloudShadowTexture.offset.x += dt * 0.0032;
      this.cloudShadowTexture.offset.y += dt * 0.0019;
    }

    // Animate swirling sunlight pollen / dust motes
    if (this.dustMotes) {
      const pos = this.dustMotes.geometry.attributes.position as THREE.BufferAttribute;
      for (let i = 0; i < pos.count; i++) {
        let y = pos.getY(i) + Math.sin(now * 0.0018 + i) * dt * 0.15;
        let x = pos.getX(i) + dt * 0.35;
        if (x > this.activeMapWidth) x = 0;
        pos.setX(i, x);
        pos.setY(i, y);
      }
      pos.needsUpdate = true;
    }

    this.terrainMesh?.update(now * 0.001, dt);
    this.updateDayNightCycle(now * 0.001);
    this.cameraController.update(dt);

    // Texel-snapped directional sun shadow frustum tracking the camera target (crisp shadows across 400x400 maps!)
    if (this.shadowEnabled) {
      const snap = 2.0;
      const focusX = Math.round(this.cameraController.target.x / snap) * snap;
      const focusZ = Math.round(this.cameraController.target.z / snap) * snap;
      this.sunLight.target.position.set(focusX, 0, focusZ);
      this.sunLight.position.set(focusX - 70, this.sunLight.position.y, focusZ - 50);
    }

    this.renderer.render(this.scene, this.camera);
  }

  // -------------------------------------------------------------
  // DYNAMIC ATMOSPHERIC DAY / NIGHT & GOLDEN HOUR LIGHTING CYCLE
  // -------------------------------------------------------------
  private updateDayNightCycle(nowSec: number): void {
    // 240-second diurnal lighting cycle (Noon -> Golden Hour Sunset -> Sapphire Twilight Dusk -> Peach Dawn)
    const cycleDuration = 240;
    const progress = (nowSec % cycleDuration) / cycleDuration;

    let sunIntensity: number;
    let hemiIntensity: number;
    let sunElevation: number;

    if (progress < 0.40) {
      // 1. Crisp Daylight & High Noon (0% - 40%)
      this.activeSunColor.copy(NOON_SUN);
      this.activeSkyColor.copy(NOON_SKY);
      this.activeGroundColor.copy(NOON_GROUND);
      sunIntensity = 1.65;
      hemiIntensity = 0.95;
      sunElevation = 110;
    } else if (progress < 0.62) {
      // 2. Golden Hour / Amber Sunset (40% - 62%)
      const t = (progress - 0.40) / 0.22;
      this.activeSunColor.copy(NOON_SUN).lerp(GOLDEN_SUN, t);
      this.activeSkyColor.copy(NOON_SKY).lerp(GOLDEN_SKY, t);
      this.activeGroundColor.copy(NOON_GROUND).lerp(GOLDEN_GROUND, t);
      sunIntensity = 1.65 + t * 0.25;
      hemiIntensity = 0.95 - t * 0.15;
      sunElevation = 110 - t * 45;
    } else if (progress < 0.82) {
      // 3. Sapphire Twilight & Moonlit Dusk (62% - 82%)
      const t = (progress - 0.62) / 0.20;
      this.activeSunColor.copy(GOLDEN_SUN).lerp(DUSK_MOON, t);
      this.activeSkyColor.copy(GOLDEN_SKY).lerp(DUSK_SKY, t);
      this.activeGroundColor.copy(GOLDEN_GROUND).lerp(DUSK_GROUND, t);
      sunIntensity = 1.90 - t * 1.15;
      hemiIntensity = 0.80 - t * 0.35;
      sunElevation = 65 + t * 35;
    } else {
      // 4. Rose & Peach Dawn (82% - 100%)
      const t = (progress - 0.82) / 0.18;
      this.activeSunColor.copy(DUSK_MOON).lerp(DAWN_SUN, t);
      this.activeSkyColor.copy(DUSK_SKY).lerp(DAWN_SKY, t);
      this.activeGroundColor.copy(DUSK_GROUND).lerp(DAWN_GROUND, t);
      sunIntensity = 0.75 + t * 0.90;
      hemiIntensity = 0.45 + t * 0.50;
      sunElevation = 80 + t * 30;
    }

    this.sunLight.color.copy(this.activeSunColor);
    this.sunLight.intensity = sunIntensity;
    this.sunLight.position.y = sunElevation;

    this.hemiLight.color.copy(this.activeSkyColor);
    this.hemiLight.groundColor.copy(this.activeGroundColor);
    this.hemiLight.intensity = hemiIntensity;

    // Torch & Window Glow Factor: Activates during dusk & twilight (progress 0.55 - 0.88)
    let glowFactor = 0.0;
    if (progress >= 0.55 && progress <= 0.88) {
      glowFactor = 1.0 - Math.abs(progress - 0.72) / 0.17;
      glowFactor = Math.max(0, Math.min(1, glowFactor));
    }

    // Subtle candle & brazier flame flicker
    const flicker = 1.0 + Math.sin(nowSec * 12.0) * 0.08 + Math.cos(nowSec * 19.0) * 0.06;
    this.ambientGlowMultiplier = 0.85 + glowFactor * 1.65 * flicker;

    // Dynamic town center hearth night light
    if (this.townCenterNightLight) {
      this.townCenterNightLight.intensity = glowFactor * 2.8 * flicker;
    }

    // Animate emissive intensity on all lanterns and braziers
    for (let i = 0; i < this.lanternMeshes.length; i++) {
      const mesh = this.lanternMeshes[i];
      if (mesh.material) {
        const mat = mesh.material as THREE.MeshStandardMaterial;
        if (mat.emissiveIntensity !== undefined) {
          mat.emissiveIntensity = this.ambientGlowMultiplier;
        }
      }
    }
  }
}
