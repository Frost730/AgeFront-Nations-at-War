import { MapTile, ResourceNodeData, UnitData, BuildingData, MapType } from '@agefront/shared';
import { FogOfWar } from './fogOfWar.js';

interface MinimapPing {
  x: number;
  y: number;
  color: string;
  createdAt: number;
}

export class Minimap {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private terrainCanvas: HTMLCanvasElement;
  private width: number;
  private height: number;
  private mapWidth: number;
  private mapHeight: number;
  private tiles: MapTile[];
  private onNavigate: (x: number, y: number) => void;
  private isMouseDown: boolean = false;
  private lastRenderTime: number = 0;
  private listenerAbort: AbortController = new AbortController();
  private pings: MinimapPing[] = [];

  constructor(
    container: HTMLElement,
    mapWidth: number,
    mapHeight: number,
    tiles: MapTile[],
    onNavigate: (x: number, y: number) => void,
    mapType: MapType = 'green_frontier'
  ) {
    this.mapWidth = mapWidth;
    this.mapHeight = mapHeight;
    this.tiles = tiles;
    this.onNavigate = onNavigate;

    this.canvas = document.createElement('canvas');
    this.canvas.width = 190;
    this.canvas.height = 190;
    this.canvas.style.width = '190px';
    this.canvas.style.height = '190px';
    this.canvas.style.borderRadius = '50%';
    this.canvas.style.border = 'none';
    this.canvas.style.background = '#090d16';
    this.canvas.style.cursor = 'crosshair';

    this.width = this.canvas.width;
    this.height = this.canvas.height;
    this.ctx = this.canvas.getContext('2d')!;

    this.terrainCanvas = document.createElement('canvas');
    this.terrainCanvas.width = this.width;
    this.terrainCanvas.height = this.height;
    const tCtx = this.terrainCanvas.getContext('2d')!;

    tCtx.fillStyle = '#090d16';
    tCtx.fillRect(0, 0, this.width, this.height);

    const scaleX = this.width / this.mapWidth;
    const scaleY = this.height / this.mapHeight;

    for (let ty = 0; ty < this.mapHeight; ty += 2) {
      for (let tx = 0; tx < this.mapWidth; tx += 2) {
        const idx = ty * this.mapWidth + tx;
        const tile = this.tiles[idx];
        if (!tile) continue;

        let color = '#2d5a27';
        if (mapType === 'highland_kingdom') {
          if (tile.terrain === 'forest') color = '#153118';
          else if (tile.terrain === 'water') color = '#0891b2';
          else if (tile.terrain === 'mountain') color = (tile.elevation || 0) >= 2 ? '#f8fafc' : '#334155';
          else if (tile.terrain === 'sand') color = '#64748b';
          else color = '#34472f';
        } else if (mapType === 'riverlands') {
          if (tile.terrain === 'forest') color = '#1a401c';
          else if (tile.terrain === 'water') color = '#0d9488';
          else if (tile.terrain === 'mountain') color = '#9a3412';
          else if (tile.terrain === 'sand') color = '#b45309';
          else color = '#2d4d22';
        } else if (mapType === 'desert_oasis') {
          if (tile.terrain === 'forest') color = '#15803d';
          else if (tile.terrain === 'water') color = '#14b8a6';
          else if (tile.terrain === 'mountain') color = '#c2410c';
          else if (tile.terrain === 'sand') color = '#eab308';
          else color = '#ca8a04';
        } else if (mapType === 'black_forest') {
          if (tile.terrain === 'forest') color = '#052e16';
          else if (tile.terrain === 'water') color = '#0369a1';
          else if (tile.terrain === 'mountain') color = '#1e293b';
          else if (tile.terrain === 'sand') color = '#451a03';
          else color = '#142610';
        } else {
          if (tile.terrain === 'forest') color = '#193a1c';
          else if (tile.terrain === 'water') color = '#0284c7';
          else if (tile.terrain === 'mountain') color = (tile.elevation || 0) >= 2 ? '#e2e8f0' : '#475569';
          else if (tile.terrain === 'sand') color = '#d97706';
          else color = '#2d5a27';
        }

        tCtx.fillStyle = color;
        tCtx.fillRect(tx * scaleX, ty * scaleY, scaleX * 2, scaleY * 2);
      }
    }

    container.appendChild(this.canvas);
    this.setupListeners();
  }

  public addPing(x: number, y: number, color: string = '#facc15'): void {
    this.pings.push({ x, y, color, createdAt: performance.now() });
    if (this.pings.length > 10) this.pings.shift();
  }

