   
                                                                            
                                                                            
   

import { FREE, OBSTACLE, type NavData } from './artifacts';
import type { PropTransform } from './props';

/** Minimal POI shape the map needs (kept local so the map has no search dependency). */
export interface MapPoi {
  id: string;
  position: [number, number];
  local?: boolean;
}

const COLOR_UNKNOWN = [24, 28, 33, 255] as const;
const COLOR_FREE = [70, 82, 96, 255] as const;
                                                                            
                                                        
const COLOR_OBSTACLE = [116, 52, 56, 255] as const;

export class Minimap {
  private ctx: CanvasRenderingContext2D;
  private nav: NavData;
  private base: HTMLCanvasElement;
  private k = 1;
  private minX = 0;
  private minY = 0;
  private route: [number, number][] = [];
  private props: PropTransform[] = [];
  private pois: MapPoi[] = [];
  private selectedPoi: string | null = null;
  private pin: [number, number] | null = null;
  private readonly canvasEl: HTMLCanvasElement;
  private top: HTMLCanvasElement | null = null;
  /** 'top' draws the scan seen from above; 'grid' the walkable occupancy grid. */
  mode: 'top' | 'grid' = 'grid';

  constructor(canvas: HTMLCanvasElement, nav: NavData, grid: { w: number; h: number; data: Uint8Array }) {
    this.canvasEl = canvas;
    const dpr = Math.min(window.devicePixelRatio, 2);
    canvas.width = 240 * dpr;
    canvas.height = 240 * dpr;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no 2d context for minimap');
    this.ctx = ctx;
    this.ctx.scale(dpr, dpr);
    this.nav = nav;

                                                         
    const pts = nav.outline.length >= 3
      ? nav.outline
      : [[nav.origin[0], nav.origin[1]],
         [nav.origin[0] + grid.w * nav.cell_m, nav.origin[1] + grid.h * nav.cell_m]];
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    this.minX = Math.min(...xs);
    this.minY = Math.min(...ys);
    const spanX = Math.max(...xs) - this.minX;
    const spanY = Math.max(...ys) - this.minY;
    const pad = 14;
    this.k = Math.min((240 - 2 * pad) / Math.max(spanX, 0.5), (240 - 2 * pad) / Math.max(spanY, 0.5));
                     
    this.minX -= ((240 / this.k) - spanX) / 2;
    this.minY -= ((240 / this.k) - spanY) / 2;

                                              
    this.base = document.createElement('canvas');
    this.base.width = grid.w;
    this.base.height = grid.h;
    const bctx = this.base.getContext('2d')!;
    const img = bctx.createImageData(grid.w, grid.h);
    for (let i = 0; i < grid.data.length; i++) {
      const v = grid.data[i];
      const c = v === OBSTACLE ? COLOR_OBSTACLE : v === FREE ? COLOR_FREE : COLOR_UNKNOWN;
      img.data[i * 4] = c[0];
      img.data[i * 4 + 1] = c[1];
      img.data[i * 4 + 2] = c[2];
      img.data[i * 4 + 3] = c[3];
    }
    bctx.putImageData(img, 0, 0);
  }

  private mx(x: number): number { return (x - this.minX) * this.k; }
  private my(y: number): number { return (y - this.minY) * this.k; }

  setRoute(route: [number, number][] | null): void {
    this.route = route ?? [];
  }

  setProps(props: PropTransform[]): void {
    this.props = props;
  }

  /**
   * Build a top-down picture of the scan for the plan: every point below
   * `cutZ` (metres above the floor) is splatted into a height buffer, so the
   * highest surface under the cut wins -- table tops over floor, wall stubs
   * over everything. Ceilings and lamps above the cut are dropped. Colours are
   * shaded by height so even an uncoloured scan reads as relief.
   */
  setTopView(positions: Float32Array, colors: Uint8Array, cutZ: number): void {
    const res = 480;                                  // canvas px for the 240-unit map
    const pxPerM = this.k * (res / 240);
    const zbuf = new Float32Array(res * res).fill(-Infinity);
    const rgb = new Uint8ClampedArray(res * res * 3);
    const n = positions.length / 3;
    for (let i = 0; i < n; i++) {
      const z = positions[i * 3 + 2];
      if (z > cutZ || z < -0.3) continue;
      const u = Math.floor((positions[i * 3] - this.minX) * pxPerM);
      const v = Math.floor((positions[i * 3 + 1] - this.minY) * pxPerM);
      if (u < 0 || v < 0 || u >= res || v >= res) continue;
      const j = v * res + u;
      if (z <= zbuf[j]) continue;
      zbuf[j] = z;
      rgb[j * 3] = colors[i * 3];
      rgb[j * 3 + 1] = colors[i * 3 + 1];
      rgb[j * 3 + 2] = colors[i * 3 + 2];
    }
    const img = new ImageData(res, res);
    const shade = (z: number) => 0.55 + 0.45 * Math.min(1, Math.max(0, (z + 0.1) / (cutZ + 0.1)));
    for (let v = 0; v < res; v++) {
      for (let u = 0; u < res; u++) {
        let j = v * res + u;
        if (zbuf[j] === -Infinity) {
          // Fill small holes from the highest neighbour so sparse scans read as surfaces.
          let bj = -1, bz = -Infinity;
          for (let dv = -2; dv <= 2; dv++) {
            for (let du = -2; du <= 2; du++) {
              const uu = u + du, vv = v + dv;
              if (uu < 0 || vv < 0 || uu >= res || vv >= res) continue;
              const k = vv * res + uu;
              if (zbuf[k] > bz) { bz = zbuf[k]; bj = k; }
            }
          }
          if (bj < 0 || bz === -Infinity) continue;
          j = bj;
        }
        const o = (v * res + u) * 4, s = shade(zbuf[j]);
        img.data[o] = rgb[j * 3] * s;
        img.data[o + 1] = rgb[j * 3 + 1] * s;
        img.data[o + 2] = rgb[j * 3 + 2] * s;
        img.data[o + 3] = 255;
      }
    }
    const top = document.createElement('canvas');
    top.width = top.height = res;
    top.getContext('2d')!.putImageData(img, 0, 0);
    this.top = top;
    this.mode = 'top';
  }

