                                     
   
                                                
                                                                                      
                                                                               
                                                                           
                                                          
   

/// <reference types="vite/client" />

import { decodeGrid, loadCloud, loadNav, type NavData } from './artifacts';
import { PRODUCT_NAME, PRODUCT_TAGLINE } from './brand';
import { WalkControls } from './controls';
import { Minimap } from './minimap';
import { Costmap } from './nav';
import { Sandbox } from './sandbox';
import { SplatLayer } from './splat';
import { Viewer } from './viewer';
import { ArView, loadAnchors } from './ar';
import { loadPois } from './pois';
import { mountSpacePicker } from './spaces';
import { Wayfinding } from './wayfinding';
import './wayfinding.css';

const params = new URLSearchParams(location.search);
const CAPTURE = params.get('capture') ?? 'eyefultower-apartment';
const BASE = `${import.meta.env.BASE_URL}artifacts/${CAPTURE}`;
                                                                         
                                                                           
                                                                           
                                                                            
                                 
const RENDER_PIXELS = 1_900_000;
const MIN_ADAPTIVE_SCALE = 0.6;
const requestedScale = Number(params.get('scale'));
const MANUAL_SCALE = Number.isFinite(requestedScale) && requestedScale > 0;
const INITIAL_SCALE = MANUAL_SCALE
  ? Math.min(1, Math.max(0.35, requestedScale))
  : Math.min(1, Math.max(0.5, Math.sqrt(RENDER_PIXELS / (window.innerWidth * window.innerHeight))));
const SPLAT_ALPHA = Math.min(255, Math.max(1, Number(params.get('alpha')) || 40));
const SPLAT_MAX_PX = Math.min(2048, Math.max(32, Number(params.get('splatpx')) || 512));

const titleEl = document.getElementById('title');
if (titleEl) titleEl.textContent = PRODUCT_NAME.toUpperCase();
document.title = `SOBMACHINE / ${PRODUCT_NAME}`;

const subtitle = document.getElementById('subtitle') as HTMLDivElement;
const hint = document.getElementById('center-hint') as HTMLDivElement;
const canvas = document.getElementById('view') as HTMLCanvasElement;
const minimapCanvas = document.getElementById('minimap') as HTMLCanvasElement;
const mapWrap = document.getElementById('map-wrap') as HTMLDivElement;
const help = document.getElementById('help') as HTMLDivElement;
const sceneReference = document.getElementById('scene-reference');
if (sceneReference && CAPTURE !== 'eyefultower-apartment') sceneReference.remove();

                                                              
                                                                             
const CLEAN = params.has('clean');
if (CLEAN) hint.classList.add('hidden');

const TOUCH = window.matchMedia('(pointer: coarse)').matches || navigator.maxTouchPoints > 0;
if (TOUCH) {
  hint.textContent = 'drag to look · left thumb to walk';
  help.innerHTML = '<b>drag</b> look · <b>left thumb</b> walk · rotate for the full view';
  canvas.addEventListener('touchstart', () => hint.classList.add('hidden'), { passive: true, once: true });
}

interface Meta {
  capture?: string;
  cloud_points?: number;
  walkable_area_m2?: number;
  qa_overall?: string;
  splat?: { present: boolean; gaussians?: number; file?: string; rotation_xyz_deg?: [number, number, number] };
}

async function loadMeta(): Promise<Meta> {
  try {
    const res = await fetch(`${BASE}/meta.json`);
    if (res.ok) return (await res.json()) as Meta;
  } catch {
                          
  }
  return {};
}

