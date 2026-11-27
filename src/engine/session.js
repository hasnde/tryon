// Engine (was main.js): : camera -> pose (+ clothes segmentation) -> smoothing -> fit -> cloth sim -> canvas.

import { PoseTracker, POSE_CONNECTIONS } from './pose.js';
import { PersonSegmenter } from './segment.js';
import { LandmarkSmoother } from './oneEuro.js';
import { measureBody, estimateYaw, computeGarmentFit, DEG } from './fit.js';
import { prepareGarment, hasTransparentBackground, removeBackground, smoothAlpha, splitViews, cutNeckOpening, fillArmpits } from './garment.js';
import { buildCollar, detectNeckOpening } from './collar.js';
import { buildClothMesh, computeTargets, shortSleeves, ClothSim } from './cloth.js';
import { Compositor } from './composite.js';
import { Renderer } from './render.js';
import { buildGarment3D, Garment3D, computePose3D, effectiveYaw3D, bleedColors, makeBackTexture } from './garment3d.js';

/**
 * The try-on engine. It owns the camera, pose tracking, segmentation, cloth simulation and canvas drawing.
 * The React UI talks to it only through `store` (settings in, status/stats out) and the returned API.
 */
export function createEngine({ video, canvas, store }) {
// Settings are read straight from the store, so the rest of the engine can keep using `el.x.checked / .value`.
const ctl = (k) => ({
  get checked() { return !!store.get()[k]; },
  set checked(v) { store.set({ [k]: !!v }); },
  get value() { return store.get()[k]; },
  set value(v) { store.set({ [k]: v }); },
});
const out = (k) => ({ set textContent(v) { store.set({ [k]: v }); } });
const el = {
  video,
  canvas,
  camSelect: ctl('camera'),
  modelSelect: ctl('model'),
  use3D: ctl('use3D'), cutNeck: ctl('cutNeck'), swapViews: ctl('swapViews'), neckW: ctl('neckW'), neckD: ctl('neckD'),
  pull: ctl('pull'), showLandmarks: ctl('showLandmarks'), showMesh: ctl('showMesh'), mirror: ctl('mirror'), yawComp: ctl('yawComp'),
  showGarment: ctl('showGarment'), physics: ctl('physics'), hideClothes: ctl('hideClothes'), hideMode: ctl('hideMode'),
  matchLight: ctl('matchLight'), realism: ctl('realism'), scale: ctl('scale'), xOff: ctl('xOff'), yOff: ctl('yOff'), smooth: ctl('smooth'),
  fps: out('fps'), detFps: out('detFps'), camRes: out('camRes'), backend: out('backend'), segState: out('segState'),
  metrics: out('metrics'), garmentInfo: out('garmentInfo'),
};

const SMOOTHING = [
  { name: 'low', minCutoff: 3, beta: 10 },
  { name: 'medium', minCutoff: 1.3, beta: 6 },
  { name: 'high', minCutoff: 0.6, beta: 3 },
];
const HOLD_MS = 400; // keep drawing the last fit this long after tracking is lost
// Quality ladder. The governor walks down when frames take too long and back up when there is headroom, so a weak iGPU
// stays smooth while a strong machine keeps full detail.
const LEVELS = [
  { scale: 1.0, detail: true, segEvery: 2 },
  { scale: 0.8, detail: true, segEvery: 3 },
  { scale: 0.65, detail: false, segEvery: 4 },
  { scale: 0.5, detail: false, segEvery: 6 },
];
const gov = { level: 0, ema: 33, slow: 0, fast: 0, hold: 0 };
let SEG_EVERY = LEVELS[0].segEvery; // run the segmenter on every Nth rendered frame
function govern(dtMs) {
  gov.ema += (Math.min(dtMs, 200) - gov.ema) * 0.08;
  if (gov.hold > 0) { gov.hold--; return; }
  gov.slow = gov.ema > 36 ? gov.slow + 1 : 0;
  gov.fast = gov.ema < 21 ? gov.fast + 1 : 0;
  let next = gov.level;
  if (gov.slow > 30 && gov.level < LEVELS.length - 1) next++;
  else if (gov.fast > 240 && gov.level > 0) next--;
  if (next !== gov.level) {
    gov.level = next;
    gov.slow = gov.fast = 0;
    gov.hold = 90; // let the average settle before judging again
    SEG_EVERY = LEVELS[next].segEvery;
    state.r3?.setQuality(LEVELS[next].scale, LEVELS[next].detail);
  }
}

const renderer = new Renderer(el.canvas);
window.__tryon = { get state() { return state; } }; // debug/test hook
const tracker = new PoseTracker();
const segmenter = new PersonSegmenter();
const compositor = new Compositor();
compositor.loadSkinTexture('/textures/skin.jpg');
const smoother = new LandmarkSmoother(SMOOTHING[1]);

/** three.js is loaded on demand so the 2D fallback still works if it (or WebGL) is unavailable. */
async function ensure3D() {
  if (state.r3 || state.r3Failed) return state.r3;
  try {
    const m = await import('./render3d.js');
    state.r3 = new m.Garment3DRenderer();
    state.r3.setQuality(LEVELS[gov.level].scale, LEVELS[gov.level].detail);
    clearError('three');
  } catch (err) {
    state.r3Failed = true;
    el.use3D.checked = false;
    showError('three', `3D renderer could not start (${err.message || err}). Using the 2D cloth fallback instead.`, 'warn');
  }
  return state.r3;
}

const state = {
  stream: null,
  tracking: false,
  busy: false,
  garment: null, // { canvas, info, mesh, g3d, live3d }
  r3: null, // Garment3DRenderer (three.js), loaded lazily
  r3Failed: false,
  world: null, // smoothed world landmarks
  psi: 0, // signed torso yaw (rad)
  sim: null,
  targets: null,
  simLive: false, // sim has been snapped to the current track
  segOk: false, // segmenter loaded
  lastBody: null,
  lastLandmarks: null,
  lastFit: null,
  lastGoodAt: 0,
  lastNow: 0,
  yaw: 0,
  rafId: 0,
  frameNo: 0,
  frames: [],
  detTimes: [],
  status: 'idle',
};

// ---------- errors ----------
const errorLog = new Map();
function showError(key, text, level = 'error') {
  console[level === 'warn' ? 'warn' : 'error'](`[${key}]`, text);
  errorLog.set(key, { text, level });
  renderErrors();
}
function clearError(key) {
  if (errorLog.delete(key)) renderErrors();
}
function renderErrors() {
  store.set({ errors: [...errorLog.entries()].map(([key, v]) => ({ key, ...v })) });
}
const onWinError = (e) => showError('uncaught', `${e.message} (${e.filename?.split('/').pop()}:${e.lineno})`);
const onRejection = (e) => showError('promise', String(e.reason?.stack || e.reason));
window.addEventListener('error', onWinError);
window.addEventListener('unhandledrejection', onRejection);

function describeMediaError(err) {
  const map = {
    NotAllowedError: 'Camera permission was denied. Allow camera access for this site in the browser address bar, then press Start again.',
    NotFoundError: 'No camera was found.',
    NotReadableError: 'The camera is in use by another application, or could not be started.',
    OverconstrainedError: 'The selected camera does not support the requested settings.',
    SecurityError: 'Camera access requires a secure context. Open http://localhost:5173 (not a LAN IP address).',
  };
  return `${map[err.name] || 'Camera error.'} (${err.name}: ${err.message})`;
}

// ---------- status ----------
function setStatus(kind, text) {
  state.status = kind;
  store.set({ status: text, statusKind: kind });
}

// ---------- camera ----------
async function listCameras() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const cams = devices.filter((d) => d.kind === 'videoinput').map((d, i) => ({ id: d.deviceId, label: d.label || `Camera ${i + 1}` }));
    store.set({ cameras: cams });
    const cur = store.get().camera;
    if (cur && !cams.some((c) => c.id === cur)) setCamera('');
  } catch (err) {
    showError('camera-list', `Could not list cameras: ${err.message}`, 'warn');
  }
}

