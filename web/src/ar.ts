/**
 * AR wayfinding preview.
 *
 * A phone has no idea where it is inside the twin, so we give it reference
 * points: printed QR "anchor" signs whose position and facing direction are
 * known in the nav frame (anchors.json, produced by `namma anchors`).
 *
 *   1. scan a sign     → the walker is placed at the sign's pose in the twin
 *   2. turn the phone  → device orientation turns the walker (relative to the
 *                        reading at lock time, so no magnetometer calibration)
 *   3. walk            → a step detector dead-reckons forward along the heading,
 *                        sliding along walls via the costmap
 *   4. next sign       → position error resets to zero
 *
 * The overlay draws the live camera feed, a floor arrow aimed at the route's
 * look-ahead point, and the current instruction from the shared navigator.
 * Without a camera / BarcodeDetector it degrades to a manual preview: choose
 * the anchor from a list and press LOCK.
 *
 * QR payloads accepted: a viewer URL with ?anchor=<id>, "ag:<capture>:<id>",
 * or a bare anchor id. Opening such a URL directly also spawns at the anchor.
 */

import type { Costmap } from './nav';
import type { WalkControls } from './controls';
import type { Pt } from './guidance';
import { formatDistance } from './guidance';
import type { Wayfinding } from './wayfinding';

export interface Anchor {
  id: string;
  label: string;
  position: Pt;
  /** Heading (nav radians) of someone standing at the sign and reading it. */
  heading: number;
  payload?: string;
}

/* ------------------------------------------------------------ pure parts */

export function parseAnchors(doc: unknown): Anchor[] {
  const list = Array.isArray(doc) ? doc : (doc as { anchors?: unknown[] } | null)?.anchors;
  if (!Array.isArray(list)) return [];
  const out: Anchor[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const id = typeof r.id === 'string' ? r.id.trim() : '';
    const pos = Array.isArray(r.position) ? r.position.map(Number) : [];
    const heading = Number(r.heading);
    if (!id || seen.has(id) || pos.length < 2 || !pos.slice(0, 2).every(Number.isFinite) || !Number.isFinite(heading)) continue;
    seen.add(id);
    out.push({
      id,
      label: typeof r.label === 'string' && r.label.trim() ? r.label.trim() : id.toUpperCase(),
      position: [pos[0], pos[1]],
      heading,
      payload: typeof r.payload === 'string' ? r.payload : undefined,
    });
  }
  return out;
}

export async function loadAnchors(base: string): Promise<Anchor[]> {
  try {
    const res = await fetch(`${base}/anchors.json`);
    return res.ok ? parseAnchors(await res.json()) : [];
  } catch {
    return [];
  }
}

/** Resolve a scanned QR payload to an anchor of this capture. */
export function matchPayload(payload: string, anchors: Anchor[], capture: string): Anchor | null {
  const text = payload.trim();
  const byId = (id: string | null | undefined) => (id ? anchors.find((a) => a.id === id) ?? null : null);
  const exact = anchors.find((a) => a.payload && a.payload === text);
  if (exact) return exact;
  if (/^https?:\/\//i.test(text)) {
    try {
      const url = new URL(text);
      const cap = url.searchParams.get('capture');
      if (cap && cap !== capture) return null;
      return byId(url.searchParams.get('anchor'));
    } catch {
      return null;
    }
  }
  const m = /^ag:([^:]+):(.+)$/i.exec(text);
  if (m) return m[1] === capture ? byId(m[2]) : null;
  return byId(text);
}

/**
 * Walker heading after the phone turned. `alpha` readings are degrees,
 * counter-clockwise (DeviceOrientation alpha); compass readings are degrees
 * clockwise (iOS webkitCompassHeading).
 */
export function headingFromReadings(
  lockHeading: number, lockReading: number, reading: number, clockwise: boolean,
): number {
  let d = ((reading - lockReading) * Math.PI) / 180;
  if (clockwise) d = -d;
  const h = lockHeading + d;
  return Math.atan2(Math.sin(h), Math.cos(h));
}

