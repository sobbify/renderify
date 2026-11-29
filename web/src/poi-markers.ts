/**
 * 3D markers for points of interest: a floor ring, a thin mast and a
 * screen-constant label in the viewer's ink-on-paper style.
 *
 * Labels never hide behind the splat (they are drawn without depth test), so
 * they would pile up in dense rooms. `update()` declutters them: nearest first,
 * a label is shown only if its screen rectangle does not overlap one already
 * accepted, and anything beyond `maxDistance` is hidden. The selected POI
 * always wins.
 */

import * as THREE from 'three';
import type { Poi } from './pois';
import { navToThree } from './viewer';

const LABEL_SCREEN_H = 0.042;   // sprite scale in view units at unit depth
const MAX_DISTANCE_M = 14;
const DECLUTTER_PERIOD_S = 0.15;

interface Marker {
  poi: Poi;
  root: THREE.Group;
  label: THREE.Sprite;
  ring: THREE.Mesh;
  mast: THREE.Line;
  aspect: number;
  selected: boolean;
}

function drawLabel(text: string, sub: string, selected: boolean, local: boolean): { canvas: HTMLCanvasElement; aspect: number } {
  const scale = 2;
  const font = `700 ${15 * scale}px "IBM Plex Mono", ui-monospace, monospace`;
  const subFont = `600 ${10 * scale}px "IBM Plex Mono", ui-monospace, monospace`;
  const probe = document.createElement('canvas').getContext('2d')!;
  probe.font = font;
  const w1 = probe.measureText(text).width;
  probe.font = subFont;
  const w2 = probe.measureText(sub).width;
  const padX = 9 * scale, border = 2 * scale, shadow = 4 * scale;
  const w = Math.ceil(Math.max(w1, w2) + padX * 2 + border * 2 + shadow);
  const h = Math.ceil(44 * scale + shadow);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  const boxW = w - shadow, boxH = h - shadow;
  ctx.fillStyle = selected ? '#ff4d32' : '#111111';
  ctx.fillRect(shadow, shadow, boxW, boxH);                 // hard offset shadow
  ctx.fillStyle = selected ? '#d7ff3f' : local ? '#69d2ff' : '#f3f0e8';
  ctx.fillRect(0, 0, boxW, boxH);
  ctx.lineWidth = border;
  ctx.strokeStyle = '#111111';
  ctx.strokeRect(border / 2, border / 2, boxW - border, boxH - border);
  ctx.fillStyle = '#111111';
  ctx.textBaseline = 'alphabetic';
  ctx.font = font;
  ctx.fillText(text, padX + border, 22 * scale);
  ctx.font = subFont;
  ctx.fillStyle = '#ff4d32';
  ctx.fillText(sub, padX + border, 36 * scale);
  return { canvas, aspect: w / h };
}

export class PoiMarkers {
  readonly group = new THREE.Group();
  private markers: Marker[] = [];
  private selectedId: string | null = null;
  private timer = 0;
  private readonly tmp = new THREE.Vector3();

  constructor(scene: THREE.Scene) {
    this.group.name = 'poi-markers';
    scene.add(this.group);
  }

  set(pois: readonly Poi[]): void {
    for (const m of this.markers) this.dispose(m);
    this.markers = pois.map((poi) => this.build(poi));
    this.timer = DECLUTTER_PERIOD_S;   // declutter on next update
  }

  setVisible(visible: boolean): void {
    this.group.visible = visible;
  }

  setSelected(id: string | null): void {
    if (id === this.selectedId) return;
    this.selectedId = id;
    this.markers = this.markers.map((m) => {
      const should = m.poi.id === id;
      if (m.selected === should) return m;
      this.dispose(m);
      return this.build(m.poi);
    });
    this.timer = DECLUTTER_PERIOD_S;
  }

  private build(poi: Poi): Marker {
    const selected = poi.id === this.selectedId;
    const sub = [poi.category, poi.room].filter(Boolean).join(' · ').toUpperCase();
    const { canvas, aspect } = drawLabel(poi.name.toUpperCase(), sub || 'POINT', selected, poi.source === 'local');
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.minFilter = THREE.LinearFilter;
    const mat = new THREE.SpriteMaterial({
      map: tex, depthTest: false, depthWrite: false, sizeAttenuation: false, transparent: true,
    });
    const label = new THREE.Sprite(mat);
    label.center.set(0.08, 0);
    label.scale.set(LABEL_SCREEN_H * aspect, LABEL_SCREEN_H, 1);
    label.renderOrder = 1000;
    label.position.copy(navToThree(poi.position[0], poi.position[1], poi.height));

    const ringMat = new THREE.MeshBasicMaterial({
      color: selected ? 0xd7ff3f : 0xff4d32, transparent: true, opacity: 0.95, side: THREE.DoubleSide, depthWrite: false,
    });
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.16, 0.22, 4, 1), ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.rotation.z = Math.PI / 4;
    ring.position.copy(navToThree(poi.position[0], poi.position[1], 0.015));