function stopStream() {
  state.stream?.getTracks().forEach((t) => t.stop());
  state.stream = null;
  el.video.srcObject = null;
}

async function startCamera() {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw Object.assign(new Error('navigator.mediaDevices is unavailable. Use http://localhost:5173 in a current browser.'), { name: 'SecurityError' });
  }
  stopStream();
  const id = el.camSelect.value;
  const video = { width: { ideal: 960 }, height: { ideal: 540 }, frameRate: { ideal: 30 } };
  if (id) video.deviceId = { exact: id };
  else video.facingMode = 'user';
  state.stream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
  el.video.srcObject = state.stream;
  await el.video.play();
  await new Promise((r) => (el.video.videoWidth ? r() : el.video.addEventListener('loadedmetadata', r, { once: true })));
  renderer.resizeToVideo(el.video);
  compositor.resize(el.video.videoWidth, el.video.videoHeight);
  const s = state.stream.getVideoTracks()[0].getSettings();
  el.camRes.textContent = `${el.video.videoWidth}×${el.video.videoHeight}${s.frameRate ? ` @${Math.round(s.frameRate)}` : ''}`;
  state.stream.getVideoTracks()[0].addEventListener('ended', () => {
    showError('camera', 'The camera stream ended (device unplugged or taken by another app).');
    stopTracking();
  });
  await listCameras();
  if (s.deviceId) setCamera(s.deviceId);
  tracker.resetTimeline();
  segmenter.resetTimeline();
  compositor.reset();
}

// ---------- tracking lifecycle ----------
async function startTracking() {
  if (state.busy || state.tracking) return;
  state.busy = true;
  store.set({ busy: true });
  clearError('camera');
  clearError('model');
  clearError('segmenter');
  setStatus('loading', 'Starting…');
  const warm = warmModels(); // model download/compile runs while the camera permission prompt is open
  try {
    await startCamera();
  } catch (err) {
    showError('camera', describeMediaError(err));
    setStatus('error', 'Camera error');
    state.busy = false;
    store.set({ busy: false });
    return;
  }
  try {
    setStatus('loading', 'Loading model…');
    await warm.catch(() => {}); // usually already done: the models load while you pick a garment
    const r = await tracker.init(el.modelSelect.value, 'GPU');
    el.backend.textContent = `${r.delegate} / ${r.variant}`;
    if (r.warning) showError('model', r.warning, 'warn');
  } catch (err) {
    showError('model', err.message || String(err));
    setStatus('error', 'Model error');
    stopStream();
    el.camRes.textContent = '–';
    state.busy = false;
    store.set({ busy: false });
    return;
  }
  if (!state.segOk) await initSegmenter();
  state.tracking = true;
  state.busy = false;
  store.set({ busy: false });
  store.set({ tracking: true });
  resetTrackingState();
  setStatus('lost', 'Searching for body…');
  startLoop();
}

/** The segmenter is optional: without it we still do cloth physics, but cannot hide your own clothes. */
let warmP = null;
/** Download + compile both models once, in the background, before anyone presses Start. */
function warmModels() {
  if (!warmP) {
    warmP = (async () => {
      await tracker.init(el.modelSelect.value, 'GPU');
      await initSegmenter(true);
    })();
    warmP.catch(() => { warmP = null; });
  }
  return warmP;
}

