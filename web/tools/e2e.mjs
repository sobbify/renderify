#!/usr/bin/env node
/**
 * End-to-end smoke + performance check against a running viewer.
 *
 *   npm run build && npx vite preview --port 4173 &
 *   npm run e2e                                    # every space in examples.json (or the default)
 *   npm run e2e -- --url http://127.0.0.1:4173/ --capture eyefultower-apartment --seconds 8 --min-fps 20
 *
 * For each space it records, in e2e-out/report.json:
 *   - load time until the first status line,
 *   - frames per second over --seconds of rendering (requestAnimationFrame count),
 *   - page errors and console errors (the run fails on any),
 *   - a wayfinding smoke test when the space has points: search -> card -> navigate,
 *   - screenshots (default view and, if run, navigation).
 *
 * Needs Playwright with Chromium:  npm i -D playwright && npx playwright install chromium
 * Headless software GL is much slower than a real GPU; treat --min-fps as a
 * regression guard for the machine you run it on, not an absolute target.
 */
import { mkdir, writeFile } from 'node:fs/promises';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : 'true']);
    return acc;
  }, []),
);
const BASE = (args.url ?? 'http://127.0.0.1:4173/').replace(/\/?$/, '/');
const SECONDS = Number(args.seconds ?? 6);
const MIN_FPS = Number(args['min-fps'] ?? 0);
const OUT = args.out ?? 'e2e-out';
const WIDTH = Number(args.width ?? 1440), HEIGHT = Number(args.height ?? 810);

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  console.error('playwright is not installed: npm i -D playwright && npx playwright install chromium');
  process.exit(2);
}

async function spaces() {
  if (args.capture) return [args.capture];
  try {
    const res = await fetch(`${BASE}artifacts/examples.json`);
    if (res.ok) {
      const ids = ((await res.json()).examples ?? []).map((e) => e.id).filter(Boolean);
      if (ids.length) return ids;
    }
  } catch { /* fall through */ }
  return [null]; // the viewer's default capture
}

await mkdir(OUT, { recursive: true });
const browser = await chromium.launch({ args: ['--use-gl=angle', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const results = [];
let failed = false;

for (const id of await spaces()) {
  const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: 1.5 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
  const name = id ?? 'default';
  const url = id ? `${BASE}?capture=${encodeURIComponent(id)}&clean` : `${BASE}?clean`;
  const t0 = Date.now();
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => {
    const s = document.getElementById('subtitle')?.textContent ?? '';
    return /walkable|failed/.test(s);
  }, null, { timeout: 60_000 }).catch(() => errors.push('timeout waiting for the status line'));
  const loadMs = Date.now() - t0;

  const fps = await page.evaluate((seconds) => new Promise((resolve) => {
    let frames = 0;
    const start = performance.now();
    const tick = (now) => {
      frames++;
      if (now - start < seconds * 1000) requestAnimationFrame(tick);
      else resolve(frames / ((now - start) / 1000));
    };
    requestAnimationFrame(tick);
  }), SECONDS);
  await page.screenshot({ path: `${OUT}/${name}-view.png` });

  let wayfinding = 'skipped (no points)';
  const firstPoint = await page.evaluate(async () => {
    try {
      const base = new URL('.', location.href);
      const cap = new URLSearchParams(location.search).get('capture') ?? 'eyefultower-apartment';
      const res = await fetch(new URL(`artifacts/${cap}/pois.json`, base));
      if (!res.ok) return null;
      return (await res.json()).pois?.[0]?.name ?? null;
    } catch { return null; }
  });
  if (firstPoint) {
    await page.keyboard.press('Slash');
    await page.keyboard.type(firstPoint.slice(0, Math.max(3, firstPoint.length - 1)));
    await page.keyboard.press('Shift+Enter');
    await page.waitForTimeout(600);
    const instr = await page.textContent('#wf-instr').catch(() => null);
    wayfinding = instr ? `ok: ${instr}` : 'FAILED: no guidance shown';
    if (!instr) failed = true;
    await page.screenshot({ path: `${OUT}/${name}-navigate.png` });
  }

  const ok = errors.length === 0 && fps >= MIN_FPS;
  if (!ok) failed = true;
  const r = { space: name, ok, loadMs, fps: Math.round(fps * 10) / 10, wayfinding, errors };
  results.push(r);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(28)} ${r.fps} fps  load ${loadMs} ms  ${wayfinding}`);
  for (const e of errors) console.log(`      ${e}`);
  await page.close();
}

await browser.close();
await writeFile(`${OUT}/report.json`, JSON.stringify({ base: BASE, seconds: SECONDS, minFps: MIN_FPS, results }, null, 2) + '\n');
process.exit(failed ? 1 : 0);