  get hasTopView(): boolean {
    return !!this.top;
  }

  /** Points of interest drawn as square pips; the selected one is outlined. */
  setPois(pois: MapPoi[], selected: string | null = null): void {
    this.pois = pois;
    this.selectedPoi = selected;
  }

  /** A dropped destination pin (map click), or null to clear it. */
  setPin(pin: [number, number] | null): void {
    this.pin = pin;
  }

  /** Map pixels per metre, in the 240-unit drawing space. */
  get pixelsPerMetre(): number {
    return this.k;
  }

  /** Convert a pointer position (client px) on the map canvas to nav metres. */
  toWorld(clientX: number, clientY: number): [number, number] {
    const r = this.canvasEl.getBoundingClientRect();
    const u = ((clientX - r.left) / Math.max(1, r.width)) * 240;
    const v = ((clientY - r.top) / Math.max(1, r.height)) * 240;
    return [u / this.k + this.minX, v / this.k + this.minY];
  }

  /** Scale from CSS pixels on screen to the 240-unit drawing space. */
  get cssToMap(): number {
    return 240 / Math.max(1, this.canvasEl.getBoundingClientRect().width);
  }

  draw(pos: [number, number, number], headingRad: number): void {
    const { ctx, nav } = this;
    ctx.clearRect(0, 0, 240, 240);

    const [ox, oy] = nav.origin;
    ctx.imageSmoothingEnabled = false;
    const topView = this.mode === 'top' && this.top;
    ctx.globalAlpha = topView ? 0.35 : 0.9;
    ctx.drawImage(
      this.base,
      this.mx(ox), this.my(oy),
      this.base.width * nav.cell_m * this.k, this.base.height * nav.cell_m * this.k,
    );
    ctx.globalAlpha = 1;
    if (topView && this.top) {
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(this.top, 0, 0, 240, 240);
      ctx.imageSmoothingEnabled = false;
    }

    if (nav.outline.length >= 3) {
      ctx.beginPath();
      ctx.moveTo(this.mx(nav.outline[0][0]), this.my(nav.outline[0][1]));
      for (const [x, y] of nav.outline.slice(1)) ctx.lineTo(this.mx(x), this.my(y));
      ctx.closePath();
      ctx.strokeStyle = 'rgba(127, 212, 255, 0.55)';
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }

    if (nav.trajectory.length >= 2) {
      ctx.beginPath();
      const [x0, y0] = nav.trajectory[0];
      ctx.moveTo(this.mx(x0), this.my(y0));
      for (const [x, y] of nav.trajectory.slice(1)) ctx.lineTo(this.mx(x), this.my(y));
      ctx.strokeStyle = 'rgba(127, 212, 255, 0.95)';
      ctx.lineWidth = 1.8;
      ctx.stroke();
    }

    if (this.route.length >= 2) {
      ctx.beginPath();
      ctx.moveTo(this.mx(this.route[0][0]), this.my(this.route[0][1]));
      for (const [x, y] of this.route.slice(1)) ctx.lineTo(this.mx(x), this.my(y));
      ctx.strokeStyle = 'rgba(64, 224, 138, 0.95)';
      ctx.lineWidth = 2.5;
      ctx.stroke();
    }

                           
    for (const p of this.props) {
      const x = this.mx(p.x), y = this.my(p.y);
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(p.rot);
      ctx.fillStyle = '#ffb347';
      if (p.type === 'barrier') {
        ctx.fillRect(-5, -1.6, 10, 3.2);
      } else {
        ctx.beginPath();
        ctx.arc(0, 0, 3, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

                   
    if (this.pin) {
      const x = this.mx(this.pin[0]), y = this.my(this.pin[1]);
      ctx.fillStyle = '#d7ff3f';
      ctx.strokeStyle = '#111111';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x - 4, y - 8);
      ctx.lineTo(x + 4, y - 8);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }

    for (const p of this.pois) {
      const x = this.mx(p.position[0]), y = this.my(p.position[1]);
      const sel = p.id === this.selectedPoi;
      const s = sel ? 7 : 5;
      ctx.fillStyle = sel ? '#d7ff3f' : p.local ? '#69d2ff' : '#f3f0e8';
      ctx.fillRect(x - s / 2, y - s / 2, s, s);
      ctx.strokeStyle = sel ? '#ff4d32' : '#111111';
      ctx.lineWidth = sel ? 2 : 1;
      ctx.strokeRect(x - s / 2, y - s / 2, s, s);
    }

    const px = this.mx(pos[0]);
    const py = this.my(pos[1]);
    ctx.save();
    ctx.translate(px, py);
    ctx.rotate(headingRad);
    ctx.beginPath();
    ctx.moveTo(7, 0);
    ctx.lineTo(-5, 4.6);
    ctx.lineTo(-2.5, 0);
    ctx.lineTo(-5, -4.6);
    ctx.closePath();
    ctx.fillStyle = '#7fd4ff';
    ctx.fill();
    ctx.restore();
  }
}