async function initSegmenter(quiet = false) {
  if (state.segOk) return;
  state.segOk = false;
  el.segState.textContent = '–';
  if (!(await PersonSegmenter.isAvailable())) {
    el.segState.textContent = 'model missing';
    showError('segmenter', 'Clothes segmenter model not found (models/selfie_multiclass_256x256.tflite), so your own clothes cannot be hidden. Run "npm run setup" and reload. Everything else still works.', 'warn');
    return;
  }
  try {
    if (!quiet) setStatus('loading', 'Loading clothes segmenter…');
    const r = await segmenter.init(tracker.fileset, 'GPU');
    state.segOk = true;
    el.segState.textContent = `on (${r.delegate})`;
    if (r.warning) showError('segmenter', r.warning, 'warn');
  } catch (err) {
    el.segState.textContent = 'failed';
    showError('segmenter', `Clothes segmenter failed to start: ${err.message || err}. Continuing without hiding your own clothes.`, 'warn');
  }
}

function stopTracking() {
  state.tracking = false;
  cancelAnimationFrame(state.rafId);
  state.rafId = 0;
  stopStream();
  resetTrackingState();
  store.set({ tracking: false });
  store.set({ busy: false });
  el.fps.textContent = '–';
  el.detFps.textContent = '–';
  el.camRes.textContent = '–';
  el.metrics.textContent = 'No tracking data.';
  setStatus('idle', 'Idle');
  renderer.clear('Press “Start tracking”');
}

function resetTrackingState() {
  smoother.reset();
  state.fwRatio = null;
  state.goodBody = null;
  tracker.resetTimeline();
  segmenter.resetTimeline();
  compositor.reset();
  if (state.sim) state.sim.ready = false;
  state.garment?.live3d?.reset();
  Object.assign(state, { lastBody: null, lastLandmarks: null, lastFit: null, lastGoodAt: 0, lastNow: 0, yaw: 0, frames: [], detTimes: [], simLive: false, frameNo: 0 });
}

// ---------- main loop ----------
function startLoop() {
  cancelAnimationFrame(state.rafId);
  const tick = (now) => {
    state.rafId = requestAnimationFrame(tick);
    try {
      frame(now);
    } catch (err) {
      showError('frame', `${err.message}\n${err.stack?.split('\n').slice(0, 3).join('\n')}`);
    }
  };
  state.rafId = requestAnimationFrame(tick);
}

function params() {
  return {
    scaleMul: Number(el.scale.value),
    xOffset: Number(el.xOff.value),
    yOffset: Number(el.yOff.value),
    yawCompensation: el.yawComp.checked,
    fitFactor: null,
  };
}

// MediaPipe world landmarks are metric and hip-centred; their depth (z) is the noisiest signal we have, so smooth it hard.
function smoothWorld(wl, tSec) {
  if (!wl) return null;
  return wl.map((l, i) => {
    if (!l || ![11, 12, 13, 14, 15, 16, 19, 20, 21, 22].includes(i)) return l;
    return { x: smoother.smoothScalar(`wx${i}`, l.x, tSec), y: smoother.smoothScalar(`wy${i}`, l.y, tSec), z: smoother.smoothScalar(`wz${i}`, l.z, tSec), visibility: l.visibility };
  });
}
/** Signed torso yaw: 0 = facing the camera, +-pi = facing away. */
function signedYaw(world) {
  const l = world[11];
  const r = world[12];
  if (!l || !r || (l.visibility ?? 1) < 0.5 || (r.visibility ?? 1) < 0.5) return state.psi;
  return Math.atan2(l.z - r.z, l.x - r.x);
}

/**
 * Finger/wrist points per hand in pixels, plus whether the hand is in front of the torso. The compositor
 * paints your real hand (from the camera) over the garment around these points, so fingers on the chest
 * stay on top of the cloth instead of vanishing under it.
 */
function handPoints(lm, world, frame) {
  const out = {};
  const zMid = world?.[11] && world?.[12] ? (world[11].z + world[12].z) / 2 : null;
  for (const [name, ids] of [['left', [15, 17, 19, 21]], ['right', [16, 18, 20, 22]]]) {
    const pts = [];
    for (const i of ids) {
      const l = lm[i];
      if (l && (l.visibility ?? 1) >= 0.4 && Number.isFinite(l.x)) pts.push({ x: l.x * frame.width, y: l.y * frame.height });
    }
    // world z grows away from the camera: a hand more than ~18 cm behind the shoulder line is behind the body
    const zh = world?.[ids[0]]?.z;
    const front = zMid == null || zh == null || zh - zMid < 0.18;
    out[name] = { pts, front };
  }
  return out;
}

/**
 * Frontal shoulder width that does not collapse when the person turns: measured while facing the camera
 * (shoulder width / cos yaw), and kept proportional to the torso length (which does not change when turning)
 * while turned. This keeps the garment's size steady, and keeps it drawn, through a full 360 degree turn.
 */
function trackFrontalWidth(body) {
  const psi = state.world ? signedYaw(state.world) : state.yaw;
  const cy = Math.abs(Math.cos(psi));
  if (!body.sideOn && cy > 0.85 && body.torsoLength > 1) {
    const fw = body.shoulderWidth / cy;
    const r = Math.min(1.4, Math.max(0.35, fw / body.torsoLength));
    state.fwRatio = state.fwRatio == null ? r : state.fwRatio + (r - state.fwRatio) * 0.1;
    body.frontalWidth = fw;
  } else if (state.fwRatio != null) {
    body.frontalWidth = body.torsoLength * state.fwRatio;
  }
}