  private setupListeners(): void {
    const signal = this.listenerAbort.signal;
    const handleClick = (e: MouseEvent) => {
      const rect = this.canvas.getBoundingClientRect();
      const clickX = e.clientX - rect.left;
      const clickY = e.clientY - rect.top;

      const normX = clickX / this.width;
      const normY = clickY / this.height;

      const worldX = normX * this.mapWidth;
      const worldZ = normY * this.mapHeight;

      this.onNavigate(worldX, worldZ);
    };

    this.canvas.addEventListener('mousedown', (e) => {
      this.isMouseDown = true;
      handleClick(e);
    }, { signal });

    window.addEventListener('mousemove', (e) => {
      if (this.isMouseDown) {
        handleClick(e);
      }
    }, { signal });

    window.addEventListener('mouseup', () => {
      this.isMouseDown = false;
    }, { signal });
  }

  public dispose(): void {
    this.listenerAbort.abort();
    this.isMouseDown = false;
    this.canvas.remove();
  }

  public render(
    units: UnitData[],
    buildings: BuildingData[],
    resourceNodes: ResourceNodeData[],
    fog: FogOfWar,
    cameraTargetX: number,
    cameraTargetZ: number,
    _myPlayerId: string,
    myTeam: number
  ): void {
    const now = performance.now();
    if (now - this.lastRenderTime < 45) {
      return;
    }
    this.lastRenderTime = now;

    this.ctx.drawImage(this.terrainCanvas, 0, 0);

    const scaleX = this.width / this.mapWidth;
    const scaleY = this.height / this.mapHeight;

    for (const res of resourceNodes) {
      if (res.amount <= 0 || res.type === 'wood') continue;
      if (!fog.isTileExplored(res.x, res.y)) continue;

      if (res.type === 'stone') this.ctx.fillStyle = '#94a3b8';
      else if (res.type === 'metal') this.ctx.fillStyle = '#fbbf24';
      else if (res.type === 'food') this.ctx.fillStyle = '#ef4444';

      this.ctx.fillRect(res.x * scaleX, res.y * scaleY, scaleX * 1.5, scaleY * 1.5);
    }

    for (const b of buildings) {
      const isExplored = fog.isTileExplored(b.x + b.width / 2, b.y + b.height / 2);
      if (b.team !== myTeam && !isExplored) continue;

      this.ctx.fillStyle = b.team === myTeam ? '#38bdf8' : '#ef4444';
      this.ctx.fillRect(b.x * scaleX, b.y * scaleY, b.width * scaleX, b.height * scaleY);
    }

    for (const u of units) {
      if (u.state === 'dead') continue;
      const isVisible = fog.isTileVisible(u.x, u.y);
      if (u.team !== myTeam && !isVisible) continue;

      this.ctx.fillStyle = u.team === myTeam ? '#60a5fa' : '#f87171';
      this.ctx.beginPath();
      this.ctx.arc(u.x * scaleX, u.y * scaleY, 2, 0, Math.PI * 2);
      this.ctx.fill();
    }

    this.ctx.drawImage(fog.getCanvas(), 0, 0, this.width, this.height);

    // Draw active team signal pings
    if (this.pings.length > 0) {
      this.pings = this.pings.filter(p => now - p.createdAt < 4000);
      for (const ping of this.pings) {
        const age = (now - ping.createdAt) / 1000;
        const pulse = (age * 2.2) % 1;
        const px = ping.x * scaleX;
        const py = ping.y * scaleY;
        this.ctx.save();
        this.ctx.strokeStyle = ping.color;
        this.ctx.globalAlpha = 1 - pulse;
        this.ctx.lineWidth = 2;
        this.ctx.beginPath();
        this.ctx.arc(px, py, 3 + pulse * 14, 0, Math.PI * 2);
        this.ctx.stroke();
        this.ctx.globalAlpha = 1;
        this.ctx.fillStyle = ping.color;
        this.ctx.beginPath();
        this.ctx.arc(px, py, 2.5, 0, Math.PI * 2);
        this.ctx.fill();
        this.ctx.restore();
      }
    }

    const camCenterX = cameraTargetX * scaleX;
    const camCenterY = cameraTargetZ * scaleY;
    const nearW = 16 * scaleX;
    const farW = 28 * scaleX;
    const depth = 20 * scaleY;
    const bottomY = camCenterY + depth * 0.45;
    const topY = camCenterY - depth * 0.55;

    this.ctx.save();
    this.ctx.strokeStyle = '#ffffff';
    this.ctx.lineWidth = 1.6;
    this.ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
    this.ctx.beginPath();
    this.ctx.moveTo(camCenterX - nearW / 2, bottomY);
    this.ctx.lineTo(camCenterX + nearW / 2, bottomY);
    this.ctx.lineTo(camCenterX + farW / 2, topY);
    this.ctx.lineTo(camCenterX - farW / 2, topY);
    this.ctx.closePath();
    this.ctx.fill();
    this.ctx.stroke();
    this.ctx.restore();
  }
}
