
function distToSegment(px: number, pz: number, x1: number, z1: number, x2: number, z2: number): number {
  const l2 = (x2 - x1) * (x2 - x1) + (z2 - z1) * (z2 - z1);
  if (l2 === 0) return Math.hypot(px - x1, pz - z1);
  let t = ((px - x1) * (x2 - x1) + (pz - z1) * (z2 - z1)) / l2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * (x2 - x1)), pz - (z1 + t * (z2 - z1)));
}

import * as THREE from 'three';
import { MapTile, ResourceNodeData, MapType } from '@agefront/shared';
import {
  getTerrainGrassTexture,
  getTerrainBumpTexture,
  getWaterRippleTexture,
  getWaterCausticsTexture,
  getShorelineFoamTexture,
  getWoodPlankTexture,
  getFoliageTexture,
  getPineNeedleTexture,
  getMountainCliffTexture,
  getPalmFrondTexture,
  getWillowFoliageTexture,
  getAcaciaFoliageTexture
} from './proceduralTextures.js';

export class TerrainMesh {
  public group: THREE.Group;
  private width: number;
  private height: number;
  private mapType: MapType = 'green_frontier';
  private groundMesh: THREE.Mesh;
  private waterMesh: THREE.Mesh | null = null;
  private waterRippleTex: THREE.CanvasTexture | null = null;
  private waterCausticsTex: THREE.CanvasTexture | null = null;
  private waterCausticsMesh: THREE.Mesh | null = null;
  private shorelineFoamMesh: THREE.Mesh | null = null;
  private shorelineFoamMat: THREE.MeshBasicMaterial | null = null;
  private shorelineFoamTex: THREE.CanvasTexture | null = null;
  public resourceMeshes: Map<string, THREE.Object3D> = new Map();
  private borderLinesGroup: THREE.Group;
  private restrictedBorderGroup: THREE.Group;
  private treesGroup: THREE.Group;
  private tiles: MapTile[];
  private windUniforms = { uTime: { value: 0.0 } };

  
  public getMountainWeight(x: number, z: number): { weight: number; maxElev: number } {
    let w = 0;
    let maxElev = 0;
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const nx = Math.min(this.width - 1, Math.max(0, Math.floor(x + dx * 0.85)));
        const nz = Math.min(this.height - 1, Math.max(0, Math.floor(z + dz * 0.85)));
        const t = this.tiles ? this.tiles[nz * this.width + nx] : null;
        if (t && t.terrain === 'mountain') {
          w += 1;
          if ((t.elevation || 1) > maxElev) maxElev = t.elevation || 1;
        }
      }
    }
    return { weight: w / 9.0, maxElev: Math.max(1, maxElev) };
  }

  public computeElevationAtPoint(vx: number, vz: number): number {
    if (!this.tiles || this.tiles.length === 0) return 0;
    const tx = Math.min(this.width - 1, Math.max(0, Math.floor(vx)));
    const tz = Math.min(this.height - 1, Math.max(0, Math.floor(vz)));
    const tile = this.tiles[tz * this.width + tx] || { terrain: 'grass', elevation: 0, walkable: true };

    const microNoise = (Math.sin(vx * 1.2) * Math.cos(vz * 1.2)) * 0.08 +
                       (Math.sin(vx * 2.5 + 1.1) * Math.cos(vz * 2.5 - 0.7)) * 0.04;

    if (tile.terrain === 'water') {
      return -0.32;
    } else if (tile.terrain === 'sand') {
      return 0.04 + microNoise * 0.4;
    } else if (tile.terrain === 'forest') {
      return 0.12 + (tile.elevation || 0) * 0.8 + microNoise;
    } else if (tile.terrain === 'mountain') {
      const elev = tile.elevation || 1;
      if (this.mapType === 'highland_kingdom') {
        // Towering sharp volcanic crags, soaring jagged needle summits, razor arêtes
        const baseHeight = elev >= 3 ? 4.2 : elev >= 2 ? 3.0 : 1.8;
        const razorRidge = Math.pow(Math.abs(Math.sin(vx * 0.35 + vz * 0.25) * Math.cos(vx * 0.25 - vz * 0.35)), 0.5) * 1.85;
        const needleCrag = Math.sin(vx * 1.1) * Math.cos(vz * 1.1) * 0.55;
        return baseHeight + razorRidge + needleCrag + microNoise * 0.5;
      } else if (this.mapType === 'desert_oasis') {
        // Stepped flat-topped sandstone canyon mesas & buttes (Monument Valley style)
        const baseHeight = elev >= 3 ? 3.1 : elev >= 2 ? 2.3 : 1.5;
        const tablePlateau = Math.sin(vx * 0.15) * Math.cos(vz * 0.15) * 0.12;
        const stepLedge = Math.floor((Math.sin(vx * 0.35) + Math.cos(vz * 0.35)) * 1.5) * 0.22;
        return baseHeight + tablePlateau + stepLedge + microNoise * 0.3;
      } else if (this.mapType === 'riverlands') {
        // Terraced horizontal mudstone & clay bluffs overlooking the river
        const baseHeight = elev >= 3 ? 2.9 : elev >= 2 ? 2.1 : 1.4;
        const terrace = Math.floor(Math.sin(vz * 0.5 + vx * 0.2) * 2.5) * 0.22;
        return baseHeight + terrace + microNoise * 0.5;
      } else if (this.mapType === 'black_forest') {
        // Colossal weathered ancient granite domes & brooding megaliths
        const baseHeight = elev >= 3 ? 3.6 : elev >= 2 ? 2.6 : 1.6;
        const dome = Math.sqrt(Math.max(0, 1.0 - (Math.pow(Math.sin(vx * 0.22), 2) + Math.pow(Math.cos(vz * 0.22), 2)) * 0.45)) * 1.35;
        const fissure = Math.abs(Math.sin(vx * 0.75) * Math.cos(vz * 0.75)) * 0.22;
        return baseHeight + dome - fissure + microNoise * 0.4;
      } else {
        // Green Frontier: Classic rolling limestone ridges
        const baseHeight = elev >= 3 ? 3.6 : elev >= 2 ? 2.6 : 1.6;
        const ridge1 = Math.pow(Math.abs(Math.sin(vx * 0.28 + vz * 0.2) * Math.cos(vx * 0.2 - vz * 0.28)), 0.85) * 1.25;
        const crag = Math.sin(vx * 0.75) * Math.cos(vz * 0.75) * 0.35;
        return baseHeight + ridge1 + crag + microNoise * 0.5;
      }
    } else {
      const mInfo = this.getMountainWeight(vx, vz);
      if (mInfo.weight > 0.15) {
        const baseHeight = mInfo.maxElev >= 3 ? 2.2 : 1.4;
        return baseHeight * mInfo.weight * 0.75 + (tile.elevation || 0) * 0.6 + microNoise;
      } else {
        return (tile.elevation || 0) * 0.85 + microNoise;
      }
    }
  }

  public getElevationAt(x: number, z: number): number {
    if (!this.tiles || this.tiles.length === 0) return 0;
    const clampedX = Math.min(this.width - 0.001, Math.max(0, x));
    const clampedZ = Math.min(this.height - 0.001, Math.max(0, z));

    const x0 = Math.floor(clampedX);
    const z0 = Math.floor(clampedZ);
    const x1 = Math.min(this.width, x0 + 1);
    const z1 = Math.min(this.height, z0 + 1);

    const fx = clampedX - x0;
    const fz = clampedZ - z0;

    const e00 = this.computeElevationAtPoint(x0, z0);
    const e10 = this.computeElevationAtPoint(x1, z0);
    const e01 = this.computeElevationAtPoint(x0, z1);
    const e11 = this.computeElevationAtPoint(x1, z1);

    const e0 = e00 * (1 - fx) + e10 * fx;
    const e1 = e01 * (1 - fx) + e11 * fx;
    return e0 * (1 - fz) + e1 * fz;
  }

  constructor(width: number, height: number, tiles: MapTile[], resourceNodes: ResourceNodeData[], mapType: MapType = 'green_frontier') {
    this.width = width;
    this.height = height;
    this.mapType = mapType;
    this.group = new THREE.Group();
    this.tiles = tiles;

    // 1. High-Resolution Ground Geometry with Organic Slopes, Cliffs & Alpine Peaks
    // Using a dense grid for smooth hills, craggy mountain slopes, and river valleys
    const geom = new THREE.PlaneGeometry(width, height, width, height);
    geom.rotateX(-Math.PI / 2);
    geom.translate(width / 2, 0, height / 2);

    const posAttr = geom.attributes.position;
    const colors = new Float32Array(posAttr.count * 3);
    const rockAttr = new Float32Array(posAttr.count);

    // Helper to get tile safely
    const getTileAt = (x: number, z: number): MapTile => {
      const tx = Math.min(width - 1, Math.max(0, Math.floor(x)));
      const tz = Math.min(height - 1, Math.max(0, Math.floor(z)));
      return tiles[tz * width + tx] || { terrain: 'grass', elevation: 0, walkable: true };
    };

    // Calculate height and organic vertex offsets using exact point height function
    for (let i = 0; i < posAttr.count; i++) {
      const vx = posAttr.getX(i);
      const vz = posAttr.getZ(i);
      posAttr.setY(i, this.computeElevationAtPoint(vx, vz));
    }

    geom.computeVertexNormals();
    const normAttr = geom.attributes.normal;

    
    // Precompute desire lines / dirt trails between settlement resource hubs
    const hubNodes = (resourceNodes || []).filter(n => n.type !== 'wood' || !n.id.startsWith('res_wood_'));
    const pathSegments: { x1: number; z1: number; x2: number; z2: number }[] = [];
    if (hubNodes.length > 0) {
      for (let a = 0; a < hubNodes.length; a++) {
        const nodeA = hubNodes[a];
        let nearestDist = 26;
        let nearestB: ResourceNodeData | null = null;
        for (let b = 0; b < hubNodes.length; b++) {
          if (a === b) continue;
          const nodeB = hubNodes[b];
          const d = Math.hypot(nodeA.x - nodeB.x, nodeA.y - nodeB.y);
          if (d < nearestDist && d > 3.5) {
            nearestDist = d;
            nearestB = nodeB;
          }
        }
        if (nearestB) {
          pathSegments.push({ x1: nodeA.x, z1: nodeA.y, x2: nearestB.x, z2: nearestB.y });
        }
      }
    }

    // 2. Multi-Palette Biome Vertex Color Blending (Unique per MapType)
    let biomeBaseMeadow = new THREE.Color(0x446d2c);
    let biomeDeepMeadow = new THREE.Color(0x2f4c1c);
    let biomeSunlitGrass = new THREE.Color(0x567e35);
    let biomeWaterBed = new THREE.Color(0x0e354a);
    let biomeSandBase = new THREE.Color(0x9e845c);
    let biomeSandVar = new THREE.Color(0x826c48);
    let biomeForestFloor = new THREE.Color(0x234419);
    let biomeForestVar = new THREE.Color(0x1c3714);

    let biomeCliffDark = new THREE.Color(0x48525f);
    let biomeCliffSunlit = new THREE.Color(0x8896a7);
    let biomeCliffShadow = new THREE.Color(0x38414c);
    let biomeCliffHighlight = new THREE.Color(0x98a5b6);
    let biomeAllowSnow = true;
    let biomeSnowMinElev = 3.6;

    if (this.mapType === 'highland_kingdom') {
      biomeBaseMeadow = new THREE.Color(0x384a32); // cold heather tundra
      biomeDeepMeadow = new THREE.Color(0x283824);
      biomeSunlitGrass = new THREE.Color(0x495e3f);
      biomeWaterBed = new THREE.Color(0x082f3d);
      biomeSandBase = new THREE.Color(0x76787c); // cold grey gravel
      biomeSandVar = new THREE.Color(0x5e6064);
      biomeForestFloor = new THREE.Color(0x182c16);
      biomeForestVar = new THREE.Color(0x122210);

      biomeCliffDark = new THREE.Color(0x252b33); // dark volcanic basalt
      biomeCliffSunlit = new THREE.Color(0x5d6878);
      biomeCliffShadow = new THREE.Color(0x1a1e24);
      biomeCliffHighlight = new THREE.Color(0x798699);
      biomeAllowSnow = true;
      biomeSnowMinElev = 2.6; // prominent alpine snow caps
    } else if (this.mapType === 'riverlands') {
      biomeBaseMeadow = new THREE.Color(0x324d22); // lush river silt meadow
      biomeDeepMeadow = new THREE.Color(0x233816);
      biomeSunlitGrass = new THREE.Color(0x486b30);
      biomeWaterBed = new THREE.Color(0x0a3334);
      biomeSandBase = new THREE.Color(0x805f42); // moist riverbank clay sediment
      biomeSandVar = new THREE.Color(0x6b4e33);
      biomeForestFloor = new THREE.Color(0x1f3c15);
      biomeForestVar = new THREE.Color(0x162c0e);

      biomeCliffDark = new THREE.Color(0x5c3826); // terracotta & red-clay mudstone bluffs
      biomeCliffSunlit = new THREE.Color(0x9c6042);
      biomeCliffShadow = new THREE.Color(0x422618);
      biomeCliffHighlight = new THREE.Color(0xb57353);
      biomeAllowSnow = false;
    } else if (this.mapType === 'desert_oasis') {
      biomeBaseMeadow = new THREE.Color(0x8c7a4a); // dry savanna grass
      biomeDeepMeadow = new THREE.Color(0x6d5e35);
      biomeSunlitGrass = new THREE.Color(0xa49058);
      biomeWaterBed = new THREE.Color(0x083a38);
      biomeSandBase = new THREE.Color(0xd4a04e); // radiant golden desert sand
      biomeSandVar = new THREE.Color(0xc08836);
      biomeForestFloor = new THREE.Color(0x7a6c38);
      biomeForestVar = new THREE.Color(0x5c5028);

      biomeCliffDark = new THREE.Color(0x7a3518); // Monument Valley red-orange canyon sandstone
      biomeCliffSunlit = new THREE.Color(0xc26435);
      biomeCliffShadow = new THREE.Color(0x56230e);
      biomeCliffHighlight = new THREE.Color(0xdb7a48);
      biomeAllowSnow = false;
    } else if (this.mapType === 'black_forest') {
      biomeBaseMeadow = new THREE.Color(0x1e3318); // deep dark mossy forest clearing
      biomeDeepMeadow = new THREE.Color(0x142410);
      biomeSunlitGrass = new THREE.Color(0x294320);
      biomeWaterBed = new THREE.Color(0x061e2b);
      biomeSandBase = new THREE.Color(0x4e4438); // dark woodland peat
      biomeSandVar = new THREE.Color(0x3b3329);
      biomeForestFloor = new THREE.Color(0x10210e);
      biomeForestVar = new THREE.Color(0x0a1608);

      biomeCliffDark = new THREE.Color(0x1f2623); // brooding ancient granite monolith
      biomeCliffSunlit = new THREE.Color(0x3f4d47);
      biomeCliffShadow = new THREE.Color(0x151a18);
      biomeCliffHighlight = new THREE.Color(0x53645d);
      biomeAllowSnow = false;
    }

    for (let i = 0; i < posAttr.count; i++) {
      const vx = posAttr.getX(i);
      const vy = posAttr.getY(i);
      const vz = posAttr.getZ(i);
      const ny = normAttr ? normAttr.getY(i) : 1.0; // slope steepness (1 = flat ground, < 0.7 = steep cliff)

      const tile = getTileAt(vx, vz);
      const mInfo = this.getMountainWeight(vx, vz);
      const isMountainArea = tile.terrain === 'mountain' || mInfo.weight > 0.22 || vy >= 1.35;

      let color = new THREE.Color(0x446d2c); // Base rich temperate meadow green

      if (tile.terrain === 'water') {
        color = biomeWaterBed.clone();
      } else if (tile.terrain === 'sand') {
        color = biomeSandBase.clone().lerp(biomeSandVar, Math.abs(Math.sin(vx * 0.8)));
      } else if (tile.terrain === 'forest' && !isMountainArea) {
        color = biomeForestFloor.clone().lerp(biomeForestVar, Math.abs(Math.cos(vz * 0.6)));
      } else if (isMountainArea) {
        // Alpine Mountain Massif (Faithfully matching user photo reference ba65d829.jpg)
        // 1. Granite mountain rock is dominant (weathered alpine granite & stratified stone)
        const strata = Math.sin(vy * 6.5 + Math.sin(vx * 1.5 + vz * 1.2) * 1.1) * 0.5 + 0.5;
        const graniteBase = biomeCliffDark.clone().lerp(biomeCliffSunlit, strata * 0.6 + 0.2);

        // Cliff steepness shading (steep faces darker, flat shoulders sunlit)
        if (ny < 0.72) {
          const shadeMix = Math.min(1.0, (0.72 - ny) * 3.0);
          graniteBase.lerp(biomeCliffShadow, shadeMix * 0.5);
        } else {
          graniteBase.lerp(biomeCliffHighlight, 0.2);
        }

        color = graniteBase;

        // 2. Subtle, realistic snow ONLY on highest crests & arêtes (vy >= 3.6 AND ny > 0.52)
        // Never excessive, strictly crowning the peaks where snow naturally accumulates
        if (biomeAllowSnow && vy >= biomeSnowMinElev && ny > 0.52) {
          const snowFactor = Math.min(1.0, (vy - biomeSnowMinElev) / 0.85);
          const snowSlopeFactor = Math.min(1.0, (ny - 0.52) / 0.3);
          const snowAmount = snowFactor * snowSlopeFactor;
          const alpineSnow = new THREE.Color(0xf0f4f8); // Crisp alpine snow
          alpineSnow.lerp(new THREE.Color(0xd4e0ec), 0.25); // Subtle cool shadow tint
          color.lerp(alpineSnow, snowAmount * 0.88);
        }

        // 3. Foothill transition: blend into scree gravel then deep biome-specific ground
        if (vy < 1.8) {
          const foothillBlend = Math.max(0, Math.min(1, (1.8 - vy) / 0.9));
          const foothillColor =
            this.mapType === 'desert_oasis' ? biomeSandBase :
            this.mapType === 'highland_kingdom' ? biomeCliffDark :
            this.mapType === 'black_forest' ? biomeBaseMeadow :
            new THREE.Color(0x3e5a26);
          const screeGravel = biomeCliffDark.clone().lerp(new THREE.Color(0x606c7a), 0.5);
          const lowerColor = screeGravel.lerp(foothillColor, foothillBlend * 0.65);
          color.lerp(lowerColor, foothillBlend * 0.85);
        }
      } else {
        // Smooth natural grassland gradient (Rise of Nations / Age of Empires style)
        const varChoice = Math.sin(vx * 0.08) * Math.cos(vz * 0.08) * 0.5 + Math.sin(vx * 0.15 + 1.2) * 0.2;
        const baseGrass = biomeBaseMeadow;
        const deepMeadow = biomeDeepMeadow;
        const sunlitGrass = biomeSunlitGrass;
        if (varChoice > 0.1) {
          color = baseGrass.clone().lerp(sunlitGrass, Math.min(1.0, (varChoice - 0.1) * 2.5));
        } else {
          color = baseGrass.clone().lerp(deepMeadow, Math.min(1.0, (0.1 - varChoice) * 2.5));
        }
      }

      
      // Natural Trodden Dirt Footpaths & Workyard Clearings (Rise of Nations / Settlers Style)
      if (tile.terrain === 'grass') {
        let minPathDist = 999;
        for (let s = 0; s < pathSegments.length; s++) {
          const seg = pathSegments[s];
          if (vx < Math.min(seg.x1, seg.x2) - 2.5 || vx > Math.max(seg.x1, seg.x2) + 2.5) continue;
          if (vz < Math.min(seg.z1, seg.z2) - 2.5 || vz > Math.max(seg.z1, seg.z2) + 2.5) continue;
          const d = distToSegment(vx, vz, seg.x1, seg.z1, seg.x2, seg.z2);
          if (d < minPathDist) minPathDist = d;
        }

        const pathNoise = Math.sin(vx * 2.4 + vz * 1.8) * 0.16;
        const effectiveDist = minPathDist + pathNoise;
        if (effectiveDist < 1.15) {
          const intensity = Math.pow(1.0 - effectiveDist / 1.15, 1.4);
          const pathDirt = new THREE.Color(0x735639);
          const pathGravel = new THREE.Color(0x8a7052);
          const blendColor = effectiveDist < 0.45 ? pathDirt : pathGravel;
          color.lerp(blendColor, Math.min(0.88, intensity * 0.95));
        }

        // Trampled earth around settlement resource clearing hubs
        let minNodeDist = 999;
        for (let n = 0; n < hubNodes.length; n++) {
          const rn = hubNodes[n];
          if (Math.abs(vx - rn.x) > 3.5 || Math.abs(vz - rn.y) > 3.5) continue;
          const d = Math.hypot(vx - rn.x, vz - rn.y);
          if (d < minNodeDist) minNodeDist = d;
        }
        if (minNodeDist < 2.4) {
          const nodeIntensity = Math.pow(1.0 - minNodeDist / 2.4, 1.3);
          const workyardColor = new THREE.Color(0x6e5235);
          color.lerp(workyardColor, Math.min(0.78, nodeIntensity * 0.88));
        }
      }

      // Wet Sand / Shoreline transition when near water level (Age of Empires II: DE damp beach)
      if (tile.terrain === 'sand' && vy < 0.14) {
        const wetness = Math.max(0, 1.0 - vy / 0.14);
        color.lerp(new THREE.Color(0x5c4832), wetness * 0.48); // Dark glistening wet shoreline sand
      }

      // Slope Cliff Shading: Any steep slope automatically turns into striated rock cliff face (AoE II: DE style)
      if (tile.terrain !== 'water' && tile.terrain !== 'sand' && !isMountainArea && ny < 0.75) {
        const strata = Math.sin(vy * 9.0 + Math.sin(vx * 1.5 + vz * 1.2) * 1.2) * 0.5 + 0.5;
        const cliffDark = biomeCliffDark;
        const cliffLight = biomeCliffSunlit;
        const cliffColor = cliffDark.clone().lerp(cliffLight, strata * 0.5);
        const cliffMix = Math.min(1.0, (0.75 - ny) * 3.8);
        color.lerp(cliffColor, cliffMix);
      }

      // Subtle natural vertex color variation
      const tintNoise = (Math.sin(vx * 1.5) + Math.cos(vz * 1.5)) * 0.02;
      color.offsetHSL(0, 0, tintNoise);

      colors[i * 3] = color.r;
      colors[i * 3 + 1] = color.g;
      colors[i * 3 + 2] = color.b;

      const isRockArea = isMountainArea || ny < 0.72;
      rockAttr[i] = isRockArea ? 1.0 : (ny < 0.8 ? (0.8 - ny) / 0.08 : 0.0);
    }

    geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geom.setAttribute('aRock', new THREE.BufferAttribute(rockAttr, 1));
    geom.computeVertexNormals();

    // High-resolution seamless AoE terrain texture & micro-relief bump map
    const grassTex = getTerrainGrassTexture(this.mapType);
    const bumpTex = getTerrainBumpTexture();
    grassTex.repeat.set(width / 3.5, height / 3.5);
    bumpTex.repeat.set(width / 3.5, height / 3.5);

    const groundMat = new THREE.MeshStandardMaterial({
      map: grassTex,
      bumpMap: bumpTex,
      bumpScale: 0.05,
      vertexColors: true,
      roughness: 0.82,
      metalness: 0.05,
      flatShading: false
    });

    groundMat.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader.replace(
        '#include <common>',
        `#include <common>
        attribute float aRock;
        varying float vRock;`
      );
      shader.vertexShader = shader.vertexShader.replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vRock = aRock;`
      );
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <common>',
        `#include <common>
        varying float vRock;`
      );
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <map_fragment>',
        `#ifdef USE_MAP
          vec4 sampledDiffuseColor = texture2D( map, vMapUv );
          // For mountain and rock cliff areas, preserve the true biome vertex colors (red sandstone, dark basalt, terracotta clay)
          // modulated with high-frequency surface texture luminance rather than multiplying with green grass blade pigment
          float texLum = dot(sampledDiffuseColor.rgb, vec3(0.299, 0.587, 0.114)) * 1.55;
          vec3 rockDetail = vec3(clamp(texLum, 0.6, 1.25));
          vec3 finalTex = mix(sampledDiffuseColor.rgb, rockDetail, clamp(vRock, 0.0, 1.0));
          diffuseColor *= vec4(finalTex, 1.0);
        #endif`
      );
    };

    this.groundMesh = new THREE.Mesh(geom, groundMat);
    this.groundMesh.receiveShadow = true;
    this.group.add(this.groundMesh);

    // Natural Perimeter Horizon Skirt (deep underground base to prevent black void at horizon)
    const skirtMargin = 120;
    const skirtGeom = new THREE.PlaneGeometry(width + skirtMargin * 2, height + skirtMargin * 2, 8, 8);
    skirtGeom.rotateX(-Math.PI / 2);
    skirtGeom.translate(width / 2, -1.0, height / 2);

    const skirtColor =
      this.mapType === 'desert_oasis' ? 0xb5894b :
      this.mapType === 'highland_kingdom' ? 0x26312d :
      this.mapType === 'black_forest' ? 0x0e190c :
      this.mapType === 'riverlands' ? 0x25381f :
      0x22351f;
    const skirtMat = new THREE.MeshStandardMaterial({
      color: skirtColor,
      roughness: 0.95,
      metalness: 0.02,
      flatShading: false
    });
    const skirtMesh = new THREE.Mesh(skirtGeom, skirtMat);
    skirtMesh.receiveShadow = true;
    this.group.add(skirtMesh);

    // 3. Seamless Continuous Indexed Water Surface (Rise of Nations / Age of Empires style)
    // Eliminates all tile seam lines, double-transparency overlaps, and blockiness!
    const waterTiles: { tx: number; tz: number }[] = [];
    for (let tz = 0; tz < height; tz++) {
      for (let tx = 0; tx < width; tx++) {
        if (tiles[tz * width + tx].terrain === 'water') {
          waterTiles.push({ tx, tz });
        }
      }
    }

    if (waterTiles.length > 0) {
      const waterSurfaceY = -0.06;
      const vertexMap = new Map<number, number>();
      const positions: number[] = [];
      const indices: number[] = [];

      const getOrCreateVertex = (gx: number, gz: number): number => {
        const key = gz * (width + 1) + gx;
        const existing = vertexMap.get(key);
        if (existing !== undefined) return existing;

        const newIndex = positions.length / 3;
        positions.push(gx, waterSurfaceY, gz);
        vertexMap.set(key, newIndex);
        return newIndex;
      };

      for (const { tx, tz } of waterTiles) {
        // Shared 4 corners of tile quad (tx, tz):
        const v0 = getOrCreateVertex(tx, tz);
        const v1 = getOrCreateVertex(tx + 1, tz);
        const v2 = getOrCreateVertex(tx, tz + 1);
        const v3 = getOrCreateVertex(tx + 1, tz + 1);

        // Counter-clockwise triangles facing upward (+Y):
        indices.push(v0, v2, v1);
        indices.push(v1, v2, v3);
      }

      const waterGeom = new THREE.BufferGeometry();
      waterGeom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      waterGeom.setIndex(indices);
      waterGeom.computeVertexNormals();

      this.waterRippleTex = getWaterRippleTexture();
      this.waterRippleTex.repeat.set(width / 4, height / 4);

      let waterColorHex = 0x1873aa;
      let waterEmissiveHex = 0x0c3e5e;
      if (this.mapType === 'highland_kingdom') {
        waterColorHex = 0x178299;
        waterEmissiveHex = 0x09414e;
      } else if (this.mapType === 'riverlands') {
        waterColorHex = 0x19636b;
        waterEmissiveHex = 0x0d3c42;
      } else if (this.mapType === 'desert_oasis') {
        waterColorHex = 0x1ea59e;
        waterEmissiveHex = 0x0d5652;
      } else if (this.mapType === 'black_forest') {
        waterColorHex = 0x113b52;
        waterEmissiveHex = 0x07202e;
      }

      const waterMat = new THREE.MeshStandardMaterial({
        color: waterColorHex,
        emissive: waterEmissiveHex,
        emissiveIntensity: 0.22,
        bumpMap: this.waterRippleTex,
        bumpScale: 0.045,
        roughness: 0.12,
        metalness: 0.22,
        transparent: true,
        opacity: 0.88,
        depthWrite: false
      });

      this.waterMesh = new THREE.Mesh(waterGeom, waterMat);
      this.waterMesh.receiveShadow = true;
      this.group.add(this.waterMesh);

      // 3b. Dynamic River Caustics Overlay (Sunlight refractions dancing across riverbeds)
      this.waterCausticsTex = getWaterCausticsTexture();
      this.waterCausticsTex.repeat.set(width / 4.5, height / 4.5);
      const causticsMat = new THREE.MeshBasicMaterial({
        map: this.waterCausticsTex,
        transparent: true,
        opacity: 0.32,
        blending: THREE.AdditiveBlending,
        depthWrite: false
      });
      this.waterCausticsMesh = new THREE.Mesh(waterGeom.clone(), causticsMat);
      this.waterCausticsMesh.position.y = 0.003; // Layered just above base water
      this.group.add(this.waterCausticsMesh);

      // 3c. Dynamic Shoreline Water Foam Ribbons (Frothy surf where water meets land)
      const isWater = (gx: number, gz: number): boolean => {
        if (gx < 0 || gx >= width || gz < 0 || gz >= height) return false;
        return tiles[gz * width + gx].terrain === 'water';
      };

      const foamPositions: number[] = [];
      const foamUvs: number[] = [];
      const foamIndices: number[] = [];
      const foamY = waterSurfaceY + 0.007;

      const addFoamRibbon = (
        p0x: number, p0z: number, p1x: number, p1z: number,
        in0x: number, in0z: number, in1x: number, in1z: number
      ) => {
        const baseIdx = foamPositions.length / 3;
        // Inner water side (v = 0.0)
        foamPositions.push(in0x, foamY, in0z);
        foamUvs.push(0.0, 0.0);

        foamPositions.push(in1x, foamY, in1z);
        foamUvs.push(1.0, 0.0);

        // Shore crest side (v = 1.0)
        foamPositions.push(p0x, foamY, p0z);
        foamUvs.push(0.0, 1.0);

        foamPositions.push(p1x, foamY, p1z);
        foamUvs.push(1.0, 1.0);

        foamIndices.push(baseIdx, baseIdx + 2, baseIdx + 1);
        foamIndices.push(baseIdx + 1, baseIdx + 2, baseIdx + 3);
      };

      for (const { tx, tz } of waterTiles) {
        // North border
        if (!isWater(tx, tz - 1)) {
          addFoamRibbon(
            tx, tz - 0.06, tx + 1, tz - 0.06,
            tx, tz + 0.38, tx + 1, tz + 0.38
          );
        }
        // South border
        if (!isWater(tx, tz + 1)) {
          addFoamRibbon(
            tx, tz + 1.06, tx + 1, tz + 1.06,
            tx, tz + 0.62, tx + 1, tz + 0.62
          );
        }
        // West border
        if (!isWater(tx - 1, tz)) {
          addFoamRibbon(
            tx - 0.06, tz, tx - 0.06, tz + 1,
            tx + 0.38, tz, tx + 0.38, tz + 1
          );
        }
        // East border
        if (!isWater(tx + 1, tz)) {
          addFoamRibbon(
            tx + 1.06, tz, tx + 1.06, tz + 1,
            tx + 0.62, tz, tx + 0.62, tz + 1
          );
        }
      }

      if (foamPositions.length > 0) {
        const foamGeom = new THREE.BufferGeometry();
        foamGeom.setAttribute('position', new THREE.Float32BufferAttribute(foamPositions, 3));
        foamGeom.setAttribute('uv', new THREE.Float32BufferAttribute(foamUvs, 2));
        foamGeom.setIndex(foamIndices);
        foamGeom.computeVertexNormals();

        this.shorelineFoamTex = getShorelineFoamTexture();
        this.shorelineFoamMat = new THREE.MeshBasicMaterial({
          map: this.shorelineFoamTex,
          transparent: true,
          opacity: 0.76,
          blending: THREE.NormalBlending,
          depthWrite: false
        });

        this.shorelineFoamMesh = new THREE.Mesh(foamGeom, this.shorelineFoamMat);
        this.group.add(this.shorelineFoamMesh);
      }
    }

    // 4. 3D Mountain Massifs & Jagged Peak Crags (Towering Restricted Alpine Mountains)
    this.buildMountainMassifs(width, height, tiles);

    // 6. Multi-tiered Stylized Forest Trees & Natural Flora
    this.treesGroup = new THREE.Group();
    this.group.add(this.treesGroup);
    this.buildLushForestAndFlora(width, height, tiles);

    // 7. Detailed Resource Deposits (Gold Yellow crystal nuggets, timber, stone, berries)
    this.buildResourceDecorations(resourceNodes);

    // 8. Restricted Area Boundary Indicators (Cliff warnings & Rock cairns along mountain base)
    this.restrictedBorderGroup = new THREE.Group();
    this.group.add(this.restrictedBorderGroup);
    this.buildRestrictedAreaBoundaryMarkers(width, height, tiles);

    // 9. Territory Border Overlay Group
    this.borderLinesGroup = new THREE.Group();
    this.group.add(this.borderLinesGroup);
  }

  // -------------------------------------------------------------
  // MOUNTAIN MASSIFS (Natural 3D cliffs & elevations modeled via ground mesh)
  // Left clean without artificial square block meshes on mountain tops
  // -------------------------------------------------------------
  private buildMountainMassifs(_width: number, _height: number, _tiles: MapTile[]): void {
    // Mountain elevations, contours, and cliffs are modeled cleanly by the ground terrain mesh
  }

  // -------------------------------------------------------------
  // RESTRICTED AREA BOUNDARY MARKERS
  // -------------------------------------------------------------
  private buildRestrictedAreaBoundaryMarkers(width: number, height: number, tiles: MapTile[]): void {
    // Left clean to preserve crisp natural cliff edges
  }

  // -------------------------------------------------------------
  // LUSH FOREST TREES & NATURAL FLORA (Tiered Pines, Noble Oaks, Weeping Willows, Date Palms)
  // -------------------------------------------------------------
  private buildLushForestAndFlora(width: number, height: number, tiles: MapTile[]): void {
    const forestSpots: { pos: THREE.Vector3; isPrimary: boolean }[] = [];

    tiles.forEach((t, idx) => {
      const tx = idx % width;
      const tz = Math.floor(idx / width);

      if (t.terrain === 'forest') {
        const hash1 = Math.sin(idx * 12.9898 + 78.233) * 43758.5453;
        const jx1 = ((hash1 - Math.floor(hash1)) - 0.5) * 0.28;
        const hash2 = Math.sin(idx * 39.346 + 11.135) * 23421.631;
        const jz1 = ((hash2 - Math.floor(hash2)) - 0.5) * 0.28;

        // Primary mature canopy tree seated at exact terrain height
        const px1 = tx + 0.5 + jx1;
        const pz1 = tz + 0.5 + jz1;
        forestSpots.push({
          pos: new THREE.Vector3(px1, this.getElevationAt(px1, pz1), pz1),
          isPrimary: true
        });

        // Secondary companion tree/sapling on every forest tile to eliminate empty grid gaps
        const hash3 = Math.sin(idx * 71.182 + 55.432) * 31234.123;
        const jx2 = ((hash3 - Math.floor(hash3)) - 0.5) * 0.52;
        const hash4 = Math.sin(idx * 93.411 + 33.719) * 17892.456;
        const jz2 = ((hash4 - Math.floor(hash4)) - 0.5) * 0.52;
        const px2 = tx + 0.5 + jx2;
        const pz2 = tz + 0.5 + jz2;
        forestSpots.push({
          pos: new THREE.Vector3(px2, this.getElevationAt(px2, pz2), pz2),
          isPrimary: false
        });
      }
    });

    if (forestSpots.length === 0) return;

    const woodTex = getWoodPlankTexture();
    const trunkMat = new THREE.MeshStandardMaterial({
      map: woodTex,
      color: this.mapType === 'desert_oasis' ? 0x826543 : 0x5c3d25,
      roughness: 0.88,
      flatShading: false
    });

    const applyWindHook = (mat: THREE.MeshStandardMaterial) => {
      mat.onBeforeCompile = (shader) => {
        shader.uniforms.uTime = this.windUniforms.uTime;
        shader.vertexShader = `
          uniform float uTime;
          ${shader.vertexShader}
        `;
        shader.vertexShader = shader.vertexShader.replace(
          '#include <begin_vertex>',
          `
          #include <begin_vertex>
          float branchHeight = max(0.0, position.y);
          float windGust = sin(uTime * 2.2 + position.x * 2.0 + position.z * 1.5);
          float swayAmt = branchHeight * 0.045 * windGust;
          transformed.x += swayAmt;
          transformed.z += swayAmt * 0.6;
          `
        );
      };
    };

    // Helper: Billowing leafy crown (Oaks, Birches, Willows)
    const createBillowingCrown = (r: number) => {
      const geom = new THREE.IcosahedronGeometry(r, 2);
      const pos = geom.attributes.position;
      for (let i = 0; i < pos.count; i++) {
        const vx = pos.getX(i);
        const vy = pos.getY(i);
        const vz = pos.getZ(i);
        const len = Math.hypot(vx, vy, vz);
        if (len > 0.01) {
          const n = Math.sin(vx * 3.5) * Math.cos(vy * 3.5) * Math.sin(vz * 3.5) * 0.16;
          const s = 1.0 + n / len;
          pos.setXYZ(i, vx * s, vy * s, vz * s);
        }
      }
      geom.computeVertexNormals();
      return geom;
    };

    // Helper: Scalloped conifer skirts with undulating needle lobes
    const createScallopedBough = (bottomR: number, height: number, segs = 14) => {
      const geom = new THREE.ConeGeometry(bottomR, height, segs, 2);
      const pos = geom.attributes.position;
      for (let i = 0; i < pos.count; i++) {
        const y = pos.getY(i);
        if (y < -height * 0.28) {
          const x = pos.getX(i);
          const z = pos.getZ(i);
          const angle = Math.atan2(z, x);
          const wave = 1.0 + 0.26 * Math.sin(angle * 7);
          pos.setX(i, x * wave);
          pos.setZ(i, z * wave);
          pos.setY(i, y - 0.08 * Math.sin(angle * 7));
        }
      }
      geom.computeVertexNormals();
      return geom;
    };

    // ==============================================================
    // 1. DESERT OASIS: Date Palms & Flat-Topped Umbrella Acacias
    // ==============================================================
    if (this.mapType === 'desert_oasis') {
      const palmTex = getPalmFrondTexture();
      const acaciaTex = getAcaciaFoliageTexture();

      const palmSpots: { pos: THREE.Vector3; isPrimary: boolean }[] = [];
      const acaciaSpots: { pos: THREE.Vector3; isPrimary: boolean }[] = [];
      forestSpots.forEach((spot, idx) => {
        if (idx % 3 === 0) acaciaSpots.push(spot);
        else palmSpots.push(spot);
      });

      // Date Palms (Slender curved trunk + radiating 10-blade arching feather fronds + dates cluster)
      if (palmSpots.length > 0) {
        const palmTrunkGeom = new THREE.CylinderGeometry(0.11, 0.22, 2.4, 8);
        const trunkPos = palmTrunkGeom.attributes.position;
        for (let i = 0; i < trunkPos.count; i++) {
          const y = trunkPos.getY(i);
          if (y > 0) {
            const curve = Math.pow(y / 2.4, 2) * 0.22;
            trunkPos.setX(i, trunkPos.getX(i) + curve);
          }
        }
        palmTrunkGeom.translate(0, 1.2, 0);
        palmTrunkGeom.computeVertexNormals();

        const palmMat = new THREE.MeshStandardMaterial({
          map: palmTex,
          color: 0x4f8e32,
          roughness: 0.76,
          side: THREE.DoubleSide
        });
        applyWindHook(palmMat);

        // Radiant 10-blade arched drooping palm crown
        const createPalmCrownGeom = () => {
          const geom = new THREE.BufferGeometry();
          const vertices: number[] = [];
          const normals: number[] = [];
          const uvs: number[] = [];
          const indices: number[] = [];

          const numFronds = 10;
          const segments = 5;

          for (let f = 0; f < numFronds; f++) {
            const angle = (f / numFronds) * Math.PI * 2;
            const cosA = Math.cos(angle);
            const sinA = Math.sin(angle);
            const frondLen = 1.65 + (f % 3) * 0.18;
            const droopPower = 1.15 + (f % 2) * 0.25;
            const startIndex = vertices.length / 3;

            for (let s = 0; s <= segments; s++) {
              const t = s / segments;
              const r = t * frondLen;
              // Arch up initially, then droop down gracefully
              const y = 2.3 + Math.sin(t * Math.PI * 0.65) * 0.42 - Math.pow(t, 2.0) * droopPower;
              // Leaf width tapers at base and tip
              const w = Math.sin(t * Math.PI) * 0.58;

              const px = -sinA * (w * 0.5);
              const pz = cosA * (w * 0.5);

              vertices.push(cosA * r + px, y, sinA * r + pz);
              normals.push(0, 1, 0);
              uvs.push(0, t);

              vertices.push(cosA * r - px, y, sinA * r - pz);
              normals.push(0, 1, 0);
              uvs.push(1, t);

              if (s < segments) {
                const i0 = startIndex + s * 2;
                const i1 = startIndex + s * 2 + 1;
                const i2 = startIndex + (s + 1) * 2;
                const i3 = startIndex + (s + 1) * 2 + 1;
                indices.push(i0, i2, i1);
                indices.push(i1, i2, i3);
                // Double-sided back faces so visible from below
                indices.push(i0, i1, i2);
                indices.push(i1, i3, i2);
              }
            }
          }

          geom.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
          geom.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
          geom.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
          geom.setIndex(indices);
          geom.computeVertexNormals();
          return geom;
        };

        const palmCrownGeom = createPalmCrownGeom();
        const palmDatesGeom = new THREE.DodecahedronGeometry(0.32, 1);
        palmDatesGeom.translate(0, 2.22, 0);

        const datesMat = new THREE.MeshStandardMaterial({
          color: 0x854d0e,
          roughness: 0.72
        });

        const instPalmTrunk = new THREE.InstancedMesh(palmTrunkGeom, trunkMat, palmSpots.length);
        const instPalmCrown = new THREE.InstancedMesh(palmCrownGeom, palmMat, palmSpots.length);
        const instPalmDates = new THREE.InstancedMesh(palmDatesGeom, datesMat, palmSpots.length);

        const dummy = new THREE.Object3D();
        palmSpots.forEach((spot, idx) => {
          dummy.position.set(spot.pos.x, spot.pos.y, spot.pos.z);
          const baseSc = spot.isPrimary ? 1.0 : 0.68;
          const sc = baseSc * (0.9 + ((idx * 17) % 25) * 0.012);
          dummy.scale.set(sc, sc * (1.0 + ((idx * 7) % 15) * 0.01), sc);
          dummy.rotation.y = ((idx * 61) % 360) * (Math.PI / 180);
          dummy.updateMatrix();

          instPalmTrunk.setMatrixAt(idx, dummy.matrix);
          instPalmCrown.setMatrixAt(idx, dummy.matrix);
          instPalmDates.setMatrixAt(idx, dummy.matrix);
        });

        instPalmTrunk.instanceMatrix.needsUpdate = true;
        instPalmCrown.instanceMatrix.needsUpdate = true;
        instPalmDates.instanceMatrix.needsUpdate = true;
        instPalmTrunk.castShadow = true;
        instPalmCrown.castShadow = true;

        this.treesGroup.add(instPalmTrunk);
        this.treesGroup.add(instPalmCrown);
        this.treesGroup.add(instPalmDates);
      }

      // Umbrella Acacias (Flat-topped horizontal savanna discs)
      if (acaciaSpots.length > 0) {
        const aTrunkGeom = new THREE.CylinderGeometry(0.14, 0.24, 1.8, 6);
        aTrunkGeom.translate(0, 0.9, 0);

        const aCrownGeom1 = new THREE.CylinderGeometry(1.35, 0.95, 0.28, 10);
        aCrownGeom1.translate(0, 2.05, 0);
        const aCrownGeom2 = new THREE.CylinderGeometry(0.85, 0.6, 0.24, 8);
        aCrownGeom2.translate(-0.45, 1.75, 0.3);
        const aCrownGeom3 = new THREE.CylinderGeometry(0.7, 0.5, 0.22, 8);
        aCrownGeom3.translate(0.42, 1.55, -0.28);

        const acaciaMat = new THREE.MeshStandardMaterial({
          map: acaciaTex,
          color: 0x5c873a,
          roughness: 0.82
        });
        applyWindHook(acaciaMat);

        const instATrunk = new THREE.InstancedMesh(aTrunkGeom, trunkMat, acaciaSpots.length);
        const instACrown1 = new THREE.InstancedMesh(aCrownGeom1, acaciaMat, acaciaSpots.length);
        const instACrown2 = new THREE.InstancedMesh(aCrownGeom2, acaciaMat, acaciaSpots.length);
        const instACrown3 = new THREE.InstancedMesh(aCrownGeom3, acaciaMat, acaciaSpots.length);

        const dummy = new THREE.Object3D();
        acaciaSpots.forEach((spot, idx) => {
          dummy.position.set(spot.pos.x, spot.pos.y, spot.pos.z);
          const baseSc = spot.isPrimary ? 1.0 : 0.68;
          const sc = baseSc * (0.88 + ((idx * 23) % 25) * 0.012);
          dummy.scale.set(sc, sc, sc);
          dummy.rotation.y = ((idx * 47) % 360) * (Math.PI / 180);
          dummy.updateMatrix();

          instATrunk.setMatrixAt(idx, dummy.matrix);
          instACrown1.setMatrixAt(idx, dummy.matrix);
          instACrown2.setMatrixAt(idx, dummy.matrix);
          instACrown3.setMatrixAt(idx, dummy.matrix);
        });

        instATrunk.instanceMatrix.needsUpdate = true;
        instACrown1.instanceMatrix.needsUpdate = true;
        instACrown2.instanceMatrix.needsUpdate = true;
        instACrown3.instanceMatrix.needsUpdate = true;
        instATrunk.castShadow = true;
        instACrown1.castShadow = true;

        this.treesGroup.add(instATrunk);
        this.treesGroup.add(instACrown1);
        this.treesGroup.add(instACrown2);
        this.treesGroup.add(instACrown3);
      }
      return;
    }

    // ==============================================================
    // 2. RIVERLANDS: Weeping Willows & Columnar River Cypress
    // ==============================================================
    if (this.mapType === 'riverlands') {
      const willowTex = getWillowFoliageTexture();
      const foliageTex = getFoliageTexture();

      const willowSpots: { pos: THREE.Vector3; isPrimary: boolean }[] = [];
      const cypressSpots: { pos: THREE.Vector3; isPrimary: boolean }[] = [];
      forestSpots.forEach((spot, idx) => {
        if (idx % 2 === 0) willowSpots.push(spot);
        else cypressSpots.push(spot);
      });

      // Weeping Willows (Cascading pendulous leaf domes with drooping tendril skirts)
      if (willowSpots.length > 0) {
        const wTrunkGeom = new THREE.CylinderGeometry(0.2, 0.36, 1.5, 8);
        wTrunkGeom.translate(0, 0.75, 0);

        // Broad billowing willow canopy dome
        const wDomeGeom = createBillowingCrown(1.35);
        wDomeGeom.scale(1.22, 0.85, 1.22);
        wDomeGeom.translate(0, 1.95, 0);

        // Cascading pendulous curtain skirts
        const createWillowSkirt = (topR: number, botR: number, height: number, yOffset: number) => {
          const geom = new THREE.CylinderGeometry(topR, botR, height, 16, 2, true);
          const pos = geom.attributes.position;
          for (let i = 0; i < pos.count; i++) {
            const y = pos.getY(i);
            const x = pos.getX(i);
            const z = pos.getZ(i);
            const angle = Math.atan2(z, x);
            if (y < 0) {
              const droop = Math.sin(angle * 8) * 0.22;
              pos.setY(i, y + droop);
              pos.setX(i, x * (1.0 + 0.12 * Math.cos(angle * 8)));
              pos.setZ(i, z * (1.0 + 0.12 * Math.cos(angle * 8)));
            }
          }
          geom.translate(0, yOffset, 0);
          geom.computeVertexNormals();
          return geom;
        };

        const wSkirt1Geom = createWillowSkirt(1.2, 1.6, 1.35, 1.45);
        const wSkirt2Geom = createWillowSkirt(0.9, 1.3, 1.1, 1.8);

        const willowMat = new THREE.MeshStandardMaterial({
          map: willowTex,
          color: 0x4e8538,
          roughness: 0.78,
          side: THREE.DoubleSide
        });
        applyWindHook(willowMat);

        const instWTrunk = new THREE.InstancedMesh(wTrunkGeom, trunkMat, willowSpots.length);
        const instWDome = new THREE.InstancedMesh(wDomeGeom, willowMat, willowSpots.length);
        const instWSkirt1 = new THREE.InstancedMesh(wSkirt1Geom, willowMat, willowSpots.length);
        const instWSkirt2 = new THREE.InstancedMesh(wSkirt2Geom, willowMat, willowSpots.length);

        const dummy = new THREE.Object3D();
        willowSpots.forEach((spot, idx) => {
          dummy.position.set(spot.pos.x, spot.pos.y, spot.pos.z);
          const baseSc = spot.isPrimary ? 1.0 : 0.68;
          const sc = baseSc * (0.92 + ((idx * 19) % 25) * 0.012);
          dummy.scale.set(sc * 1.15, sc * 0.95, sc * 1.15);
          dummy.rotation.y = ((idx * 37) % 360) * (Math.PI / 180);
          dummy.updateMatrix();

          instWTrunk.setMatrixAt(idx, dummy.matrix);
          instWDome.setMatrixAt(idx, dummy.matrix);
          instWSkirt1.setMatrixAt(idx, dummy.matrix);
          instWSkirt2.setMatrixAt(idx, dummy.matrix);
        });

        instWTrunk.instanceMatrix.needsUpdate = true;
        instWDome.instanceMatrix.needsUpdate = true;
        instWSkirt1.instanceMatrix.needsUpdate = true;
        instWSkirt2.instanceMatrix.needsUpdate = true;
        instWTrunk.castShadow = true;
        instWDome.castShadow = true;

        this.treesGroup.add(instWTrunk);
        this.treesGroup.add(instWDome);
        this.treesGroup.add(instWSkirt1);
        this.treesGroup.add(instWSkirt2);
      }

      // Columnar River Cypress (3-Tiered flame-shaped spires)
      if (cypressSpots.length > 0) {
        const cyTrunkGeom = new THREE.CylinderGeometry(0.12, 0.2, 1.4, 6);
        cyTrunkGeom.translate(0, 0.7, 0);

        const cyTier1 = createScallopedBough(0.72, 1.15, 10);
        cyTier1.translate(0, 1.1, 0);
        const cyTier2 = createScallopedBough(0.58, 1.25, 10);
        cyTier2.translate(0, 1.8, 0);
        const cyTier3 = createScallopedBough(0.38, 1.35, 10);
        cyTier3.translate(0, 2.55, 0);

        const cyMat = new THREE.MeshStandardMaterial({
          map: foliageTex,
          color: 0x2e5c26,
          roughness: 0.78
        });
        applyWindHook(cyMat);

        const instCyTrunk = new THREE.InstancedMesh(cyTrunkGeom, trunkMat, cypressSpots.length);
        const instCyTier1 = new THREE.InstancedMesh(cyTier1, cyMat, cypressSpots.length);
        const instCyTier2 = new THREE.InstancedMesh(cyTier2, cyMat, cypressSpots.length);
        const instCyTier3 = new THREE.InstancedMesh(cyTier3, cyMat, cypressSpots.length);

        const dummy = new THREE.Object3D();
        cypressSpots.forEach((spot, idx) => {
          dummy.position.set(spot.pos.x, spot.pos.y, spot.pos.z);
          const baseSc = spot.isPrimary ? 1.0 : 0.68;
          const sc = baseSc * (0.88 + ((idx * 29) % 25) * 0.012);
          dummy.scale.set(sc, sc * 1.15, sc);
          dummy.rotation.y = ((idx * 53) % 360) * (Math.PI / 180);
          dummy.updateMatrix();

          instCyTrunk.setMatrixAt(idx, dummy.matrix);
          instCyTier1.setMatrixAt(idx, dummy.matrix);
          instCyTier2.setMatrixAt(idx, dummy.matrix);
          instCyTier3.setMatrixAt(idx, dummy.matrix);
        });

        instCyTrunk.instanceMatrix.needsUpdate = true;
        instCyTier1.instanceMatrix.needsUpdate = true;
        instCyTier2.instanceMatrix.needsUpdate = true;
        instCyTier3.instanceMatrix.needsUpdate = true;
        instCyTrunk.castShadow = true;
        instCyTier1.castShadow = true;

        this.treesGroup.add(instCyTrunk);
        this.treesGroup.add(instCyTier1);
        this.treesGroup.add(instCyTier2);
        this.treesGroup.add(instCyTier3);
      }
      return;
    }

    // ==============================================================
    // 3. HIGHLAND KINGDOM / BLACK FOREST / GREEN FRONTIER
    // ==============================================================
    const foliageTex = getFoliageTexture();
    const pineNeedleTex = getPineNeedleTexture();

    // Highland & Black Forest have dominant pines; Green Frontier has dominant Oaks
    const isTaiga = this.mapType === 'highland_kingdom' || this.mapType === 'black_forest';
    const coniferSpots: { pos: THREE.Vector3; isPrimary: boolean }[] = [];
    const oakSpots: { pos: THREE.Vector3; isPrimary: boolean }[] = [];

    forestSpots.forEach((spot, idx) => {
      if (isTaiga) {
        if (idx % 4 === 0) oakSpots.push(spot);
        else coniferSpots.push(spot);
      } else {
        if (idx % 3 === 0) coniferSpots.push(spot);
        else oakSpots.push(spot);
      }
    });

    // Conifers (5-Tiered Spruce / Scots Pine / Colossal Black Pines)
    if (coniferSpots.length > 0) {
      const cTrunkGeom = new THREE.CylinderGeometry(0.14, 0.26, 1.7, 8);
      cTrunkGeom.translate(0, 0.75, 0);

      const cTier1 = createScallopedBough(1.25, 0.95);
      cTier1.translate(0, 1.05, 0);
      const cTier2 = createScallopedBough(1.0, 0.9);
      cTier2.translate(0, 1.65, 0);
      const cTier3 = createScallopedBough(0.75, 0.85);
      cTier3.translate(0, 2.2, 0);
      const cTier4 = createScallopedBough(0.52, 0.8);
      cTier4.translate(0, 2.75, 0);
      const cTier5 = createScallopedBough(0.28, 0.7);
      cTier5.translate(0, 3.25, 0);

      let pColor1 = 0x245422;
      let pColor2 = 0x32692f;
      let pColor3 = 0x407f3d;
      let pColor4 = 0x4f944b;
      let pColor5 = 0x60aa5c;

      if (this.mapType === 'highland_kingdom') {
        pColor1 = 0x1b3d1b; // Cold alpine spruce
        pColor2 = 0x264d27;
        pColor3 = 0x346336;
        pColor4 = 0x457d47;
        pColor5 = 0x569658;
      } else if (this.mapType === 'black_forest') {
        pColor1 = 0x0f2413; // Deep ancient black pine
        pColor2 = 0x16331a;
        pColor3 = 0x1f4524;
        pColor4 = 0x2a5930;
        pColor5 = 0x376f3f;
      }

      const coniferMat1 = new THREE.MeshStandardMaterial({ map: pineNeedleTex, color: pColor1, roughness: 0.82 });
      const coniferMat2 = new THREE.MeshStandardMaterial({ map: pineNeedleTex, color: pColor2, roughness: 0.8 });
      const coniferMat3 = new THREE.MeshStandardMaterial({ map: pineNeedleTex, color: pColor3, roughness: 0.78 });
      const coniferMat4 = new THREE.MeshStandardMaterial({ map: pineNeedleTex, color: pColor4, roughness: 0.75 });
      const coniferMat5 = new THREE.MeshStandardMaterial({ map: pineNeedleTex, color: pColor5, roughness: 0.72 });

      applyWindHook(coniferMat1);
      applyWindHook(coniferMat2);
      applyWindHook(coniferMat3);
      applyWindHook(coniferMat4);
      applyWindHook(coniferMat5);

      const instCTrunk = new THREE.InstancedMesh(cTrunkGeom, trunkMat, coniferSpots.length);
      const instCTier1 = new THREE.InstancedMesh(cTier1, coniferMat1, coniferSpots.length);
      const instCTier2 = new THREE.InstancedMesh(cTier2, coniferMat2, coniferSpots.length);
      const instCTier3 = new THREE.InstancedMesh(cTier3, coniferMat3, coniferSpots.length);
      const instCTier4 = new THREE.InstancedMesh(cTier4, coniferMat4, coniferSpots.length);
      const instCTier5 = new THREE.InstancedMesh(cTier5, coniferMat5, coniferSpots.length);

      const dummy = new THREE.Object3D();
      coniferSpots.forEach((spot, idx) => {
        dummy.position.set(spot.pos.x, spot.pos.y, spot.pos.z);
        const baseSc = spot.isPrimary
          ? (this.mapType === 'black_forest' ? 1.25 : 0.95)
          : (this.mapType === 'black_forest' ? 0.78 : 0.65);
        const scale = baseSc * (0.92 + ((idx * 23) % 25) * 0.012);
        dummy.scale.set(scale, scale * (0.96 + ((idx * 7) % 20) * 0.01), scale);
        dummy.rotation.y = ((idx * 47) % 360) * (Math.PI / 180);
        dummy.updateMatrix();

        instCTrunk.setMatrixAt(idx, dummy.matrix);
        instCTier1.setMatrixAt(idx, dummy.matrix);
        instCTier2.setMatrixAt(idx, dummy.matrix);
        instCTier3.setMatrixAt(idx, dummy.matrix);
        instCTier4.setMatrixAt(idx, dummy.matrix);
        instCTier5.setMatrixAt(idx, dummy.matrix);
      });

      instCTrunk.instanceMatrix.needsUpdate = true;
      instCTier1.instanceMatrix.needsUpdate = true;
      instCTier2.instanceMatrix.needsUpdate = true;
      instCTier3.instanceMatrix.needsUpdate = true;
      instCTier4.instanceMatrix.needsUpdate = true;
      instCTier5.instanceMatrix.needsUpdate = true;
      instCTrunk.castShadow = true;
      instCTier1.castShadow = true;

      this.treesGroup.add(instCTrunk);
      this.treesGroup.add(instCTier1);
      this.treesGroup.add(instCTier2);
      this.treesGroup.add(instCTier3);
      this.treesGroup.add(instCTier4);
      this.treesGroup.add(instCTier5);
    }

    // Broadleaf Oaks / Birches (4-Tiered billowing canopies)
    if (oakSpots.length > 0) {
      const oTrunkGeom = new THREE.CylinderGeometry(0.18, 0.3, 1.4, 8);
      oTrunkGeom.translate(0, 0.7, 0);

      const oCrown1Geom = createBillowingCrown(1.05);
      oCrown1Geom.translate(0, 1.68, 0);
      const oCrown2Geom = createBillowingCrown(0.85);
      oCrown2Geom.translate(-0.46, 1.45, 0.28);
      const oCrown3Geom = createBillowingCrown(0.82);
      oCrown3Geom.translate(0.44, 1.48, -0.25);
      const oCrown4Geom = createBillowingCrown(0.72);
      oCrown4Geom.translate(0.12, 1.95, 0.2);

      let oakColor1 = 0x3b6e2d;
      let oakColor2 = 0x4e8d3b;
      let oakColor3 = 0x5ea846;
      let oakColor4 = 0x6ec053;

      if (this.mapType === 'black_forest') {
        oakColor1 = 0x26471e; // Gnarled dark elder oak
        oakColor2 = 0x335928;
        oakColor3 = 0x3f6e32;
        oakColor4 = 0x4d853e;
      }

      const oakMat1 = new THREE.MeshStandardMaterial({ map: foliageTex, color: oakColor1, roughness: 0.82 });
      const oakMat2 = new THREE.MeshStandardMaterial({ map: foliageTex, color: oakColor2, roughness: 0.78 });
      const oakMat3 = new THREE.MeshStandardMaterial({ map: foliageTex, color: oakColor3, roughness: 0.75 });
      const oakMat4 = new THREE.MeshStandardMaterial({ map: foliageTex, color: oakColor4, roughness: 0.72 });

      applyWindHook(oakMat1);
      applyWindHook(oakMat2);
      applyWindHook(oakMat3);
      applyWindHook(oakMat4);

      const instOTrunk = new THREE.InstancedMesh(oTrunkGeom, trunkMat, oakSpots.length);
      const instOCrown1 = new THREE.InstancedMesh(oCrown1Geom, oakMat1, oakSpots.length);
      const instOCrown2 = new THREE.InstancedMesh(oCrown2Geom, oakMat2, oakSpots.length);
      const instOCrown3 = new THREE.InstancedMesh(oCrown3Geom, oakMat3, oakSpots.length);
      const instOCrown4 = new THREE.InstancedMesh(oCrown4Geom, oakMat4, oakSpots.length);

      const dummy = new THREE.Object3D();
      oakSpots.forEach((spot, idx) => {
        dummy.position.set(spot.pos.x, spot.pos.y, spot.pos.z);
        const baseSc = spot.isPrimary ? 1.0 : 0.68;
        const scale = baseSc * (0.9 + ((idx * 19) % 25) * 0.012);
        dummy.scale.set(scale, scale, scale);
        dummy.rotation.y = ((idx * 53) % 360) * (Math.PI / 180);
        dummy.updateMatrix();

        instOTrunk.setMatrixAt(idx, dummy.matrix);
        instOCrown1.setMatrixAt(idx, dummy.matrix);
        instOCrown2.setMatrixAt(idx, dummy.matrix);
        instOCrown3.setMatrixAt(idx, dummy.matrix);
        instOCrown4.setMatrixAt(idx, dummy.matrix);
      });

      instOTrunk.instanceMatrix.needsUpdate = true;
      instOCrown1.instanceMatrix.needsUpdate = true;
      instOCrown2.instanceMatrix.needsUpdate = true;
      instOCrown3.instanceMatrix.needsUpdate = true;
      instOCrown4.instanceMatrix.needsUpdate = true;
      instOTrunk.castShadow = true;
      instOCrown1.castShadow = true;

      this.treesGroup.add(instOTrunk);
      this.treesGroup.add(instOCrown1);
      this.treesGroup.add(instOCrown2);
      this.treesGroup.add(instOCrown3);
      this.treesGroup.add(instOCrown4);
    }
  }

  // -------------------------------------------------------------
  // RESOURCE DEPOSITS (Gold crystal nuggets, timber, stone, forage berries)
  // -------------------------------------------------------------
  private buildResourceDecorations(nodes: ResourceNodeData[]): void {
    const stoneGeom = new THREE.DodecahedronGeometry(0.68, 1);
    const stoneMat = new THREE.MeshStandardMaterial({ color: 0x94a3b8, roughness: 0.85, flatShading: false });

    // Radiant, gleaming Pure Gold Yellow Material
    const goldYellowMat = new THREE.MeshStandardMaterial({
      color: 0xffd700, // Brilliant Pure Gold Yellow
      roughness: 0.15,
      metalness: 0.92,
      emissive: 0x553d00, // Warm golden luminescence
      flatShading: false
    });
    const bedrockMat = new THREE.MeshStandardMaterial({
      color: 0x334155,
      roughness: 0.9,
      flatShading: false
    });

    const foliageTex = getFoliageTexture();
    const foodGeom = new THREE.DodecahedronGeometry(0.55, 1);
    const foodMat = new THREE.MeshStandardMaterial({
      map: foliageTex,
      color: 0x1f541b,
      roughness: 0.82,
      flatShading: false
    });
    const berryMat = new THREE.MeshStandardMaterial({
      color: 0xef4444, // Bright ruby red
      roughness: 0.35,
      metalness: 0.15,
      flatShading: false
    });

    nodes.forEach(node => {
      let obj: THREE.Object3D;

      if (node.type === 'stone') {
        const stoneGroup = new THREE.Group();
        const mainStone = new THREE.Mesh(stoneGeom, stoneMat);
        mainStone.scale.set(1.3, 0.9, 1.2);
        mainStone.castShadow = true;
        stoneGroup.add(mainStone);

        const subStone1 = new THREE.Mesh(stoneGeom, stoneMat);
        subStone1.position.set(0.35, -0.15, 0.3);
        subStone1.scale.set(0.5, 0.5, 0.5);
        stoneGroup.add(subStone1);
        obj = stoneGroup;
      } else if (node.type === 'metal') {
        // Gleaming Gold Mine / Vein Deposit
        const goldGroup = new THREE.Group();

        // Dark mineral stone base / bedrock
        const rockBase = new THREE.Mesh(new THREE.CylinderGeometry(0.7, 0.85, 0.22, 6), bedrockMat);
        rockBase.position.y = -0.12;
        rockBase.castShadow = true;
        goldGroup.add(rockBase);

        // Central towering Gold crystal nugget
        const mainGold = new THREE.Mesh(new THREE.OctahedronGeometry(0.68, 0), goldYellowMat);
        mainGold.scale.set(1.2, 1.55, 1.2);
        mainGold.position.y = 0.26;
        mainGold.rotation.y = Math.PI / 6;
        mainGold.castShadow = true;
        goldGroup.add(mainGold);

        // Surrounding golden crystal facets
        const sub1 = new THREE.Mesh(new THREE.OctahedronGeometry(0.35, 0), goldYellowMat);
        sub1.position.set(0.42, 0.1, 0.3);
        sub1.rotation.set(0.3, 0.5, -0.2);
        sub1.castShadow = true;
        goldGroup.add(sub1);

        const sub2 = new THREE.Mesh(new THREE.OctahedronGeometry(0.32, 0), goldYellowMat);
        sub2.position.set(-0.38, 0.08, -0.25);
        sub2.rotation.set(-0.4, 0.2, 0.5);
        sub2.castShadow = true;
        goldGroup.add(sub2);

        const sub3 = new THREE.Mesh(new THREE.OctahedronGeometry(0.28, 0), goldYellowMat);
        sub3.position.set(-0.25, 0.06, 0.38);
        sub3.rotation.set(0.5, -0.4, 0.1);
        sub3.castShadow = true;
        goldGroup.add(sub3);

        obj = goldGroup;
      } else if (node.type === 'wood') {
        // Efficient raycast hit proxy (visuals already rendered via instancing in buildLushForestAndFlora)
        const proxyGeom = new THREE.CylinderGeometry(0.45, 0.45, 2.2, 5);
        const proxyMat = new THREE.MeshBasicMaterial({ visible: false });
        const proxy = new THREE.Mesh(proxyGeom, proxyMat);
        proxy.position.set(node.x + 0.5, 1.1, node.y + 0.5);
        proxy.userData = { entityType: 'resource', entityId: node.id, resourceType: 'wood' };
        this.resourceMeshes.set(node.id, proxy);
        this.group.add(proxy);
        return;
      } else {
        // Forage Bush with Red Berries
        const foodGroup = new THREE.Group();
        const bush = new THREE.Mesh(foodGeom, foodMat);
        bush.scale.set(1.1, 0.9, 1.1);
        bush.castShadow = true;
        foodGroup.add(bush);

        // Berry clusters
        const berryGeom = new THREE.SphereGeometry(0.12, 4, 4);
        const berryOffsets = [
          [0.25, 0.25, 0.2], [-0.25, 0.2, 0.22],
          [0.1, 0.35, -0.25], [-0.15, 0.15, -0.28],
          [0, 0.42, 0.05]
        ];
        berryOffsets.forEach(([bx, by, bz]) => {
          const berry = new THREE.Mesh(berryGeom, berryMat);
          berry.position.set(bx, by, bz);
          foodGroup.add(berry);
        });

        obj = foodGroup;
      }

      const nodeGroundY = this.getElevationAt(node.x + 0.5, node.y + 0.5);
      obj.position.set(node.x + 0.5, nodeGroundY + 0.2, node.y + 0.5);

      // Tag for raycasting
      obj.userData = { entityType: 'resource', entityId: node.id, resourceType: node.type };
      // Also tag all children so deep raycasting finds it immediately
      obj.traverse((child: any) => {
        child.userData = { entityType: 'resource', entityId: node.id, resourceType: node.type };
      });

      this.resourceMeshes.set(node.id, obj);
      this.group.add(obj);
    });
  }

  // -------------------------------------------------------------
  // ANIMATED LIVING WATER & WIND IN RENDER LOOP
  // -------------------------------------------------------------
  public update(time: number, dt: number): void {
    // 1. Water surface wave opacity and flowing current ripple animation
    if (this.waterMesh && (this.waterMesh.material as THREE.MeshStandardMaterial)) {
      (this.waterMesh.material as THREE.MeshStandardMaterial).opacity = 0.82 + Math.sin(time * 2.0) * 0.04;
    }
    if (this.waterRippleTex) {
      this.waterRippleTex.offset.x = (time * 0.015) % 1.0;
      this.waterRippleTex.offset.y = (time * 0.009) % 1.0;
    }

    // 2. Dynamic River Caustics (Opposing fluid current drift and solar shimmer pulse)
    if (this.waterCausticsTex && this.waterCausticsMesh) {
      this.waterCausticsTex.offset.x = (-time * 0.012) % 1.0;
      this.waterCausticsTex.offset.y = (time * 0.016) % 1.0;
      (this.waterCausticsMesh.material as THREE.MeshBasicMaterial).opacity = 0.28 + Math.sin(time * 2.4) * 0.08;
    }

    // 3. Dynamic Shoreline Water Foam (Lapping surf and frothy lateral drift)
    if (this.shorelineFoamMat && this.shorelineFoamTex) {
      this.shorelineFoamMat.opacity = 0.64 + Math.sin(time * 3.2) * 0.20;
      this.shorelineFoamTex.offset.x = (time * 0.032) % 1.0;
    }

    // 4. Wind Physics Uniform for Swaying Forest Canopies
    this.windUniforms.uTime.value = time;
  }

  // Hide depleted instanced forest trees on a cleared wood tile
  private clearedWoodSet: Set<string> = new Set();
  private forestInstanceLookup: Map<string, { mesh: THREE.InstancedMesh; index: number }[]> | null = null;

  public clearWoodTile(tx: number, tz: number): void {
    const key = `${tx},${tz}`;
    if (this.clearedWoodSet.has(key)) return;
    this.clearedWoodSet.add(key);

    if (!this.forestInstanceLookup) {
      this.forestInstanceLookup = new Map();
      const tmpMat = new THREE.Matrix4();
      const tmpPos = new THREE.Vector3();
      this.group.traverse((child) => {
        if ((child as THREE.InstancedMesh).isInstancedMesh) {
          const im = child as THREE.InstancedMesh;
          for (let i = 0; i < im.count; i++) {
            im.getMatrixAt(i, tmpMat);
            tmpPos.setFromMatrixPosition(tmpMat);
            const tkey = `${Math.floor(tmpPos.x)},${Math.floor(tmpPos.z)}`;
            let list = this.forestInstanceLookup!.get(tkey);
            if (!list) {
              list = [];
              this.forestInstanceLookup!.set(tkey, list);
            }
            list.push({ mesh: im, index: i });
          }
        }
      });
    }

    const entries = this.forestInstanceLookup.get(key);
    if (entries) {
      const zero = new THREE.Matrix4().makeScale(0, 0, 0);
      const dirtyMeshes = new Set<THREE.InstancedMesh>();
      for (const e of entries) {
        e.mesh.setMatrixAt(e.index, zero);
        dirtyMeshes.add(e.mesh);
      }
      for (const m of dirtyMeshes) {
        m.instanceMatrix.needsUpdate = true;
      }
    }
  }

  // Update glowing civilization territory borders on the terrain (4 edges, player colors, terrain Y, proper disposal)
  public updateTerritoryBorders(tiles: MapTile[], playerColors: Map<string, string>): void {
    while (this.borderLinesGroup.children.length > 0) {
      const child = this.borderLinesGroup.children[0] as THREE.LineSegments;
      this.borderLinesGroup.remove(child);
      if (child.geometry) child.geometry.dispose();
      if (child.material) {
        if (Array.isArray(child.material)) child.material.forEach(m => m.dispose());
        else child.material.dispose();
      }
    }

    const teamColorMap = new Map<number, string>();
    for (const tile of tiles) {
      if (tile.territoryTeam && tile.territoryOwnerId && !teamColorMap.has(tile.territoryTeam)) {
        const c = playerColors.get(tile.territoryOwnerId);
        if (c) teamColorMap.set(tile.territoryTeam, c);
      }
    }

    const segmentsByTeam = new Map<number, number[]>();
    const pushSeg = (team: number, x1: number, z1: number, x2: number, z2: number) => {
      let arr = segmentsByTeam.get(team);
      if (!arr) {
        arr = [];
        segmentsByTeam.set(team, arr);
      }
      const y1 = this.getElevationAt(x1, z1) + 0.14;
      const y2 = this.getElevationAt(x2, z2) + 0.14;
      arr.push(x1, y1, z1, x2, y2, z2);
    };

    for (let y = 0; y < this.height; y++) {
      for (let x = 0; x < this.width; x++) {
        const curr = tiles[y * this.width + x];
        const t = curr?.territoryTeam;
        if (!t) continue;
        // Left edge
        if (x === 0 || tiles[y * this.width + (x - 1)]?.territoryTeam !== t) {
          pushSeg(t, x, y, x, y + 1);
        }
        // Right edge
        if (x === this.width - 1 || tiles[y * this.width + (x + 1)]?.territoryTeam !== t) {
          pushSeg(t, x + 1, y, x + 1, y + 1);
        }
        // Top edge
        if (y === 0 || tiles[(y - 1) * this.width + x]?.territoryTeam !== t) {
          pushSeg(t, x, y, x + 1, y);
        }
        // Bottom edge
        if (y === this.height - 1 || tiles[(y + 1) * this.width + x]?.territoryTeam !== t) {
          pushSeg(t, x, y + 1, x + 1, y + 1);
        }
      }
    }

    for (const [team, coords] of segmentsByTeam.entries()) {
      if (coords.length === 0) continue;
      const geom = new THREE.BufferGeometry();
      geom.setAttribute('position', new THREE.Float32BufferAttribute(coords, 3));
      const colorHex = teamColorMap.get(team) || (team === 1 ? '#38bdf8' : team === 2 ? '#ef4444' : '#facc15');
      const mat = new THREE.LineBasicMaterial({
        color: colorHex,
        transparent: true,
        opacity: 0.85
      });
      const lines = new THREE.LineSegments(geom, mat);
      this.borderLinesGroup.add(lines);
    }
  }

  public dispose(): void {
    this.forestInstanceLookup = null;
    this.clearedWoodSet.clear();
    this.resourceMeshes.clear();
    this.group.traverse((child) => {
      if ((child as THREE.Mesh).isMesh || (child as THREE.LineSegments).isLineSegments) {
        const obj = child as THREE.Mesh;
        if (obj.geometry) obj.geometry.dispose();
        const mats = Array.isArray(obj.material) ? obj.material : obj.material ? [obj.material] : [];
        for (const mat of mats) {
          if (!mat.userData?.shared) mat.dispose();
        }
      }
    });
  }
}
