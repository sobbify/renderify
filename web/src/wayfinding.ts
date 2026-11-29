/**
 * Wayfinding: find a place, look at it, go to it.
 *
 *   /  or  Ctrl/Cmd+K   search palette (names, aliases, categories, rooms, typos)
 *   click marker / pip  open the point's card (camera stays where it is)
 *   J                   jump: fly to a free spot facing the point
 *   N                   navigate: obstacle-aware route + live turn guidance
 *   X                   end navigation
 *   F                   auto-walk along the active route (any move key takes back control)
 *   E                   tag a new point where the reticle meets the floor
 *   map click           drop a pin and route to it
 *
 * Deep links: ?q=<query> opens search, ?poi=<id> opens a card,
 * ?nav=<id> starts navigating on load.
 *
 * Points tagged in the browser live in localStorage per capture and can be
 * exported as a pois.json that the pipeline (`namma pois`) validates.
 */

import * as THREE from 'three';
import type { NavData } from './artifacts';
import type { WalkControls } from './controls';
import {
  buildRoute, formatDistance, formatEta, pointAlong, projectOntoRoute, pursuitStep, RouteTracker, segmentClear,
  type Pt, type Route, type TrackUpdate,
} from './guidance';
import type { Minimap } from './minimap';
import type { Costmap } from './nav';
import { PoiMarkers } from './poi-markers';
import {
  POI_CATEGORIES, PoiIndex, parsePoiFile, serializePois, slugify,
  type Poi, type SearchHit,
} from './pois';
import { navToThree, type Viewer } from './viewer';

export interface WayfindingOptions {
  viewer: Viewer;
  minimap: Minimap;
  minimapCanvas: HTMLCanvasElement;
  costmap: Costmap;
  nav: NavData;
  controls: WalkControls;
  canvas: HTMLCanvasElement;
  capture: string;
  bundlePois: Poi[];
  /** Called before this module draws a route, so other route owners can stand down. */
  onTakeRoute?: () => void;
  /** True while the sandbox owns clicks (prop placement / picking). */
  isSandboxActive?: () => boolean;
}

export interface ActiveNavigation {
  name: string;
  goal: Pt;
  poiId: string | null;
  route: Route;
  tracker: RouteTracker;
  last: TrackUpdate | null;
}

interface Flight {
  from: Pt; to: Pt;
  yaw0: number; yaw1: number;
  pitch0: number;
  t: number; dur: number;
}

const WALKER_RADIUS = 0.16;
const REROUTE_COOLDOWN_S = 1;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K, attrs: Record<string, string> = {}, html = '',
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (html) node.innerHTML = html;
  return node;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

function isTyping(e: Event): boolean {
  const t = e.target as HTMLElement | null;
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
}