    const mastGeo = new THREE.BufferGeometry().setFromPoints([
      navToThree(poi.position[0], poi.position[1], 0.02),
      navToThree(poi.position[0], poi.position[1], poi.height),
    ]);
    const mast = new THREE.Line(mastGeo, new THREE.LineBasicMaterial({
      color: selected ? 0xd7ff3f : 0xf3f0e8, transparent: true, opacity: 0.8,
    }));

    const root = new THREE.Group();
    root.add(ring, mast, label);
    this.group.add(root);
    return { poi, root, label, ring, mast, aspect, selected };
  }

  private dispose(m: Marker): void {
    this.group.remove(m.root);
    m.label.material.map?.dispose();
    m.label.material.dispose();
    m.ring.geometry.dispose();
    (m.ring.material as THREE.Material).dispose();
    m.mast.geometry.dispose();
    (m.mast.material as THREE.Material).dispose();
  }

  /** Screen-space rectangle of a label in CSS pixels, or null if behind the camera. */
  private labelRect(m: Marker, camera: THREE.PerspectiveCamera, w: number, h: number) {
    this.tmp.copy(m.label.position).project(camera);
    if (this.tmp.z > 1 || this.tmp.z < -1) return null;
    const x = (this.tmp.x * 0.5 + 0.5) * w;
    const y = (-this.tmp.y * 0.5 + 0.5) * h;
    const pxH = LABEL_SCREEN_H * camera.projectionMatrix.elements[5] * h / 2;
    const pxW = pxH * m.aspect;
    return { x0: x - pxW * 0.08, y0: y - pxH, x1: x + pxW * 0.92, y1: y, ax: x, ay: y };
  }

  update(dt: number, camera: THREE.PerspectiveCamera, w: number, h: number): void {
    this.timer += dt;
    if (this.timer < DECLUTTER_PERIOD_S) return;
    this.timer = 0;
    const cam = camera.position;
    const ranked = this.markers
      .map((m) => ({ m, d: cam.distanceTo(m.label.position) }))
      .sort((a, b) => (b.m.selected ? 1 : 0) - (a.m.selected ? 1 : 0) || a.d - b.d);
    const taken: { x0: number; y0: number; x1: number; y1: number }[] = [];
    // Small screens get fewer, closer labels so the view stays readable.
    const small = Math.min(w, h) < 520;
    const maxLabels = small ? 4 : Infinity;
    const maxDistance = small ? MAX_DISTANCE_M * 0.6 : MAX_DISTANCE_M;
    for (const { m, d } of ranked) {
      const rect = this.labelRect(m, camera, w, h);
      let show = !!rect && (m.selected || (d <= maxDistance && taken.length < maxLabels));
      if (show && rect && !m.selected) {
        show = !taken.some((r) => rect.x0 < r.x1 && rect.x1 > r.x0 && rect.y0 < r.y1 && rect.y1 > r.y0);
      }
      if (show && rect) taken.push(rect);
      m.label.visible = show;
      m.mast.visible = d <= MAX_DISTANCE_M || m.selected;
    }
  }

  /** Marker whose label anchor or floor ring is nearest to a screen point. */
  pick(camera: THREE.PerspectiveCamera, sx: number, sy: number, w: number, h: number, maxPx = 36): Poi | null {
    let best: Poi | null = null, bestD = maxPx;
    for (const m of this.markers) {
      if (!m.label.visible) continue;
      const rect = this.labelRect(m, camera, w, h);
      if (!rect) continue;
      // Inside the label box counts as a direct hit.
      if (sx >= rect.x0 && sx <= rect.x1 && sy >= rect.y0 && sy <= rect.y1) return m.poi;
      const d = Math.hypot(sx - rect.ax, sy - rect.ay);
      if (d < bestD) { bestD = d; best = m.poi; }
    }
    return best;
  }
}
