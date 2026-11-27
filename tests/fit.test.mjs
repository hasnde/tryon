import test from 'node:test';
import assert from 'node:assert/strict';
import { LM, DEG, measureBody, estimateYaw, effectiveYaw, computeGarmentFit, garmentToFrame } from '../src/engine/fit.js';
import { OneEuroFilter, LandmarkSmoother } from '../src/engine/oneEuro.js';

const FRAME = { width: 1280, height: 720 };
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg ?? ''} expected ${b} ±${eps}, got ${a}`);

/** Build 33 landmarks for a person squarely facing the camera. Pixel inputs, converted to normalized. */
function pose({ cx = 640, cy = 250, sw = 260, hipDrop = 330, rollDeg = 0, hipsVisible = true, frame = FRAME, armsUp = false } = {}) {
  const lm = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, z: 0, visibility: 0 }));
  const set = (i, px, py, v = 0.99) => (lm[i] = { x: px / frame.width, y: py / frame.height, z: 0, visibility: v });
  const r = rollDeg * DEG;
  const ux = Math.cos(r); // right -> left shoulder direction (person's left is larger x on screen)
  const uy = Math.sin(r);
  const dx = -uy; // down direction
  const dy = ux;
  set(LM.LEFT_SHOULDER, cx + (ux * sw) / 2, cy + (uy * sw) / 2);
  set(LM.RIGHT_SHOULDER, cx - (ux * sw) / 2, cy - (uy * sw) / 2);
  const hw = sw * 0.8;
  const hx = cx + dx * hipDrop;
  const hy = cy + dy * hipDrop;
  set(LM.LEFT_HIP, hx + (ux * hw) / 2, hy + (uy * hw) / 2, hipsVisible ? 0.99 : 0.1);
  set(LM.RIGHT_HIP, hx - (ux * hw) / 2, hy - (uy * hw) / 2, hipsVisible ? 0.99 : 0.1);
  const ay = armsUp ? cy - 150 : cy + 160;
  set(LM.LEFT_ELBOW, cx + sw, armsUp ? cy - 60 : cy + 80);
  set(LM.RIGHT_ELBOW, cx - sw, armsUp ? cy - 60 : cy + 80);
  set(LM.LEFT_WRIST, cx + sw * 1.1, ay);
  set(LM.RIGHT_WRIST, cx - sw * 1.1, ay);
  return lm;
}

const GARMENT = { bodyWidth: 330, bodyMidX: 300, shoulderY: 60, defaultFitFactor: 1.2 };

test('frontal pose: measurements, zero rotation, anchor at shoulder midpoint', () => {
  const b = measureBody(pose(), FRAME);
  assert.equal(b.ok, true);
  assert.equal(b.status, 'tracking');
  near(b.shoulderWidth, 260, 0.01);
  near(b.rotation, 0, 1e-9);
  near(b.shoulderMid.x, 640, 0.01);
  near(b.shoulderMid.y, 250, 0.01);
  near(b.hipWidth, 208, 0.01);
  near(b.torsoWidth, (260 + 208) / 2, 0.01);
  near(b.torsoLength, 330, 0.01);
  assert.equal(b.hipsEstimated, false);
});

test('distances are computed in pixels, not normalized units (non-square frame)', () => {
  const lm = pose();
  // 0.1 normalized apart in x = 128 px; the same 0.1 apart in y would be 72 px.
  lm[LM.LEFT_SHOULDER] = { x: 0.55, y: 0.3, z: 0, visibility: 1 };
  lm[LM.RIGHT_SHOULDER] = { x: 0.45, y: 0.3, z: 0, visibility: 1 };
  near(measureBody(lm, FRAME).shoulderWidth, 128, 0.01);
  // Tilted: dx = 0.1*1280 = 128, dy = 0.1*720 = 72 -> true angle atan2(72,128) = 29.4°, not 45°.
  lm[LM.LEFT_SHOULDER] = { x: 0.55, y: 0.35, z: 0, visibility: 1 };
  lm[LM.RIGHT_SHOULDER] = { x: 0.45, y: 0.25, z: 0, visibility: 1 };
  const b = measureBody(lm, FRAME);
  near(b.shoulderAngle / DEG, Math.atan2(72, 128) / DEG, 0.01);
});

test('rotation follows shoulder roll (clockwise positive, matches canvas rotate)', () => {
  for (const deg of [-30, -10, 10, 25]) {
    const b = measureBody(pose({ rollDeg: deg }), FRAME);
    near(b.rotation / DEG, deg, 0.05, `roll ${deg}`);
  }
});

test('scale tracks distance to the camera and keeps aspect ratio', () => {
  const near_ = computeGarmentFit(measureBody(pose({ sw: 400 }), FRAME), GARMENT);
  const far = computeGarmentFit(measureBody(pose({ sw: 200 }), FRAME), GARMENT);
  near(near_.scale / far.scale, 2, 1e-9, 'scale ratio');
  assert.equal(near_.scaleX, near_.scale); // no yaw: uniform scale
  assert.equal(near_.scaleY, near_.scale);
  // garment body width maps to fitFactor * shoulder width
  near(near_.scale * GARMENT.bodyWidth, 1.2 * 400, 1e-6);
});

test('garment follows the torso when the person translates', () => {
  const a = computeGarmentFit(measureBody(pose({ cx: 500, cy: 200 }), FRAME), GARMENT);
  const b = computeGarmentFit(measureBody(pose({ cx: 800, cy: 300 }), FRAME), GARMENT);
  near(b.x - a.x, 300, 1e-6);
  near(b.y - a.y, 100, 1e-6);
  near(b.scale, a.scale, 1e-9);
});

test('garment shoulder line lands exactly on the shoulders (rotated pose too)', () => {
  for (const deg of [0, 15, -20]) {
    const body = measureBody(pose({ rollDeg: deg, sw: 300 }), FRAME);
    const fit = computeGarmentFit(body, GARMENT, { fitFactor: 1.0 });
    // With fitFactor 1.0 the garment body edges at the shoulder line coincide with the shoulder landmarks.
    const L = garmentToFrame(fit, GARMENT.bodyMidX + GARMENT.bodyWidth / 2, GARMENT.shoulderY);
    const R = garmentToFrame(fit, GARMENT.bodyMidX - GARMENT.bodyWidth / 2, GARMENT.shoulderY);
    near(L.x, body.leftShoulder.x, 1e-6, `L.x @${deg}`);
    near(L.y, body.leftShoulder.y, 1e-6, `L.y @${deg}`);
    near(R.x, body.rightShoulder.x, 1e-6, `R.x @${deg}`);
    near(R.y, body.rightShoulder.y, 1e-6, `R.y @${deg}`);
  }
});

test('arm movement does not move the garment (placement ignores elbows/wrists)', () => {
  const down = computeGarmentFit(measureBody(pose({ armsUp: false }), FRAME), GARMENT);
  const bodyUp = measureBody(pose({ armsUp: true }), FRAME);
  const up = computeGarmentFit(bodyUp, GARMENT);
  assert.deepEqual(up, down);
  assert.equal(bodyUp.armsRaised, true);
});

test('hips not visible (seated at a webcam): falls back to estimated torso, still tracks', () => {
  const b = measureBody(pose({ hipsVisible: false }), FRAME);
  assert.equal(b.ok, true);
  assert.equal(b.status, 'partial');
  assert.equal(b.hipsEstimated, true);
  assert.equal(b.torsoWidth, null);
  near(b.torsoLength, 1.4 * 260, 1e-6);
  near(b.rotation, 0, 1e-9);
});

test('hips that are off-frame are ignored', () => {
  const lm = pose();
  lm[LM.LEFT_HIP] = { x: 0.6, y: 1.4, z: 0, visibility: 0.9 }; // model "hallucinates" hips below the frame
  lm[LM.RIGHT_HIP] = { x: 0.4, y: 1.4, z: 0, visibility: 0.9 };
  assert.equal(measureBody(lm, FRAME).hipsEstimated, true);
});

test('rejects missing / low-visibility / tiny bodies', () => {
  assert.equal(measureBody(null, FRAME).ok, false);
  assert.equal(measureBody([], FRAME).ok, false);
  const lm = pose();
  lm[LM.LEFT_SHOULDER].visibility = 0.2;
  assert.equal(measureBody(lm, FRAME).reason, 'shoulders not visible');
  assert.equal(measureBody(pose({ sw: 5 }), FRAME).ok, false);
});

test('facing away (left/right swapped) never yields a ~180° rotation', () => {
  const lm = pose();
  [lm[LM.LEFT_SHOULDER], lm[LM.RIGHT_SHOULDER]] = [lm[LM.RIGHT_SHOULDER], lm[LM.LEFT_SHOULDER]];
  const b = measureBody(lm, FRAME);
  assert.equal(b.ok, true);
  assert.equal(b.facingAway, true);
  assert.ok(Math.abs(b.rotation) < 5 * DEG);
});

test('rotation is clamped', () => {
  const b = measureBody(pose({ rollDeg: 85 }), FRAME);
  near(b.rotation / DEG, 75, 1e-6);
});

test('yaw from world landmarks and turn compensation', () => {
  const w = (dx, dz) => {
    const a = Array.from({ length: 33 }, () => ({ x: 0, y: 0, z: 0, visibility: 1 }));
    a[LM.LEFT_SHOULDER] = { x: dx / 2, y: 0, z: dz / 2, visibility: 1 };
    a[LM.RIGHT_SHOULDER] = { x: -dx / 2, y: 0, z: -dz / 2, visibility: 1 };
    return a;
  };
  near(estimateYaw(w(0.4, 0)).yaw, 0, 1e-9);
  near(estimateYaw(w(0.4, 0.4)).yaw / DEG, 45, 1e-9);
  near(estimateYaw(w(0.4, -0.4)).yaw / DEG, 45, 1e-9); // sign-agnostic
  assert.equal(estimateYaw(null).valid, false);
  // dead zone: small yaw is ignored, large is reduced by the dead zone and capped
  assert.equal(effectiveYaw(5 * DEG), 0);
  near(effectiveYaw(40 * DEG) / DEG, 30, 1e-9);
  near(effectiveYaw(89 * DEG) / DEG, 50, 1e-9);
});

test('turn compensation keeps overall size stable while squeezing width', () => {
  // A person who turns 40°: on screen the shoulders are narrower by cos(40°).
  const frontal = 300;
  const turned = frontal * Math.cos(40 * DEG);
  const body = measureBody(pose({ sw: turned }), FRAME);
  const comp = computeGarmentFit(body, GARMENT, { yawCompensation: true }, 40 * DEG);
  const off = computeGarmentFit(body, GARMENT, { yawCompensation: false }, 40 * DEG);
  assert.ok(comp.scaleY > off.scaleY, 'height scale restored');
  assert.ok(comp.scaleX < comp.scaleY, 'width squeezed');
  near(off.scaleX, off.scaleY, 1e-12);
});

test('user offsets move along the body axes', () => {
  const body = measureBody(pose({ rollDeg: 20 }), FRAME);
  const base = computeGarmentFit(body, GARMENT);
  const moved = computeGarmentFit(body, GARMENT, { yOffset: 0.1 });
  near(Math.hypot(moved.x - base.x, moved.y - base.y), 0.1 * body.torsoLength, 1e-6);
  const d = { x: moved.x - base.x, y: moved.y - base.y };
  near((d.x * body.downDir.x + d.y * body.downDir.y) / Math.hypot(d.x, d.y), 1, 1e-9);
});

test('One Euro filter: kills still jitter, follows a real step', () => {
  const f = new OneEuroFilter({ minCutoff: 1.3, beta: 6, dCutoff: 1 });
  let t = 0;
  const raw = [];
  const out = [];
  for (let i = 0; i < 120; i++) {
    t += 1 / 30;
    const x = 0.5 + (i % 2 ? 0.004 : -0.004); // ±0.4% jitter
    raw.push(x);
    out.push(f.filter(x, t));
  }
  const range = (a) => Math.max(...a.slice(30)) - Math.min(...a.slice(30));
  assert.ok(range(out) < range(raw) * 0.4, `jitter reduced (${range(out)} vs ${range(raw)})`);
  // step: should reach ~target within 0.4 s
  let y = 0;
  for (let i = 0; i < 12; i++) {
    t += 1 / 30;
    y = f.filter(0.8, t);
  }
  assert.ok(Math.abs(y - 0.8) < 0.05, `step followed (${y})`);
});

test('LandmarkSmoother snaps on teleport instead of gliding', () => {
  const s = new LandmarkSmoother();
  const lm = (x) => [{ x, y: 0.5, z: 0, visibility: 1 }];
  let t = 0;
  for (let i = 0; i < 10; i++) s.smooth(lm(0.2), (t += 1 / 30));
  const out = s.smooth(lm(0.8), (t += 1 / 30));
  near(out[0].x, 0.8, 1e-9);
});

test('side-on: shoulders overlapping on screen keep the previous orientation and size instead of losing the body', () => {
  const front = measureBody(pose(), FRAME);
  front.frontalWidth = front.shoulderWidth;
  const lm = pose();
  lm[11].x = lm[12].x; // both shoulders at the same x/y: a pure side view
  lm[11].y = lm[12].y;
  assert.equal(measureBody(lm, FRAME).ok, false, 'without history this is a lost body');
  const side = measureBody(lm, FRAME, { prev: front });
  assert.equal(side.ok, true);
  assert.equal(side.sideOn, true);
  near(side.u.x, front.u.x, 1e-9);
  assert.ok(side.shoulderWidth >= 0.59 * front.shoulderWidth);
  assert.ok(side.hipsEstimated === false || side.torsoLength > 0.5 * front.torsoLength, 'torso is not collapsed');
});