const lerpAngle = (a: number, b: number, t: number): number => {
  let d = (b - a) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return a + d * t;
};
const ease = (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

export class Wayfinding {
  readonly index: PoiIndex;
  readonly markers: PoiMarkers;
  /** Toolbar other modules (AR) can add buttons to. */
  readonly bar: HTMLElement;
  navigation: ActiveNavigation | null = null;
  selected: Poi | null = null;

  private readonly o: WayfindingOptions;
  private readonly storageKey: string;
  private flight: Flight | null = null;
  private rerouteTimer = 0;
  /** Auto-walk: the walker follows the route by itself (pure pursuit). */
  autoWalk = false;
  private aimed: Poi | null = null;
  private hits: SearchHit[] = [];
  private active = 0;
  private tagPoint: Pt | null = null;
  private tagGhost: THREE.Mesh | null = null;
  private toastTimer = 0;
  private readonly listeners = new Set<() => void>();

  // DOM
  private palette!: HTMLElement;
  private input!: HTMLInputElement;
  private results!: HTMLOListElement;
  private card!: HTMLElement;
  private guide!: HTMLElement;
  private tagForm!: HTMLFormElement;
  private aimLabel!: HTMLElement;
  private toastEl: HTMLElement;

  constructor(opts: WayfindingOptions) {
    this.o = opts;
    this.storageKey = `anti-gravity.pois.v1.${opts.capture}`;
    this.index = new PoiIndex([...opts.bundlePois, ...this.loadLocal()]);
    this.markers = new PoiMarkers(opts.viewer.scene);
    this.toastEl = document.getElementById('toast') ?? document.body.appendChild(el('div', { id: 'toast' }));
    this.bar = this.buildDom();
    this.syncMarkers();
    this.wireInput();
    // Labels are drawn on canvases; redraw once the web fonts are in.
    document.fonts?.ready.then(() => this.syncMarkers()).catch(() => {});
  }

  /* ---------------------------------------------------------------- state */

  /** Subscribe to selection / navigation changes (used by the AR view). */
  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  get statusLabel(): string {
    const n = this.navigation;
    if (!n) return '';
    if (n.last?.state === 'arrived') return `arrived ${n.name}`;
    return `→ ${n.name} ${n.last ? formatDistance(n.last.remaining).toLowerCase() : ''}`.trim();
  }

  private loadLocal(): Poi[] {
    try {
      const raw = localStorage.getItem(this.storageKey);
      return raw ? parsePoiFile(JSON.parse(raw), 'local') : [];
    } catch {
      return [];
    }
  }

  private saveLocal(): void {
    try {
      const local = this.index.all.filter((p) => p.source === 'local');
      localStorage.setItem(this.storageKey, serializePois(local, this.o.capture));
    } catch {
      this.toast('COULD NOT SAVE · STORAGE BLOCKED');
    }
  }

  private syncMarkers(): void {
    const all = this.index.all;
    this.markers.set(all);
    this.markers.setSelected(this.selected?.id ?? null);
    this.o.minimap.setPois(
      all.map((p) => ({ id: p.id, position: p.position, local: p.source === 'local' })),
      this.selected?.id ?? null,
    );
  }

  private get player(): Pt {
    return [this.o.controls.position[0], this.o.controls.position[1]];
  }

  /* ------------------------------------------------------------------ DOM */

  private buildDom(): HTMLElement {
    const app = document.getElementById('app') ?? document.body;

    const bar = el('nav', { id: 'wf-bar', 'aria-label': 'Wayfinding' });
    const findBtn = el('button', { type: 'button', id: 'wf-find' }, '<kbd>/</kbd> FIND');
    const tagBtn = el('button', { type: 'button', id: 'wf-tag-btn' }, '<kbd>E</kbd> TAG');
    findBtn.addEventListener('click', () => this.openSearch());
    tagBtn.addEventListener('click', () => this.startTag());
    bar.append(findBtn, tagBtn);

    this.palette = el('section', { id: 'wf-palette', class: 'hidden', role: 'dialog', 'aria-label': 'Find a place' });
    this.palette.innerHTML = `
      <div class="wf-head"><span>FIND <em id="wf-count"></em></span><button type="button" class="wf-x" aria-label="Close">×</button></div>
      <input id="wf-q" type="search" autocomplete="off" spellcheck="false" placeholder="ROOM, OBJECT, EXIT… TYPOS OK" />
      <ol id="wf-results" role="listbox"></ol>
      <footer><span><b>↑↓</b> pick · <b>ENTER</b> open · <b>SHIFT+ENTER</b> go · <b>ESC</b> close</span>
      <button type="button" id="wf-export">EXPORT JSON</button></footer>`;
    this.input = this.palette.querySelector('#wf-q')!;
    this.results = this.palette.querySelector('#wf-results')!;
    this.palette.querySelector('.wf-x')!.addEventListener('click', () => this.closeSearch());
    this.palette.querySelector('#wf-export')!.addEventListener('click', () => this.exportJson());

    this.card = el('section', { id: 'wf-card', class: 'hidden', 'aria-live': 'polite' });
    this.card.innerHTML = `
      <div class="wf-head"><span id="wf-kicker">POINT</span><button type="button" class="wf-x" aria-label="Close">×</button></div>
      <h2 id="wf-title"></h2>
      <p id="wf-meta-line"></p>
      <p id="wf-desc"></p>
      <div class="wf-actions">
        <button type="button" id="wf-jump"><kbd>J</kbd> JUMP HERE</button>
        <button type="button" id="wf-go" class="wf-primary"><kbd>N</kbd> NAVIGATE</button>
        <button type="button" id="wf-link">COPY LINK</button>
        <button type="button" id="wf-del" class="hidden">DELETE</button>
      </div>`;
    this.card.querySelector('.wf-x')!.addEventListener('click', () => this.select(null));
    this.card.querySelector('#wf-jump')!.addEventListener('click', () => this.selected && this.jump(this.selected));
    this.card.querySelector('#wf-go')!.addEventListener('click', () => this.selected && this.navigate(this.selected));
    this.card.querySelector('#wf-link')!.addEventListener('click', () => this.selected && this.copyLink(this.selected));
    this.card.querySelector('#wf-del')!.addEventListener('click', () => this.selected && this.removeLocal(this.selected));

    this.guide = el('section', { id: 'wf-guide', class: 'hidden', 'aria-live': 'polite' });
    this.guide.innerHTML = `
      <div id="wf-arrow" aria-hidden="true"><i></i></div>
      <div class="wf-guide-body">
        <div id="wf-instr"></div>
        <div id="wf-sub"></div>
        <div class="wf-bar-track"><i id="wf-progress"></i></div>
      </div>
      <div class="wf-guide-btns"><button type="button" id="wf-auto"><kbd>F</kbd> AUTO</button>
      <button type="button" id="wf-stop"><kbd>X</kbd> END</button></div>`;
    this.guide.querySelector('#wf-stop')!.addEventListener('click', () => this.stop());
    this.guide.querySelector('#wf-auto')!.addEventListener('click', () => this.setAutoWalk(!this.autoWalk));

    this.tagForm = el('form', { id: 'wf-tagform', class: 'hidden', autocomplete: 'off' });
    this.tagForm.innerHTML = `
      <div class="wf-head"><span>TAG A POINT</span><button type="button" class="wf-x" aria-label="Cancel">×</button></div>
      <label>NAME<input name="name" required maxlength="60" placeholder="e.g. Fridge" /></label>
      <label>CATEGORY<select name="category">${POI_CATEGORIES.map((c) => `<option${c === 'other' ? ' selected' : ''}>${c}</option>`).join('')}</select></label>
      <label>ROOM<input name="room" maxlength="40" placeholder="optional" /></label>
      <label>ALSO KNOWN AS<input name="aliases" maxlength="120" placeholder="comma separated" /></label>
      <div class="wf-actions"><button type="submit" class="wf-primary">SAVE POINT</button><button type="button" id="wf-tag-cancel">CANCEL</button></div>
      <small>Saved in this browser. Export from FIND to ship it with the capture.</small>`;
    this.tagForm.querySelector('.wf-x')!.addEventListener('click', () => this.cancelTag());
    this.tagForm.querySelector('#wf-tag-cancel')!.addEventListener('click', () => this.cancelTag());
    this.tagForm.addEventListener('submit', (e) => { e.preventDefault(); this.saveTag(); });

    this.aimLabel = el('div', { id: 'wf-aim', class: 'hidden' });

    for (const node of [this.palette, this.card, this.guide, this.tagForm]) {
      // Keys typed into our panels must not walk the camera or trigger shortcuts.
      node.addEventListener('keydown', (e) => {
        if (isTyping(e)) e.stopPropagation();
      });
    }
    app.append(bar, this.palette, this.card, this.guide, this.tagForm, this.aimLabel);
    return bar;
  }

  toast(msg: string, seconds = 1.8): void {
    this.toastEl.textContent = msg;
    this.toastEl.classList.add('show');
    this.toastTimer = seconds;
  }

  /* --------------------------------------------------------------- search */

  openSearch(query = ''): void {
    document.exitPointerLock?.();
    this.cancelTag();
    this.palette.classList.remove('hidden');
    document.body.classList.add('wf-modal');
    this.input.value = query;
    this.runSearch();
    requestAnimationFrame(() => { this.input.focus(); this.input.select(); });
  }

  closeSearch(): void {
    this.palette.classList.add('hidden');
    document.body.classList.remove('wf-modal');
    this.input.blur();
  }

  get searchOpen(): boolean {
    return !this.palette.classList.contains('hidden');
  }

  private runSearch(): void {
    this.hits = this.index.search(this.input.value, { near: this.player, limit: 9 });
    this.active = 0;
    const count = this.palette.querySelector('#wf-count')!;
    count.textContent = `${this.index.all.length} POINTS`;
    if (!this.index.all.length) {
      this.results.innerHTML = '<li class="wf-empty">NO POINTS IN THIS CAPTURE YET · PRESS <b>E</b> IN THE SPACE TO TAG ONE</li>';
      return;
    }
    if (!this.hits.length) {
      this.results.innerHTML = '<li class="wf-empty">NOTHING MATCHES · TRY A ROOM OR A CATEGORY</li>';
      return;
    }
    this.results.innerHTML = this.hits.map((h, i) => {
      const meta = [h.poi.category, h.poi.room].filter(Boolean).join(' · ');
      const tag = h.kind === 'exact' ? '' : `<em class="wf-kind">${h.kind === 'typo' ? 'CLOSE MATCH' : h.kind.toUpperCase()}</em>`;
      const dist = h.distance !== undefined ? `<span class="wf-dist">${formatDistance(h.distance)}</span>` : '';
      return `<li role="option" data-i="${i}" class="${i === 0 ? 'active' : ''}">
        <strong>${escapeHtml(h.poi.name)}</strong>${tag}${dist}<small>${escapeHtml(meta.toUpperCase())}</small></li>`;
    }).join('');
    this.results.querySelectorAll('li[data-i]').forEach((li) => {
      li.addEventListener('mousemove', () => this.setActive(Number((li as HTMLElement).dataset.i)));
      li.addEventListener('click', (e) => this.pick(Number((li as HTMLElement).dataset.i), (e as MouseEvent).shiftKey));
    });
  }

  private setActive(i: number): void {
    if (!this.hits.length) return;
    this.active = (i + this.hits.length) % this.hits.length;
    this.results.querySelectorAll('li[data-i]').forEach((li, k) => li.classList.toggle('active', k === this.active));
    this.results.querySelector('li.active')?.scrollIntoView({ block: 'nearest' });
  }

  private pick(i: number, go: boolean): void {
    const hit = this.hits[i];
    if (!hit) return;
    this.closeSearch();
    this.select(hit.poi);
    if (go) this.navigate(hit.poi);
  }

  /* ----------------------------------------------------------------- card */

  select(poi: Poi | null): void {
    this.selected = poi;
    this.markers.setSelected(poi?.id ?? null);
    this.syncMarkers();
    if (!poi) {
      this.card.classList.add('hidden');
      this.emit();
      return;
    }
    document.exitPointerLock?.();
    const d = Math.hypot(poi.position[0] - this.player[0], poi.position[1] - this.player[1]);
    this.card.querySelector('#wf-kicker')!.textContent =
      `${poi.source === 'local' ? 'TAGGED HERE' : 'POINT'} / ${poi.id.toUpperCase()}`;
    this.card.querySelector('#wf-title')!.textContent = poi.name;
    const meta = [poi.category, poi.room, `${formatDistance(d)} AWAY`];
    if (poi.aliases.length) meta.push(`AKA ${poi.aliases.join(', ')}`);
    this.card.querySelector('#wf-meta-line')!.textContent = meta.filter(Boolean).join(' · ').toUpperCase();
    const desc = this.card.querySelector('#wf-desc') as HTMLElement;
    desc.textContent = poi.description;
    desc.classList.toggle('hidden', !poi.description);
    this.card.querySelector('#wf-del')!.classList.toggle('hidden', poi.source !== 'local');
    this.card.classList.remove('hidden');
    this.emit();
  }

  private copyLink(poi: Poi): void {
    const url = new URL(location.href);
    for (const k of ['q', 'nav']) url.searchParams.delete(k);
    url.searchParams.set('poi', poi.id);
    const text = url.toString();
    navigator.clipboard?.writeText(text)
      .then(() => this.toast('LINK COPIED'))
      .catch(() => this.toast(text, 4));
    if (!navigator.clipboard) this.toast(text, 4);
  }

  private exportJson(): void {
    const blob = new Blob([serializePois([...this.index.all], this.o.capture)], { type: 'application/json' });
    const a = el('a', { href: URL.createObjectURL(blob), download: 'pois.json' });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    this.toast(`EXPORTED ${this.index.all.length} POINTS`);
  }

  /* ------------------------------------------------------------ standing */

  /** A free spot to stand near a point, and the heading that faces it. */
  standpoint(poi: Poi): { at: Pt; heading: number } {
    const face = (at: Pt): number => Math.atan2(poi.position[1] - at[1], poi.position[0] - at[0]);
    if (poi.view?.at) {
      return { at: poi.view.at, heading: poi.view.heading ?? face(poi.view.at) };
    }
    const c = this.o.costmap;
    const free = (x: number, y: number) => !c.isBlockedRadius(x, y, WALKER_RADIUS + 0.04);
    const me = this.player;
    const base = Math.max(0.6, c.cell * 0.9);
    for (const r of [base, base * 1.4, base * 2, base * 3, base * 4.5]) {
      let best: Pt | null = null, bestD = Infinity;
      for (let k = 0; k < 24; k++) {
        const a = (k / 24) * Math.PI * 2;
        const p: Pt = [poi.position[0] + Math.cos(a) * r, poi.position[1] + Math.sin(a) * r];
        if (!free(p[0], p[1])) continue;
        const d = Math.hypot(p[0] - me[0], p[1] - me[1]);
        if (d < bestD) { bestD = d; best = p; }
      }
      if (best) return { at: best, heading: face(best) };
    }
    return { at: poi.position, heading: face(me) + Math.PI };
  }

  /* ---------------------------------------------------------------- jump */

  jump(poi: Poi): void {
    const { at, heading } = this.standpoint(poi);
    const ctl = this.o.controls;
    const from = this.player;
    const dist = Math.hypot(at[0] - from[0], at[1] - from[1]);
    this.flight = {
      from, to: at,
      yaw0: ctl.yaw, yaw1: heading - Math.PI / 2,
      pitch0: ctl.pitch,
      t: 0, dur: Math.min(1.6, 0.55 + dist / 10),
    };
    this.toast(`JUMP · ${poi.name.toUpperCase()}`);
  }

  /* ------------------------------------------------------------ navigate */

  navigate(poi: Poi): void {
    const { at } = this.standpoint(poi);
    this.startNavigation(at, poi.name, poi.id);
  }

  navigateToPoint(goal: Pt, name = 'Pin'): void {
    this.o.minimap.setPin(goal);
    this.startNavigation(goal, name, null);
  }

  private computeRoute(goal: Pt, name: string, poiId: string | null): Route | null {
    const c = this.o.costmap;
    const raw = c.findPath(this.player, goal);
    if (!raw || raw.length < 2) return null;
    const blocked = (x: number, y: number) => c.isBlockedRadius(x, y, WALKER_RADIUS);
    const exclude = new Set(poiId ? [poiId] : []);
    return buildRoute(raw as Pt[], {
      destination: name,
      epsilon: Math.max(0.15, c.cell * 0.35),
      clear: (a, b) => segmentClear(a, b, blocked, Math.min(0.1, c.cell / 2)),
      landmark: (at) => this.index.nearest(at[0], at[1], Math.max(1.8, c.cell * 1.5), exclude)?.poi.name ?? null,
    });
  }

  private startNavigation(goal: Pt, name: string, poiId: string | null): void {
    const route = this.computeRoute(goal, name, poiId);
    if (!route) {
      this.toast(`NO WALKABLE PATH TO ${name.toUpperCase()}`, 2.5);
      return;
    }
    this.o.onTakeRoute?.();
    const cell = this.o.costmap.cell;
    this.navigation = {
      name, goal, poiId, route,
      tracker: new RouteTracker(route, { offRouteM: Math.max(1.1, cell * 1.5), arriveM: Math.max(0.6, cell * 0.75) }),
      last: null,
    };
    this.drawRoute(route);
    this.guide.classList.remove('hidden');
    document.body.classList.add('wf-nav');
    this.toast(`ROUTE · ${formatDistance(route.length)} · ${formatEta(route.length)}`);
    this.emit();
  }

  private drawRoute(route: Route): void {
    this.o.viewer.setRoute(route.path);
    this.o.minimap.setRoute(route.path);
  }

  /** End navigation. `clearLine` is false when another module now owns the route line. */
  stop(clearLine = true): void {
    if (!this.navigation) return;
    this.setAutoWalk(false);
    this.navigation = null;
    this.guide.classList.add('hidden');
    document.body.classList.remove('wf-nav');
    this.o.minimap.setPin(null);
    if (clearLine) {
      this.o.viewer.setRoute([]);
      this.o.minimap.setRoute(null);
    }
    this.emit();
  }

  /** Obstacles changed (sandbox): replan from where the walker stands now. */
  refresh(): void {
    const n = this.navigation;
    if (!n) return;
    const before = n.last?.remaining ?? n.route.length;
    const route = this.computeRoute(n.goal, n.name, n.poiId);
    if (!route) {
      this.o.viewer.setRoute([]);
      this.o.minimap.setRoute(null);
      this.toast('ROUTE BLOCKED · CLEAR A GAP', 2.5);
      return;
    }
    n.route = route;
    n.tracker = new RouteTracker(route, { offRouteM: n.tracker.offRouteM, arriveM: n.tracker.arriveM });
    this.drawRoute(route);
    if (Math.abs(route.length - before) > 0.3) {
      this.toast(`REROUTED · ${formatDistance(before)} → ${formatDistance(route.length)}`, 2.4);
    }
    this.emit();
  }

  private renderGuide(u: TrackUpdate): void {
    const ctl = this.o.controls;
    const p = this.player;
    const bearing = Math.atan2(u.lookahead[1] - p[1], u.lookahead[0] - p[0]);
    let rel = bearing - ctl.heading;
    rel = Math.atan2(Math.sin(rel), Math.cos(rel));
    const arrow = this.guide.querySelector('#wf-arrow i') as HTMLElement;
    arrow.style.transform = `rotate(${(-rel * 180) / Math.PI}deg)`;
    this.guide.querySelector('#wf-instr')!.textContent = u.instruction;
    this.guide.querySelector('#wf-sub')!.textContent = u.state === 'arrived'
      ? 'YOU ARE HERE'
      : `${formatDistance(u.remaining)} LEFT · ${formatEta(u.remaining)} · ${this.navigation!.name.toUpperCase()}`;
    (this.guide.querySelector('#wf-progress') as HTMLElement).style.width = `${Math.round(u.progress * 100)}%`;
    this.guide.classList.toggle('off', u.state === 'off-route');
    this.guide.classList.toggle('done', u.state === 'arrived');
  }

  /* ------------------------------------------------------------- tagging */

  private floorPointAhead(): Pt {
    const cam = this.o.viewer.camera;
    const dir = new THREE.Vector3();
    cam.getWorldDirection(dir);
    if (dir.y < -0.05) {
      const t = -cam.position.y / dir.y;
      if (t > 0 && t < 10) {
        const hit = cam.position.clone().addScaledVector(dir, t);
        return [hit.x, -hit.z];
      }
    }
    const h = this.o.controls.heading;
    return [this.player[0] + Math.cos(h) * 1.5, this.player[1] + Math.sin(h) * 1.5];
  }

  startTag(): void {
    this.closeSearch();
    const at = this.floorPointAhead();
    this.tagPoint = at;
    document.exitPointerLock?.();
    if (!this.tagGhost) {
      this.tagGhost = new THREE.Mesh(
        new THREE.RingGeometry(0.12, 0.26, 4, 1),
        new THREE.MeshBasicMaterial({ color: 0x69d2ff, side: THREE.DoubleSide, transparent: true, opacity: 0.95 }),
      );
      this.tagGhost.rotation.x = -Math.PI / 2;
      this.o.viewer.scene.add(this.tagGhost);
    }
    this.tagGhost.position.copy(navToThree(at[0], at[1], 0.02));
    this.tagGhost.visible = true;
    this.tagForm.reset();
    this.tagForm.classList.remove('hidden');
    document.body.classList.add('wf-modal');
    requestAnimationFrame(() => (this.tagForm.elements.namedItem('name') as HTMLInputElement).focus());
  }

  private cancelTag(): void {
    this.tagPoint = null;
    if (this.tagGhost) this.tagGhost.visible = false;
    this.tagForm.classList.add('hidden');
    if (!this.searchOpen) document.body.classList.remove('wf-modal');
  }

  private saveTag(): void {
    if (!this.tagPoint) return;
    const f = new FormData(this.tagForm);
    const name = String(f.get('name') ?? '').trim();
    if (!name) return;
    let id = `local-${slugify(name)}`, k = 2;
    while (this.index.get(id)) id = `local-${slugify(name)}-${k++}`;
    const poi: Poi = {
      id,
      name,
      category: String(f.get('category') ?? 'other'),
      room: String(f.get('room') ?? '').trim(),
      aliases: String(f.get('aliases') ?? '').split(',').map((s) => s.trim()).filter(Boolean),
      description: '',
      position: [Number(this.tagPoint[0].toFixed(3)), Number(this.tagPoint[1].toFixed(3))],
      height: 1.2,
      source: 'local',
    };
    this.index.add(poi);
    this.saveLocal();
    this.cancelTag();
    this.select(poi);
    this.toast(`TAGGED · ${name.toUpperCase()}`);
  }

  private removeLocal(poi: Poi): void {
    if (poi.source !== 'local') return;
    if (this.navigation?.poiId === poi.id) this.stop();
    this.index.remove(poi.id);
    this.saveLocal();
    this.select(null);
    this.toast(`REMOVED · ${poi.name.toUpperCase()}`);
  }

  /* --------------------------------------------------------------- input */

  private wireInput(): void {
    this.input.addEventListener('input', () => this.runSearch());
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); this.setActive(this.active + 1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); this.setActive(this.active - 1); }
      else if (e.key === 'Enter') { e.preventDefault(); this.pick(this.active, e.shiftKey); }
      else if (e.key === 'Escape') { e.preventDefault(); this.closeSearch(); }
    });

    window.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.code === 'KeyK') {
        e.preventDefault();
        if (this.searchOpen) this.closeSearch(); else this.openSearch();
        return;
      }
      if (isTyping(e) || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === '/' && !e.repeat) {
        e.preventDefault();
        this.openSearch();
      } else if (e.code === 'KeyE' && !e.repeat) {
        e.preventDefault();
        this.startTag();
      } else if (e.code === 'KeyJ' && this.selected && !e.repeat) {
        this.jump(this.selected);
      } else if (e.code === 'KeyN' && this.selected && !e.repeat) {
        this.navigate(this.selected);
      } else if (e.code === 'KeyX' && this.navigation && !e.repeat) {
        this.stop();
      } else if (e.code === 'KeyF' && this.navigation && !e.repeat) {
        this.setAutoWalk(!this.autoWalk);
      } else if (this.autoWalk && /^(Key[WASD]|Arrow(Up|Down|Left|Right))$/.test(e.code)) {
        this.setAutoWalk(false);   // the user takes the wheel back
        this.toast('AUTO-WALK OFF');
      } else if (e.code === 'Escape') {
        if (!this.tagForm.classList.contains('hidden')) this.cancelTag();
        else if (this.selected) this.select(null);
      }
    });

    // Capture phase on the target fires before the walk/sandbox click handlers,
    // so a click on a marker can claim the event instead of grabbing the mouse.
    const canvas = this.o.canvas;
    canvas.addEventListener('click', (e) => {
      if (this.o.isSandboxActive?.()) return;
      const locked = document.pointerLockElement === canvas;
      const r = canvas.getBoundingClientRect();
      const hit = locked
        ? this.aimed
        : this.markers.pick(this.o.viewer.camera, e.clientX - r.left, e.clientY - r.top, r.width, r.height, 28);
      if (hit) {
        e.stopImmediatePropagation();
        this.select(hit);
      }
    }, { capture: true });

    this.o.minimapCanvas.addEventListener('click', (e) => {
      const world = this.o.minimap.toWorld(e.clientX, e.clientY);
      const tol = (14 * this.o.minimap.cssToMap) / this.o.minimap.pixelsPerMetre;
      const near = this.index.nearest(world[0], world[1], tol);
      if (near) {
        this.select(near.poi);
        return;
      }
      if (this.o.costmap.isBlocked(world[0], world[1])) {
        this.toast('THAT SPOT IS NOT WALKABLE');
        return;
      }
      this.navigateToPoint(world, 'Pin');
    });
    this.o.minimapCanvas.style.cursor = 'pointer';
  }

  /** Apply ?q= / ?poi= / ?nav= after everything else has booted. */
  applyDeepLinks(params: URLSearchParams): void {
    const nav = params.get('nav');
    const poi = params.get('poi');
    const q = params.get('q');
    if (nav) {
      const p = this.index.get(nav);
      if (p) { this.select(p); this.navigate(p); } else this.toast(`UNKNOWN POINT ${nav.toUpperCase()}`);
    } else if (poi) {
      const p = this.index.get(poi);
      if (p) this.select(p); else this.toast(`UNKNOWN POINT ${poi.toUpperCase()}`);
    }
    if (q !== null) this.openSearch(q);
  }

  /* ----------------------------------------------------------- auto-walk */

  setAutoWalk(on: boolean): void {
    this.autoWalk = on && !!this.navigation;
    this.guide.classList.toggle('auto', this.autoWalk);
    const btn = this.guide.querySelector('#wf-auto');
    if (btn) btn.innerHTML = this.autoWalk ? '<kbd>F</kbd> STOP' : '<kbd>F</kbd> AUTO';
    if (this.autoWalk) this.toast('AUTO-WALK · ANY MOVE KEY TO TAKE OVER');
  }

  private autoStep(n: ActiveNavigation, dt: number): void {
    const ctl = this.o.controls;
    const p = this.player;
    const proj = projectOntoRoute(n.route, p);
    // Look further ahead on long straights, closer on corners.
    const target = pointAlong(n.route, proj.along + Math.max(0.6, Math.min(1.4, this.o.costmap.cell * 1.2)));
    const step = pursuitStep(p, ctl.heading, target, dt);
    ctl.yaw = step.heading - Math.PI / 2;
    ctl.pitch += (-0.05 - ctl.pitch) * Math.min(1, dt * 3);
    const c = this.o.costmap;
    const [x, y] = ctl.position;
    if (!c.isBlockedRadius(x + step.dx, y + step.dy, WALKER_RADIUS)) {
      ctl.position[0] = x + step.dx; ctl.position[1] = y + step.dy;
    } else if (!c.isBlockedRadius(x + step.dx, y, WALKER_RADIUS)) {
      ctl.position[0] = x + step.dx;
    } else if (!c.isBlockedRadius(x, y + step.dy, WALKER_RADIUS)) {
      ctl.position[1] = y + step.dy;
    }
    ctl.update(0);
  }

  /* --------------------------------------------------------------- frame */

  update(dt: number): void {
    const ctl = this.o.controls;

    if (this.flight) {
      const f = this.flight;
      f.t = Math.min(1, f.t + dt / f.dur);
      const k = ease(f.t);
      ctl.position[0] = f.from[0] + (f.to[0] - f.from[0]) * k;
      ctl.position[1] = f.from[1] + (f.to[1] - f.from[1]) * k;
      ctl.yaw = lerpAngle(f.yaw0, f.yaw1, k);
      ctl.pitch = f.pitch0 + (-0.08 - f.pitch0) * k;
      ctl.update(0);   // sync the camera this frame
      if (f.t >= 1) this.flight = null;
    }

    const w = window.innerWidth, h = window.innerHeight;
    this.markers.update(dt, this.o.viewer.camera, w, h);

    const locked = document.pointerLockElement === this.o.canvas;
    this.aimed = locked && !this.o.isSandboxActive?.()
      ? this.markers.pick(this.o.viewer.camera, w / 2, h / 2, w, h, 44)
      : null;
    this.aimLabel.classList.toggle('hidden', !this.aimed);
    if (this.aimed) this.aimLabel.textContent = `CLICK · ${this.aimed.name.toUpperCase()}`;

    const n = this.navigation;
    if (n && this.autoWalk && !this.flight) this.autoStep(n, dt);
    if (n) {
      this.rerouteTimer = Math.max(0, this.rerouteTimer - dt);
      const u = n.tracker.update(this.player);
      n.last = u;
      if (u.state === 'off-route' && this.rerouteTimer === 0) {
        this.rerouteTimer = REROUTE_COOLDOWN_S;
        const route = this.computeRoute(n.goal, n.name, n.poiId);
        if (route) {
          n.route = route;
          n.tracker = new RouteTracker(route, { offRouteM: n.tracker.offRouteM, arriveM: n.tracker.arriveM });
          this.drawRoute(route);
        }
      }
      this.renderGuide(u);
      if (u.state === 'arrived' && !this.guide.dataset.arrived) {
        this.guide.dataset.arrived = '1';
        this.toast(`ARRIVED · ${n.name.toUpperCase()}`, 2.5);
        this.o.viewer.setRoute([]);
        this.o.minimap.setRoute(null);
        setTimeout(() => {
          if (this.navigation === n) this.stop();
          delete this.guide.dataset.arrived;
        }, 2500);
      }
    }

    if (this.toastTimer > 0) {
      this.toastTimer -= dt;
      if (this.toastTimer <= 0) this.toastEl.classList.remove('show');
    }
  }
}