function frame(now) {
  if (!renderer.resizeToVideo(el.video)) return;
  const s = store.get();
  compositor.resize(el.video.videoWidth, el.video.videoHeight);
  renderer.mirror = el.mirror.checked;
  renderer.drawVideo(el.video, !!s.compare);
  const tSec = now / 1000;
  const dt = state.lastNow ? (now - state.lastNow) / 1000 : 1 / 30;
  state.lastNow = now;
  state.frameNo++;
  if (dt < 1) govern(dt * 1000);

  // --- pose detection (only when the camera delivered a new frame) ---
  const det = tracker.detect(el.video, now);
  if (det) {
    state.detTimes.push([now, det.ms]);
    if (det.landmarks) {
      const lm = smoother.smooth(det.landmarks, tSec);
      const body = measureBody(lm, { width: el.video.videoWidth, height: el.video.videoHeight }, { prev: state.goodBody && now - state.lastGoodAt < 2500 ? state.goodBody : null });
      state.lastLandmarks = lm;
      state.lastBody = body;
      if (body.ok) {
        const yw = estimateYaw(det.worldLandmarks);
        if (yw.valid) state.yaw = smoother.smoothScalar('yaw', yw.yaw, tSec);
        state.world = smoothWorld(det.worldLandmarks, tSec);
        if (state.world) state.psi = signedYaw(state.world);
        trackFrontalWidth(body);
        state.goodBody = body; // kept separately: one failed frame must not erase what side-on tracking holds on to
        body.handPts = handPoints(lm, state.world, { width: el.video.videoWidth, height: el.video.videoHeight });
        state.lastGoodAt = now;
      }
    } else {
      state.lastBody = { ok: false, status: 'no-body', reason: 'no person detected' };
      state.lastLandmarks = null;
    }
  }

  // --- clothes segmentation (every SEG_EVERY frames; masks are reused in between) ---
  const wantHide = el.hideClothes.checked && state.segOk && !!state.garment && el.showGarment.checked;
  if (wantHide && state.frameNo % SEG_EVERY === 0) {
    const seg = segmenter.segment(el.video, now);
    // "clothes" above the neck line next to the head is a segmenter mistake (bright wall, hair edge): hiding it would
    // paint a grainy blob around the head, so those pixels are left untouched
    const gb = state.goodBody;
    if (seg && seg.cat && gb && gb.shoulderMid) {
      const sx = seg.w / el.video.videoWidth;
      const sy = seg.h / el.video.videoHeight;
      const yCut = Math.floor((gb.shoulderMid.y - 0.3 * gb.shoulderWidth) * sy);
      const xa = Math.max(0, Math.floor((gb.shoulderMid.x - 0.8 * gb.shoulderWidth) * sx));
      const xb = Math.min(seg.w - 1, Math.ceil((gb.shoulderMid.x + 0.8 * gb.shoulderWidth) * sx));
      for (let y = 0; y < Math.min(seg.h, yCut); y++) {
        for (let x = xa; x <= xb; x++) if (seg.cat[y * seg.w + x] === 4) seg.cat[y * seg.w + x] = 5;
      }
    }
    compositor.update(seg, el.video);
  }

  // --- fit + cloth ---
  const body = state.lastBody;
  const fresh = body?.ok && now - state.lastGoodAt < HOLD_MS;
  let fit = null;
  let meshPos = null;
  if (!fresh) state.simLive = false;
  if (fresh && state.garment && state.targets) {
    fit = computeGarmentFit(body, state.garment.info, params(), state.yaw);
    const { mesh } = state.garment;
    const r3 = state.r3;
    const use3 = el.use3D.checked && !!r3 && !!state.garment.g3d && r3.g3d === state.garment.g3d;
    computeTargets(mesh, fit, body, state.targets);
    let vertShade = null;
    if (!use3 && el.physics.checked) {
      if (!state.simLive) {
        state.sim.snap(state.targets);
        state.simLive = true;
      } else {
        state.sim.step(state.targets, fit, body.shoulderWidth, dt);
      }
      meshPos = state.sim.x;
      vertShade = state.sim.vertShade;
    } else {
      meshPos = state.targets;
      if (!el.physics.checked) state.simLive = false;
    }

    if (el.showGarment.checked) {
      const short = shortSleeves(mesh, fit, body);
      const hide = wantHide && compositor.ready;
      compositor.repaint = el.hideMode.value === 'repaint';
      // where the garment sleeve ends along the arm (frame px from the shoulder): beyond it your own sleeve becomes skin
      const k3 = ((state.fitAuto || (state.garment.info.defaultFitFactor ?? 1.2) * 1.08) * Number(el.scale.value) * (body.frontalWidth ?? body.shoulderWidth)) / state.garment.info.bodyWidth;
      const scaleNow = use3 ? k3 : (fit.scaleX + fit.scaleY) / 2;
      const reach = mesh.arms.map((a) => (a ? a.maxT * scaleNow - 0.1 * body.shoulderWidth : NaN));
      if (hide) compositor.replaceOwnClothes(renderer.sctx, body, short, reach);
      const gain = el.matchLight.checked && compositor.ready ? compositor.lightGain() : 1;
      if (use3) {
        draw3D(r3, body, hide, gain, dt, short);
      } else {
        // inside-back of the collar -> your neck in front of it -> front garment (needs the person mask,
        // otherwise the back panel would cover the neck)
        if (hide && state.garment.backCanvas) {
          renderer.snapshotScene();
          const bb = renderer.drawGarmentBack(meshPos, { vertShade, gain });
          compositor.drawNeck(renderer.sctx, renderer.snap, renderer.backLayer, bb);
        }
        renderer.drawGarment(meshPos, {
          vertShade,
          gain,
          shadowPx: body.shoulderWidth * 0.012, // tight contact shadow, no soft glow
        });
      }
      if (hide) compositor.restoreFront(renderer.sctx, el.video, body, short);
    }
  }
  state.lastFit = fit;

  renderer.present({ compare: !!s.compare, splitPos: s.splitPos ?? 0.5 });
  const dbgLm = el.showLandmarks.checked;
  if (dbgLm || el.showMesh.checked) {
    renderer.drawDebug(dbgLm && fresh ? state.lastLandmarks : null, dbgLm && fresh ? body : null, dbgLm ? fit : null, POSE_CONNECTIONS, el.showMesh.checked ? meshPos : null);
  }

  // --- status ---
  if (!fresh) {
    setStatus('lost', body?.reason ? `Lost: ${body.reason}` : 'Searching for body…');
  } else if (body.facingAway) {
    setStatus('partial', 'Facing away?');
  } else if (body.hipsEstimated) {
    setStatus('partial', 'Tracking (hips estimated)');
  } else {
    setStatus('tracking', 'Tracking');
  }
  if (fresh && !state.garment) renderer.drawBanner('Load a clothing image to see the overlay');

  updateStats(now, body, fit, fresh);
}