/**
 * Peak-based pedometer on acceleration magnitude (m/s², gravity included).
 * A step is a rising crossing of `threshold` above a slow baseline, re-armed
 * once the signal falls back, with a minimum gap between steps.
 */
export class StepDetector {
  private fast = 0;
  private slow = 0;
  private armed = true;
  private lastStep = -Infinity;
  private primed = false;
  count = 0;

  constructor(
    private readonly threshold = 1.1,
    private readonly minGapS = 0.28,
  ) {}

  /** Feed one sample; returns true if it completed a step. */
  push(tS: number, magnitude: number): boolean {
    if (!this.primed) {
      this.fast = this.slow = magnitude;
      this.primed = true;
      return false;
    }
    this.fast += (magnitude - this.fast) * 0.35;
    this.slow += (magnitude - this.slow) * 0.02;
    const signal = this.fast - this.slow;
    if (this.armed && signal > this.threshold && tS - this.lastStep >= this.minGapS) {
      this.armed = false;
      this.lastStep = tS;
      this.count++;
      return true;
    }
    if (!this.armed && signal < this.threshold * 0.35) this.armed = true;
    return false;
  }
}

/* -------------------------------------------------------------------- UI */

interface BarcodeDetectorLike {
  detect(source: CanvasImageSource): Promise<{ rawValue: string }[]>;
}
type BarcodeDetectorCtor = new (opts: { formats: string[] }) => BarcodeDetectorLike;

export interface ArOptions {
  wayfinding: Wayfinding;
  controls: WalkControls;
  costmap: Costmap;
  capture: string;
  anchors: Anchor[];
}

const STEP_LENGTH_M = 0.68;

export class ArView {
  private readonly o: ArOptions;
  private root!: HTMLElement;
  private video!: HTMLVideoElement;
  private stream: MediaStream | null = null;
  private detector: BarcodeDetectorLike | null = null;
  private scanTimer = 0;
  private scanning = false;
  private openState = false;
  private lock: { anchor: Anchor; reading: number | null; clockwise: boolean; at: number } | null = null;
  private reading: { value: number; clockwise: boolean } | null = null;
  private steps = new StepDetector();
  private stepCount = 0;
  private readonly onOrient = (e: DeviceOrientationEvent) => this.handleOrientation(e);
  private readonly onMotion = (e: DeviceMotionEvent) => this.handleMotion(e);