async function boot(): Promise<void> {
  subtitle.textContent = `${PRODUCT_NAME} · ${PRODUCT_TAGLINE} · fetching ${CAPTURE}…`;
  const [nav, meta] = await Promise.all([loadNav(BASE), loadMeta()]);
  const grid = await decodeGrid(nav.grid);
  // Optional wayfinding artifacts: missing files simply mean no points / no anchors.
  const [bundlePois, anchors] = await Promise.all([loadPois(BASE), loadAnchors(BASE)]);
  const costmap = new Costmap(nav, grid);

  const viewer = new Viewer(canvas, INITIAL_SCALE);
  viewer.setNavCamera(nav);
  viewer.addGroundGrid(40);
  viewer.addOutline(nav.outline);
  viewer.addTrajectory(nav.trajectory);

  const cloud = await loadCloud(BASE);
  const nPoints = cloud ? viewer.addPointCloud(cloud.positions, cloud.colors) : 0;

                                                                          
  // Progressive loading: the point cloud is walkable immediately, the splat
  // streams in the background and takes over rendering once it has landed.
  // ?wait=1 restores the old behaviour (block until the splat is ready).
  let splat: SplatLayer | null = null;
  let splatState: 'none' | 'streaming' | 'ready' | 'failed' = 'none';
  let splatTask: Promise<void> | null = null;
  if (meta.splat?.present) {
    try {
      const layer = new SplatLayer(viewer.renderer, viewer.scene, viewer.camera, {
        alphaThreshold: SPLAT_ALPHA,
        maxScreenSpaceSplatSize: SPLAT_MAX_PX,
      });
      const rotation = meta.splat?.rotation_xyz_deg?.map((degrees) => degrees * Math.PI / 180) as
        [number, number, number] | undefined;
      splatState = 'streaming';
      splatTask = layer.load(`${BASE}/${meta.splat?.file ?? 'splat.splat'}`, nav, rotation ?? [0, 0, 0])
        .then(() => {
          splat = layer;
          splatState = 'ready';
          viewer.setPointsVisible(false);
          viewer.setTrajectoryVisible(false);
          viewer.setDebugVisible(false);
        })
        .catch((err) => {
          console.warn('splat load failed, staying on points:', err);
          splatState = 'failed';
        });
    } catch (err) {
      console.warn('splat init failed, staying on points:', err);
      splatState = 'failed';
    }
  }
  if (splatTask && params.get('wait') === '1') {
    subtitle.textContent = `${CAPTURE} · loading splat…`;
    await splatTask;
  }

  const spawnParam = new URLSearchParams(location.search).get('t');
  const spawn = viewer.spawnAt(nav, spawnParam ? Number(spawnParam) : undefined);
  const controls = new WalkControls(canvas, viewer.camera, costmap, spawn);
  const minimap = new Minimap(minimapCanvas, nav,
    { w: costmap.w, h: costmap.h, data: costmap.data });
  // Plan from above: the scan itself, ceiling cut a little above eye height.
  if (cloud && params.get('plan') !== 'grid') {
    const camZ = nav.cam_height_units * (nav.scale_m_per_unit || 1);
    minimap.setTopView(cloud.positions, cloud.colors, Math.min(2.1, Math.max(1.2, camZ + 0.35)));
  }
  const planLabel = mapWrap.querySelector('.panel-label');
  if (planLabel && minimap.hasTopView) {
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.id = 'plan-mode';
    const sync = () => { toggle.textContent = minimap.mode === 'top' ? 'TOP VIEW' : 'GRID'; };
    toggle.addEventListener('click', (e) => {
      e.stopPropagation();
      minimap.mode = minimap.mode === 'top' ? 'grid' : 'top';
      sync();
    });
    sync();
    planLabel.append(toggle);
  }

                                                                         
                                                                           
                                                    
  const routeBtn = document.getElementById('sandbox-route') as HTMLButtonElement | null;
  const legendRoute = document.getElementById('legend-route');
  const legendProp = document.getElementById('legend-prop');
  const routeEnd: [number, number] | null = nav.trajectory.length > 2
    ? [nav.trajectory[nav.trajectory.length - 1][0], nav.trajectory[nav.trajectory.length - 1][1]]
    : null;
  let routeGoal: [number, number] | null = null;
  let wayfinding: Wayfinding | null = null;
  let routeLabel = '';

  function clearRoute(): void {
    viewer.setRoute([]);
    minimap.setRoute(null);
    routeLabel = '';
    if (legendRoute) legendRoute.style.display = 'none';
    if (routeBtn) {
      routeBtn.textContent = 'Route to end';
      routeBtn.classList.remove('active');
    }
  }

  function refreshRoute(): void {
    if (!routeGoal) {
      clearRoute();
      return;
    }
    const path = costmap.findPath([controls.position[0], controls.position[1]], routeGoal);
    if (!path || path.length < 2) {
      viewer.setRoute([]);
      minimap.setRoute(null);
      routeLabel = 'route: no path';
      if (legendRoute) legendRoute.style.display = 'none';
      if (routeBtn) {
        routeBtn.textContent = 'Clear route';
        routeBtn.classList.add('active');
      }
      return;
    }
    viewer.setRoute(path);
    minimap.setRoute(path);
    let meters = 0;
    for (let i = 1; i < path.length; i++) {
      meters += Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]);
    }
    routeLabel = `route ${path.length} wp · ${meters.toFixed(1)} m`;
    if (legendRoute) legendRoute.style.display = 'inline-flex';
    if (routeBtn) {
      routeBtn.textContent = 'Clear route';
      routeBtn.classList.add('active');
    }
  }

  function setRouteGoal(goal: [number, number] | null): void {
    if (goal) wayfinding?.stop(false);   // the sandbox route takes over the route line
    routeGoal = goal;
    refreshRoute();
  }

  const sandbox = new Sandbox({
    scene: viewer.scene,
    camera: viewer.camera,
    canvas,
    costmap,
    nav,
    get splat() { return splat; },   // the splat may arrive after the sandbox is built
    capture: CAPTURE,
    getPlayer: () => controls.position,
    onChange: () => {
      minimap.setProps(sandbox.transforms());
      if (legendProp) legendProp.style.display = sandbox.isEnabled ? 'inline-flex' : 'none';
      refreshRoute();
      wayfinding?.refresh();               // props moved: replan any active navigation
    },
  });

  routeBtn?.addEventListener('click', () => {
    if (routeGoal) setRouteGoal(null);
    else if (routeEnd) setRouteGoal(routeEnd);
  });
  if (params.has('route') && routeEnd) setRouteGoal(routeEnd);
  if (sandbox.autoEnable) sandbox.setEnabled(true);

  wayfinding = new Wayfinding({
    viewer, minimap, minimapCanvas, costmap, nav, controls, canvas,
    capture: CAPTURE,
    bundlePois,
    onTakeRoute: () => { if (routeGoal) setRouteGoal(null); },
    isSandboxActive: () => sandbox.isEnabled,
  });
  const ar = new ArView({ wayfinding, controls, costmap, capture: CAPTURE, anchors });
  ar.applyDeepLinks(params);
  void mountSpacePicker(wayfinding.bar, CAPTURE, import.meta.env.BASE_URL);
  wayfinding.applyDeepLinks(params);

  document.addEventListener('pointerlockchange', () => {
    const locked = document.pointerLockElement === canvas;
    hint.classList.toggle('hidden', locked);
  });
  window.addEventListener('keydown', (e) => {
    if (e.code === 'KeyP') viewer.setPointsVisible(!viewer.pointsVisible);
    if (e.code === 'KeyM') mapWrap.classList.toggle('hidden');
    if (e.code === 'KeyT' && sandbox.isEnabled) {
      if (routeGoal) setRouteGoal(null);
      else if (routeEnd) setRouteGoal(routeEnd);
    }
  });

  let last = performance.now();
  let fps = 0;
  let statTimer = 0;
  let adaptTimer = -3;                                                      
  let renderScale = INITIAL_SCALE;
  const free = grid.data.reduce((s, v) => s + (v === 0 ? 1 : 0), 0);
  const walkable = meta.walkable_area_m2 ?? (free * nav.cell_m * nav.cell_m);

  function statLine(): string {
    const parts = [`${CAPTURE}`];
    if (splatState === 'streaming') parts.push('streaming splat…');
    if (splat?.loaded) {
      parts.push(meta.splat?.gaussians ? `splat ${(meta.splat.gaussians / 1e6).toFixed(2)}M` : 'splat');
    } else if (nPoints) {
      parts.push(`${nPoints.toLocaleString()} pts${viewer.pointsVisible ? '' : ' (hidden)'}`);
    }
    parts.push(`${walkable} m² walkable`);
    if (sandbox.isEnabled) parts.push(`sandbox ${sandbox.propCount}`);
    if (routeLabel) parts.push(routeLabel);
    if (wayfinding?.statusLabel) parts.push(wayfinding.statusLabel);
    if (!CLEAN) parts.push(`${fps.toFixed(0)} fps`);
    if (meta.qa_overall) parts.push(`QA ${meta.qa_overall}`);
    return parts.join(' · ');
  }

  function loop(now: number): void {
    const rawDt = Math.max((now - last) / 1000, 1e-4);
    const dt = Math.min(rawDt, 0.05);
    last = now;
                                                                            
                                                           
    fps = fps ? fps * 0.92 + Math.min(240, 1 / rawDt) * 0.08 : 60;

    controls.update(dt);
    wayfinding?.update(dt);
    ar.update(dt);
    sandbox.update(dt);
    if (splat?.loaded) {
      splat.update();
      splat.render();
    } else {
      viewer.render();
    }
    minimap.draw(controls.position, controls.heading);

                                                                               
                                                                                
                                                                                
    if (!MANUAL_SCALE && splat?.loaded) {
      adaptTimer += rawDt;
      if (adaptTimer > 1.0) {
        if (fps < 24 && renderScale > MIN_ADAPTIVE_SCALE) {
          renderScale = Math.max(MIN_ADAPTIVE_SCALE, renderScale - 0.08);
          viewer.setRenderScale(renderScale);
        } else if (fps > 50 && renderScale < INITIAL_SCALE) {
          renderScale = Math.min(INITIAL_SCALE, renderScale + 0.05);
          viewer.setRenderScale(renderScale);
        }
        adaptTimer = 0;
      }
    }

    statTimer += dt;
    if (statTimer > 0.5) {
      statTimer = 0;
      subtitle.textContent = statLine();
    }
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);
}

boot().catch((err) => {
  console.error(err);
  subtitle.textContent = `${CAPTURE} · failed to load: ${err.message}`;
});