/** Render the true 3D garment (three.js) and composite it onto the scene. */
function draw3D(r3, body, hide, gain, dt, short) {
  const W = el.video.videoWidth;
  const H = el.video.videoHeight;
  r3.resize(W, H);
  const lm = state.lastLandmarks;
  const eff = effectiveYaw3D(state.psi);
  const pose = computePose3D(body, lm, state.world, eff.yaw, { width: W, height: H }, { xOffset: Number(el.xOff.value), yOffset: Number(el.yOff.value) });
  const { live3d, info } = state.garment;
  // size: never narrower than the person's own clothes (the segmenter measures them), otherwise the garment looks
  // too small and the old shirt peeks out around it
  const baseFit = (info.defaultFitFactor ?? 1.2) * 1.08;
  let wantFit = baseFit;
  if (hide && compositor.ready && Math.abs(eff.yaw) < 0.3 && body.shoulderMid) {
    const own = compositor.ownClothesWidth(body.shoulderMid.x, body.shoulderMid.y, pose.Wpx);
    if (own > 0) wantFit = Math.min(baseFit * 1.35, Math.max(baseFit, (1.04 * own) / pose.Wpx));
  }
  state.fitAuto = state.fitAuto ? state.fitAuto + (wantFit - state.fitAuto) * 0.06 : wantFit;
  const fitQ = Math.round(state.fitAuto / 0.03) * 0.03;
  const pos = live3d.update(pose, { fitFactor: fitQ, scaleMul: Number(el.scale.value), physics: el.physics.checked, pull: el.pull.checked, dt });
  r3.setPositions(pos, live3d.crease);
  state.pose3 = pose;
  const inner = hide; // the inside of the garment is only shown when the person mask can put your neck in front of it
  if (hide) renderer.snapshotScene();
  const s = store.get();
  const worn = el.realism.checked && compositor.ready;
  const shStr = worn ? Number(s.shadowStrength ?? 1) : 0;
  r3.renderColor(gain, inner, el.mirror.checked, worn ? compositor.lightInfo() : null, { fabric: s.fabric || 'cotton' });
  renderer.sctx.setTransform(1, 0, 0, 1, 0, 0);
  if (worn) compositor.drawContactShadow(renderer.sctx, r3.canvas, W, H, pose.Wpx, shStr); // under the cloth, on skin only
  renderer.sctx.drawImage(r3.canvas, 0, 0, W, H);
  if (hide && worn) compositor.drawHeadShadow(renderer.sctx, r3.canvas, W, H, pose.Wpx, shStr); // head/hair shade the collar and shoulders
  if (hide && worn) compositor.drawHandShadow(renderer.sctx, r3.canvas, W, H, pose.Wpx, body, short, shStr); // your hand rests ON the cloth
  if (hide) {
    // where we look at the INSIDE of the garment (through the neckline) your own neck must stay in front of it
    r3.renderInnerMask();
    const b = renderer.bctx;
    b.setTransform(1, 0, 0, 1, 0, 0);
    b.clearRect(0, 0, W, H);
    b.drawImage(r3.canvas, 0, 0, W, H);
    const sw = pose.Wpx;
    // only a window around the neck: elsewhere (side views, interpenetrating sleeve/torso) inner faces
    // must stay real darker fabric, not be repainted as skin
    const sm = body.shoulderMid; const cn = sm ? [sm.x ?? sm[0], sm.y ?? sm[1]] : pose.anchor;
    const x0 = Math.max(0, Math.floor(cn[0] - 0.32 * sw));
    const y0 = Math.max(0, Math.floor(cn[1] - 0.45 * sw));
    const x1 = Math.min(W, Math.ceil(cn[0] + 0.32 * sw));
    const y1 = Math.min(H, Math.ceil(cn[1] + 0.5 * sw));
    if (x1 > x0 && y1 > y0) compositor.drawNeck(renderer.sctx, renderer.snap, renderer.backLayer, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
  }
}

let lastMetricsAt = 0;
function updateStats(now, body, fit, fresh) {
  state.frames.push(now);
  while (state.frames.length && now - state.frames[0] > 1000) state.frames.shift();
  while (state.detTimes.length && now - state.detTimes[0][0] > 1000) state.detTimes.shift();
  if (now - lastMetricsAt < 200) return;
  lastMetricsAt = now;

  el.fps.textContent = String(state.frames.length);
  const n = state.detTimes.length;
  const avg = n ? state.detTimes.reduce((s, d) => s + d[1], 0) / n : 0;
  el.detFps.textContent = n ? `${n} / ${avg.toFixed(1)} ms` : '–';

  if (!fresh || !body?.ok) {
    el.metrics.textContent = body?.reason ? `No usable body: ${body.reason}` : 'No usable body.';
    return;
  }
  const f = (v, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : '–');
  const lines = [
    `shoulder width   ${f(body.shoulderWidth)} px`,
    `torso width      ${body.torsoWidth == null ? 'n/a (hips not visible)' : f(body.torsoWidth) + ' px'}`,
    `torso length     ${f(body.torsoLength)} px${body.hipsEstimated ? ' (estimated)' : ''}`,
    `rotation (roll)  ${f(body.rotation / DEG)}°`,
    `turn (yaw)       ${f(state.yaw / DEG)}°`,
    `confidence       ${f(body.confidence, 2)}`,
    `arms raised      ${body.armsRaised ? 'yes' : 'no'}`,
  ];
  if (state.garment?.g3d && el.use3D.checked && state.r3) {
    const e = effectiveYaw3D(state.psi);
    lines.push(`3D turn (yaw)    ${f((e.away ? (e.yaw > 0 ? e.yaw - Math.PI : e.yaw + Math.PI) : e.yaw) / DEG)}°${e.away ? ' (facing away)' : ''}`, `3D mesh          ${state.garment.g3d.n * 2} vertices, three.js`);
  }
  if (fit) lines.push(`garment scale    ${f(fit.scale, 3)}  (x ${f(fit.scaleX, 3)})`, `cloth renderer   ${renderer.backend}`);
  if (state.segOk && compositor.ready) {
    lines.push(`own clothes      ${f(compositor.stats.clothesPct, 0)}% of frame`, `background known ${f(compositor.stats.plateKnownPct, 0)}%`, `segmenter        ${f(segmenter.lastMs, 1)} ms`, `quality level    ${gov.level} (${Math.round(LEVELS[gov.level].scale * 100)}% 3D, frame ${f(gov.ema, 0)} ms)`);
  }
  el.metrics.textContent = lines.join('\n');
}

// ---------- garment loading ----------
const MAX_GARMENT_DIM = 1024;

/** Draw an RGBA image onto a canvas, scaled so its longest side is at most `max`. */
function rgbaToScaledCanvas(rgba, w, h, max) {
  const src = document.createElement('canvas');
  src.width = w;
  src.height = h;
  src.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(rgba), w, h), 0, 0);
  const k = Math.min(1, max / Math.max(w, h));
  if (k === 1) return src;
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * k));
  c.height = Math.max(1, Math.round(h * k));
  const x = c.getContext('2d');
  x.imageSmoothingQuality = 'high';
  x.drawImage(src, 0, 0, c.width, c.height);
  return c;
}