  constructor(opts: ArOptions) {
    this.o = opts;
    this.build();
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'wf-ar-btn';
    btn.innerHTML = '<kbd>V</kbd> AR';
    btn.title = opts.anchors.length ? 'AR wayfinding' : 'AR wayfinding (no anchors in this capture)';
    btn.addEventListener('click', () => this.open());
    opts.wayfinding.bar.append(btn);
    window.addEventListener('keydown', (e) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA')) return;
      if (e.code === 'KeyV' && !e.repeat && !e.ctrlKey && !e.metaKey) {
        if (this.openState) this.close(); else this.open();
      } else if (e.code === 'Escape' && this.openState) {
        this.close();
      }
    });
    opts.wayfinding.onChange(() => this.render());
  }

  get isOpen(): boolean { return this.openState; }

  private build(): void {
    this.root = document.createElement('section');
    this.root.id = 'ar';
    this.root.className = 'hidden';
    this.root.setAttribute('aria-label', 'AR wayfinding');
    const anchors = this.o.anchors;
    this.root.innerHTML = `
      <video id="ar-video" playsinline muted></video>
      <div id="ar-shade"></div>
      <header id="ar-top"><span id="ar-state">AR / SCAN AN ANCHOR SIGN</span><button type="button" id="ar-close" aria-label="Close AR">×</button></header>
      <div id="ar-stage"><div id="ar-arrow"><i></i></div></div>
      <div id="ar-card">
        <div id="ar-instr">PICK A DESTINATION</div>
        <div id="ar-sub"></div>
      </div>
      <footer id="ar-bottom">
        <select id="ar-anchor" aria-label="Anchor">${anchors.length
          ? anchors.map((a) => `<option value="${a.id}">${a.label.replace(/</g, '&lt;')}</option>`).join('')
          : '<option value="">NO ANCHORS IN THIS CAPTURE</option>'}</select>
        <button type="button" id="ar-lock">LOCK HERE</button>
        <button type="button" id="ar-find">FIND PLACE</button>
      </footer>`;
    (document.getElementById('app') ?? document.body).append(this.root);
    this.video = this.root.querySelector('#ar-video')!;
    this.root.querySelector('#ar-close')!.addEventListener('click', () => this.close());
    this.root.querySelector('#ar-lock')!.addEventListener('click', () => {
      const id = (this.root.querySelector('#ar-anchor') as HTMLSelectElement).value;
      const a = this.o.anchors.find((x) => x.id === id);
      if (a) this.lockTo(a);
    });
    this.root.querySelector('#ar-find')!.addEventListener('click', () => {
      this.close();
      this.o.wayfinding.openSearch();
    });
  }

  async open(): Promise<void> {
    if (this.openState) return;
    this.openState = true;
    document.exitPointerLock?.();
    this.root.classList.remove('hidden');
    document.body.classList.add('ar-on');
    this.render();

    // iOS asks for motion permission from a user gesture; others just work.
    const DOE = DeviceOrientationEvent as unknown as { requestPermission?: () => Promise<string> };
    try { await DOE.requestPermission?.(); } catch { /* denied or unsupported */ }
    const DME = DeviceMotionEvent as unknown as { requestPermission?: () => Promise<string> };
    try { await DME.requestPermission?.(); } catch { /* denied or unsupported */ }
    window.addEventListener('deviceorientation', this.onOrient);
    window.addEventListener('devicemotion', this.onMotion);

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } }, audio: false,
      });
      this.video.srcObject = this.stream;
      await this.video.play();
      this.root.classList.add('live');
    } catch {
      this.root.classList.remove('live');
      this.setState('NO CAMERA · PREVIEW MODE · PICK AN ANCHOR AND LOCK');
    }
    const BD = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
    if (BD && this.stream) {
      try { this.detector = new BD({ formats: ['qr_code'] }); } catch { this.detector = null; }
    }
    if (!this.detector && this.stream) this.setState('CAMERA ON · QR SCAN UNSUPPORTED HERE · PICK AN ANCHOR AND LOCK');
  }

  close(): void {
    if (!this.openState) return;
    this.openState = false;
    this.root.classList.add('hidden');
    document.body.classList.remove('ar-on');
    window.removeEventListener('deviceorientation', this.onOrient);
    window.removeEventListener('devicemotion', this.onMotion);
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.video.srcObject = null;
  }

  /** ?anchor=<id> spawns the walker at that sign (QR codes can be plain links). */
  applyDeepLinks(params: URLSearchParams): void {
    const id = params.get('anchor');
    if (!id) return;
    const a = this.o.anchors.find((x) => x.id === id);
    if (a) this.lockTo(a, false);
  }

  private setState(text: string): void {
    const el = this.root.querySelector('#ar-state');
    if (el) el.textContent = text;
  }

  lockTo(anchor: Anchor, announce = true): void {
    const ctl = this.o.controls;
    ctl.position[0] = anchor.position[0];
    ctl.position[1] = anchor.position[1];
    ctl.yaw = anchor.heading - Math.PI / 2;
    ctl.pitch = 0;
    ctl.update(0);
    this.lock = {
      anchor,
      reading: this.reading?.value ?? null,
      clockwise: this.reading?.clockwise ?? false,
      at: performance.now(),
    };
    this.stepCount = 0;
    (this.root.querySelector('#ar-anchor') as HTMLSelectElement).value = anchor.id;
    this.o.wayfinding.refresh();
    if (announce) this.o.wayfinding.toast(`LOCKED · ${anchor.label.toUpperCase()}`);
    this.render();
  }

  private handleOrientation(e: DeviceOrientationEvent): void {
    const compass = (e as DeviceOrientationEvent & { webkitCompassHeading?: number }).webkitCompassHeading;
    if (typeof compass === 'number' && Number.isFinite(compass)) this.reading = { value: compass, clockwise: true };
    else if (e.alpha !== null) this.reading = { value: e.alpha, clockwise: false };
    if (!this.lock || !this.reading) return;
    if (this.lock.reading === null) {
      this.lock.reading = this.reading.value;
      this.lock.clockwise = this.reading.clockwise;
    }
    const h = headingFromReadings(this.lock.anchor.heading, this.lock.reading, this.reading.value, this.lock.clockwise);
    this.o.controls.yaw = h - Math.PI / 2;
  }

  private handleMotion(e: DeviceMotionEvent): void {
    if (!this.lock || !this.openState) return;
    const a = e.accelerationIncludingGravity;
    if (!a || a.x === null || a.y === null || a.z === null) return;
    const mag = Math.hypot(a.x, a.y, a.z);
    if (!this.steps.push(performance.now() / 1000, mag)) return;
    this.stepCount++;
    const ctl = this.o.controls;
    const h = ctl.heading;
    const dx = Math.cos(h) * STEP_LENGTH_M, dy = Math.sin(h) * STEP_LENGTH_M;
    const [x, y] = ctl.position;
    const c = this.o.costmap;
    if (!c.isBlockedRadius(x + dx, y + dy, 0.16)) { ctl.position[0] = x + dx; ctl.position[1] = y + dy; }
    else if (!c.isBlockedRadius(x + dx, y, 0.16)) ctl.position[0] = x + dx;
    else if (!c.isBlockedRadius(x, y + dy, 0.16)) ctl.position[1] = y + dy;
  }

  private async scan(): Promise<void> {
    if (!this.detector || this.scanning || this.video.readyState < 2) return;
    this.scanning = true;
    try {
      const codes = await this.detector.detect(this.video);
      for (const c of codes) {
        const a = matchPayload(c.rawValue, this.o.anchors, this.o.capture);
        if (a && a.id !== this.lock?.anchor.id) { this.lockTo(a); break; }
        if (a && this.lock && performance.now() - this.lock.at > 4000) { this.lockTo(a); break; }
      }
    } catch {
      // transient detector errors are fine; try again next tick
    } finally {
      this.scanning = false;
    }
  }

  private render(): void {
    if (!this.openState) return;
    const nav = this.o.wayfinding.navigation;
    const instr = this.root.querySelector('#ar-instr')!;
    const sub = this.root.querySelector('#ar-sub')!;
    const arrow = this.root.querySelector('#ar-arrow') as HTMLElement;
    if (this.lock) {
      const secs = Math.round((performance.now() - this.lock.at) / 1000);
      this.setState(`LOCKED · ${this.lock.anchor.label.toUpperCase()} · ${secs}S AGO · ${this.stepCount} STEPS`);
    } else if (this.root.classList.contains('live') && this.detector) {
      this.setState('AR / POINT THE CAMERA AT AN ANCHOR SIGN');
    }
    if (!nav || !nav.last) {
      instr.textContent = 'PICK A DESTINATION';
      sub.textContent = this.lock ? 'FIND PLACE → NAVIGATE' : 'SCAN OR LOCK AN ANCHOR FIRST';
      arrow.classList.add('idle');
      return;
    }
    const u = nav.last;
    arrow.classList.remove('idle');
    const ctl = this.o.controls;
    const bearing = Math.atan2(u.lookahead[1] - ctl.position[1], u.lookahead[0] - ctl.position[0]);
    const rel = Math.atan2(Math.sin(bearing - ctl.heading), Math.cos(bearing - ctl.heading));
    (arrow.querySelector('i') as HTMLElement).style.transform = `rotate(${(-rel * 180) / Math.PI}deg)`;
    instr.textContent = u.instruction;
    sub.textContent = u.state === 'arrived'
      ? 'YOU ARE HERE'
      : `${formatDistance(u.remaining)} TO ${nav.name.toUpperCase()}${this.lock ? '' : ' · NOT LOCKED'}`;
    arrow.classList.toggle('done', u.state === 'arrived');
  }

  update(dt: number): void {
    if (!this.openState) return;
    this.scanTimer += dt;
    if (this.scanTimer > 0.25) {
      this.scanTimer = 0;
      void this.scan();
    }
    this.render();
  }
}