const readPixels = (cv) => cv.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, cv.width, cv.height);

/**
 * Register the BACK photo onto the front's mesh coordinates. The back photo is seen from behind, so it is
 * mirrored (the garment's left sleeve is on the viewer's left in the back photo, on the right in front
 * coordinates), scaled so the body widths match and aligned on the shoulder line and centre line.
 */
function registerBack(backPrep, info, tw, th) {
  const bi = backPrep.info;
  const s = info.bodyWidth / bi.bodyWidth;
  const src = document.createElement('canvas');
  src.width = backPrep.width;
  src.height = backPrep.height;
  src.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(backPrep.rgba), backPrep.width, backPrep.height), 0, 0);
  const dst = document.createElement('canvas');
  dst.width = tw;
  dst.height = th;
  const x = dst.getContext('2d', { willReadFrequently: true });
  x.imageSmoothingQuality = 'high';
  x.setTransform(-s, 0, 0, s, info.bodyMidX + bi.bodyMidX * s, info.shoulderY - bi.shoulderY * s);
  x.drawImage(src, 0, 0);
  return x.getImageData(0, 0, tw, th).data;
}

const wardrobeBlobs = new Map();

function makeThumbUrl(srcCanvas, maxDim = 140) {
  const k = Math.min(1, maxDim / Math.max(srcCanvas.width, srcCanvas.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(srcCanvas.width * k));
  c.height = Math.max(1, Math.round(srcCanvas.height * k));
  const x = c.getContext('2d');
  x.imageSmoothingQuality = 'high';
  x.drawImage(srcCanvas, 0, 0, c.width, c.height);
  return c.toDataURL('image/png');
}

async function loadGarmentFromBlob(blob, label, itemId = null) {
  clearError('garment');
  state.lastGarment = { blob, label, itemId };
  try {
    const bmp = await createImageBitmap(blob);
    // work on the ORIGINAL pixels (capped): a two-view photo is split before it is shrunk, so each view keeps its detail
    const cap = 2400;
    const k0 = Math.min(1, cap / Math.max(bmp.width, bmp.height));
    const w0 = Math.max(1, Math.round(bmp.width * k0));
    const h0 = Math.max(1, Math.round(bmp.height * k0));
    const c0 = document.createElement('canvas');
    c0.width = w0;
    c0.height = h0;
    const ctx0 = c0.getContext('2d', { willReadFrequently: true });
    ctx0.drawImage(bmp, 0, 0, w0, h0);
    bmp.close?.();
    const raw = ctx0.getImageData(0, 0, w0, h0);

    // 1. cut-out, then look for a front + back pair in the one picture
    const cut = new Uint8ClampedArray(raw.data);
    if (!hasTransparentBackground(cut, w0, h0)) {
      removeBackground(cut, w0, h0);
      { const r = Math.max(2, Math.round(Math.max(w0, h0) / 450)); smoothAlpha(cut, w0, h0, r); smoothAlpha(cut, w0, h0, r); } // clean, non-ragged outline (two passes: a shallow shoulder line is a staircase of long steps)
    }
    const pair = splitViews(cut, w0, h0);
    let frontIn = { rgba: raw.data, w: w0, h: h0 };
    let backIn = null;
    if (pair) {
      let [a, b] = pair.views;
      if (el.swapViews.checked) [a, b] = [b, a];
      const fa = rgbaToScaledCanvas(a.rgba, a.width, a.height, MAX_GARMENT_DIM);
      const fb = rgbaToScaledCanvas(b.rgba, b.width, b.height, MAX_GARMENT_DIM);
      frontIn = { rgba: readPixels(fa).data, w: fa.width, h: fa.height };
      backIn = { rgba: readPixels(fb).data, w: fb.width, h: fb.height };
    } else {
      const sc = rgbaToScaledCanvas(raw.data, w0, h0, MAX_GARMENT_DIM);
      frontIn = { rgba: readPixels(sc).data, w: sc.width, h: sc.height };
    }
    const prep = prepareGarment(frontIn.rgba, frontIn.w, frontIn.h);

    // 2. a closed (crew-neck photo) neckline becomes a real opening, so the neck comes OUT of the shirt
    let neckCut = false;
    if (el.cutNeck.checked && prep.info.category !== 'hoodie' && !detectNeckOpening(prep.rgba, prep.width, prep.height, prep.info)) {
      neckCut = cutNeckOpening(prep.rgba, prep.width, prep.height, prep.info, { width: Number(el.neckW.value), depth: Number(el.neckD.value) });
    }

    // 2b. close the armpit notch so a raised arm stretches cloth there instead of opening a wedge of background
    if (prep.info.category !== 'hoodie' || prep.info.sleeveRatio > 1.15) fillArmpits(prep.rgba, prep.width, prep.height, prep.info);

    // 3. collar depth: inside-back panel + shaded rim (needs an open neckline)
    const collar = buildCollar(prep.rgba, prep.width, prep.height, prep.info);
    const toCanvas = (rgba, w, h) => {
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      c.getContext('2d').putImageData(new ImageData(rgba, w, h), 0, 0);
      return c;
    };
    const info = collar ? collar.info : prep.info; // collar textures have extra rows on top; info is shifted to match
    const tw = collar ? collar.width : prep.width;
    const th = collar ? collar.height : prep.height;
    const out = toCanvas(collar ? collar.front : prep.rgba, tw, th);
    const backCanvas = collar ? toCanvas(collar.back, tw, th) : null;
    const mesh = buildClothMesh(collar ? collar.union : prep.rgba, tw, th, info);
    const frontRGBA = collar ? collar.front : prep.rgba;
    const unionRGBA = collar ? collar.union : prep.rgba;
    const frontBleed = bleedColors(frontRGBA, tw, th);

    // 4. the BACK sheet: the real back photo when there is one, otherwise a plain copy of the front colour
    let backRGBA;
    let backNote = 'plain back (no back photo)';
    if (backIn) {
      const bp = prepareGarment(backIn.rgba, backIn.w, backIn.h);
      const reg = registerBack(bp, info, tw, th);
      const merged = new Uint8ClampedArray(tw * th * 4);
      for (let p = 0; p < tw * th; p++) {
        const fromPanel = collar && collar.back[p * 4 + 3] > 0; // the inside-back panel behind the neck
        const src = fromPanel ? collar.back : reg;
        const covered = fromPanel || reg[p * 4 + 3] >= 128;
        merged[p * 4] = src[p * 4];
        merged[p * 4 + 1] = src[p * 4 + 1];
        merged[p * 4 + 2] = src[p * 4 + 2];
        merged[p * 4 + 3] = covered && unionRGBA[p * 4 + 3] >= 128 ? 255 : 0;
      }
      // mesh area the back photo does not reach (sleeve tips, hem) borrows the plain back colour
      const plain = makeBackTexture(frontRGBA, unionRGBA, tw, th);
      for (let p = 0; p < tw * th; p++) {
        if (unionRGBA[p * 4 + 3] >= 128 && merged[p * 4 + 3] === 0) {
          merged[p * 4] = plain[p * 4];
          merged[p * 4 + 1] = plain[p * 4 + 1];
          merged[p * 4 + 2] = plain[p * 4 + 2];
          merged[p * 4 + 3] = 255;
        }
      }
      backRGBA = bleedColors(merged, tw, th);
      backNote = 'front + back photos found and applied';
    } else {
      backRGBA = bleedColors(makeBackTexture(frontRGBA, unionRGBA, tw, th), tw, th);
    }

    const g3d = buildGarment3D(frontBleed, unionRGBA, tw, th, info);
    const garment = { canvas: out, backCanvas, info, mesh, g3d, live3d: new Garment3D(g3d) };
    state.garment = null; // not drawn until sim, targets and the GPU geometry all belong to the NEW garment
    state.sim = new ClothSim(mesh);
    state.targets = new Float32Array(mesh.n * 2);
    state.simLive = false;
    if (await ensure3D()) {
      state.r3.setGarment(g3d, toCanvas(frontBleed, tw, th), toCanvas(backRGBA, tw, th));
    }
    renderer.setGarment(garment);
    state.garment = garment;

    const id = itemId || `custom:${label}:${blob.size}`;
    wardrobeBlobs.set(id, { blob, label });
    const prevWardrobe = store.get().wardrobe || [];
    if (!prevWardrobe.some((w) => w.id === id)) {
      const thumbUrl = makeThumbUrl(out);
      const short = label.replace(/\.[^.]+$/, '').slice(0, 18) || 'Garment';
      store.set({ wardrobe: [{ id, label: short, fullLabel: label, thumbUrl, isSample: false }, ...prevWardrobe] });
    }
    store.set({ activeGarment: id });

    const i = prep.info;
    const sleeves = mesh.arms.filter(Boolean).length;
    el.garmentInfo.textContent =
      `${label}: ${prep.width}×${prep.height}px, ${prep.report.source === 'alpha' ? 'transparent background' : 'background removed'}. ` +
      `Looks like a ${i.category} (guess), ${sleeves ? 'sleeves' : 'sleeveless'}; ` +
      `${collar ? (neckCut ? 'neck opening cut; ' : 'open neckline; ') : 'closed neckline; '}${backNote}; 3D mesh ${g3d.n * 2} points.`;
    if (prep.report.warnings.length) showError('garment', prep.report.warnings.join('\n'), 'warn');
  } catch (err) {
    state.garment = null;
    state.sim = null;
    state.r3?.dispose();
    renderer.setGarment(null);
    el.garmentInfo.textContent = 'No garment loaded.';
    showError('garment', `Could not use this image: ${err.message}`);
  }
}

// ---------- public API (called by the React UI) ----------
async function loadFile(f) {
  if (!f) return;
  if (!/^image\/(png|jpeg|webp)$/.test(f.type)) {
    showError('garment', `Unsupported file type "${f.type || 'unknown'}". Use PNG, JPG, or WebP.`);
    return;
  }
  await loadGarmentFromBlob(f, f.name);
}

async function loadSample(url) {
  if (!url) return;
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
    await loadGarmentFromBlob(await r.blob(), url.split('/').pop(), url);
  } catch (err) {
    showError('garment', `Could not load sample: ${err.message}`);
  }
}

async function loadUrl(rawUrl) {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    showError('garment', 'Please enter a valid image URL (https://…).');
    return false;
  }
  if (!/^https?:$|^data:$/.test(parsed.protocol)) {
    showError('garment', 'Only http://, https://, or data: image URLs are supported.');
    return false;
  }
  try {
    const r = await fetch(trimmed, { mode: 'cors' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const blob = await r.blob();
    if (!blob.type.startsWith('image/')) throw new Error(`URL returned "${blob.type || 'non-image'}" instead of an image`);
    const name = parsed.pathname.split('/').pop() || 'imported-garment.png';
    await loadGarmentFromBlob(blob, decodeURIComponent(name));
    return true;
  } catch (err) {
    showError('garment', `Could not import URL (${err.message}). If the store blocks cross-origin access, save the image and drop it onto the mirror.`);
    return false;
  }
}

async function loadWardrobeItem(id) {
  if (!id) return;
  const cached = wardrobeBlobs.get(id);
  if (cached) {
    await loadGarmentFromBlob(cached.blob, cached.label, id);
    return;
  }
  if (id.startsWith('/')) await loadSample(id);
}

function toggle() {
  return state.tracking ? stopTracking() : startTracking();
}

function resetAll() {
  store.set({ scale: 1, xOff: 0, yOff: 0, smooth: 1, yawComp: true, showGarment: true, physics: true, hideClothes: true, matchLight: true, realism: true, fabric: 'cotton', shadowStrength: 1, compare: false, splitPos: 0.5, showGuide: true, pull: true, use3D: !state.r3Failed, showLandmarks: false, showMesh: false });
  applySmoothing();
  resetTrackingState(); // also forgets the learned background
  errorLog.clear();
  renderErrors();
  if (state.tracking) setStatus('lost', 'Searching for body…');
}

// camera / model selects, garment rebuild options and smoothing react to store changes made by the UI
let selfCamera = store.get().camera;
function setCamera(id) {
  selfCamera = id;
  store.set({ camera: id });
}
async function onCameraChange() {
  if (!state.tracking) return;
  try {
    await startCamera();
    resetTrackingState();
  } catch (err) {
    showError('camera', describeMediaError(err));
    stopTracking();
  }
}
async function onModelChange() {
  if (!state.tracking) return;
  try {
    setStatus('loading', 'Loading model…');
    const r = await tracker.init(store.get().model, 'GPU');
    store.set({ backend: `${r.delegate} / ${r.variant}` });
    clearError('model');
    resetTrackingState();
  } catch (err) {
    showError('model', err.message || String(err));
    stopTracking();
  }
}
let reloadTimer = 0;
let prevSettings = store.get();
const unsubscribe = store.subscribe(() => {
  const s = store.get();
  const p = prevSettings;
  prevSettings = s;
  if (s.camera !== p.camera && s.camera !== selfCamera) {
    selfCamera = s.camera;
    onCameraChange();
  }
  if (s.model !== p.model) onModelChange();
  if (s.smooth !== p.smooth) applySmoothing();
  if (s.cutNeck !== p.cutNeck || s.swapViews !== p.swapViews || s.neckW !== p.neckW || s.neckD !== p.neckD) {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => state.lastGarment && loadGarmentFromBlob(state.lastGarment.blob, state.lastGarment.label, state.lastGarment.itemId), 250);
  }
});

function applySmoothing() {
  smoother.setParams(SMOOTHING[Number(store.get().smooth)]);
}
const onDeviceChange = () => listCameras();
navigator.mediaDevices?.addEventListener?.('devicechange', onDeviceChange);

applySmoothing();
renderer.clear('Press “Start tracking”');
if (!window.isSecureContext) showError('context', 'This page is not a secure context, so the browser will block the camera. Open it via https:// or http://localhost.');

function destroy() {
  stopTracking();
  unsubscribe();
  clearTimeout(reloadTimer);
  window.removeEventListener('error', onWinError);
  window.removeEventListener('unhandledrejection', onRejection);
  navigator.mediaDevices?.removeEventListener?.('devicechange', onDeviceChange);
}

/** The current picture (garment included) as a PNG blob, or null when nothing is drawn yet. */
function snapshot() {
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b), 'image/png'));
}

// start fetching/compiling the models as soon as the page is idle (errors resurface when Start is pressed)
const idle = window.requestIdleCallback || ((f) => setTimeout(f, 300));
idle(() => { ensure3D().catch(() => {}); warmModels().catch(() => {}); });

return { toggle, resetAll, loadFile, loadSample, loadUrl, loadWardrobeItem, snapshot, destroy };
}
