import test from 'node:test';
import assert from 'node:assert/strict';
import { LM, DEG, measureBody, computeGarmentFit, garmentToFrame } from '../src/engine/fit.js';
import { prepareGarment } from '../src/engine/garment.js';
import { buildMesh, detectSleeves, BONE } from '../src/engine/mesh.js';
import { skinMesh } from '../src/engine/skin.js';

const FRAME = { width: 1280, height: 720 };
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg ?? ''} expected ${b} ±${eps}, got ${a}`);

function inPoly(x, y, poly) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}
function raster(poly, W, H) {
  const a = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (inPoly(x + 0.5, y + 0.5, poly)) a.set([60, 120, 200, 255], (y * W + x) * 4);
  return a;
}
// Short-sleeve tee: body x 130..470 (340 wide), sleeves out to x 15 / 585 down to y=262
const TEE = [[190, 40], [410, 40], [520, 95], [585, 230], [500, 262], [470, 205], [465, 600], [135, 600], [130, 205], [100, 262], [15, 230], [80, 95]];
// Long-sleeve hoodie: body 160..480, sleeves run diagonally to cuffs near y=410
const HOOD = [[215, 90], [425, 90], [540, 130], [620, 400], [545, 420], [480, 260], [478, 690], [162, 690], [160, 260], [95, 420], [20, 400], [100, 130]];

function garment(poly, W, H) {
  const g = prepareGarment(raster(poly, W, H), W, H);
  const mesh = buildMesh(g.rgba, g.width, g.height, g.info);
  return { g, mesh, info: g.info };
}

function pose({ cx = 640, cy = 250, sw = 260, elbowL, wristL, elbowR, wristR } = {}) {
  const lm = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, z: 0, visibility: 0 }));
  const set = (i, px, py, v = 0.99) => (lm[i] = { x: px / FRAME.width, y: py / FRAME.height, z: 0, visibility: v });
  set(LM.LEFT_SHOULDER, cx + sw / 2, cy);
  set(LM.RIGHT_SHOULDER, cx - sw / 2, cy);
  set(LM.LEFT_HIP, cx + sw * 0.4, cy + 340);
  set(LM.RIGHT_HIP, cx - sw * 0.4, cy + 340);
  const [e, wr] = [elbowL ?? [cx + sw / 2 + 10, cy + 150], wristL ?? [cx + sw / 2 + 15, cy + 290]];
  const [e2, wr2] = [elbowR ?? [cx - sw / 2 - 10, cy + 150], wristR ?? [cx - sw / 2 - 15, cy + 290]];
  set(LM.LEFT_ELBOW, ...e);
  set(LM.LEFT_WRIST, ...wr);
  set(LM.RIGHT_ELBOW, ...e2);
  set(LM.RIGHT_WRIST, ...wr2);
  return lm;
}

const tee = garment(TEE, 600, 640);
const hood = garment(HOOD, 640, 720);

test('mesh: sensible size, valid triangles, weights sum to 1, rig found', () => {
  for (const { mesh } of [tee, hood]) {
    assert.ok(mesh.n > 300 && mesh.n < 4000, `vertex count ${mesh.n}`);
    assert.equal(mesh.tri.length % 3, 0);
    for (const i of mesh.tri) assert.ok(i < mesh.n);
    for (let i = 0; i < mesh.n; i++) {
      let s = 0;
      for (let b = 0; b < 5; b++) s += mesh.weights[i * 5 + b];
      near(s, 1, 1e-5, `weights vertex ${i}`);
    }
    assert.ok(mesh.sleeves.L && mesh.sleeves.R, 'both sleeves detected');
    assert.ok(mesh.sleeves.L.side === 1 && mesh.sleeves.R.side === -1);
  }
});

test('mesh covers every visible garment pixel (no clipped silhouette)', () => {
  const { g, mesh } = tee;
  // rasterise mesh triangles coarsely and verify all solid pixels fall inside
  const covered = new Uint8Array(g.width * g.height);
  const { restX: X, restY: Y, tri } = mesh;
  for (let t = 0; t < tri.length; t += 3) {
    const xs = [X[tri[t]], X[tri[t + 1]], X[tri[t + 2]]];
    const ys = [Y[tri[t]], Y[tri[t + 1]], Y[tri[t + 2]]];
    const x0 = Math.floor(Math.min(...xs));
    const x1 = Math.ceil(Math.max(...xs));
    const y0 = Math.floor(Math.min(...ys));
    const y1 = Math.ceil(Math.max(...ys));
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) covered[y * g.width + x] = 1;
  }
  let miss = 0;
  for (let p = 0; p < g.width * g.height; p++) if (g.rgba[p * 4 + 3] >= 128 && !covered[p]) miss++;
  assert.equal(miss, 0);
});

test('sleeve detection: tee is a short sleeve, hoodie is long; axes point outward and down', () => {
  assert.equal(tee.mesh.sleeves.L.long, false);
  assert.equal(hood.mesh.sleeves.L.long, true);
  for (const { mesh } of [tee, hood]) {
    const { L, R } = mesh.sleeves;
    assert.ok(L.axis.x > 0.2 && L.axis.y > 0.2, 'left sleeve points +x and down');
    assert.ok(R.axis.x < -0.2 && R.axis.y > 0.2, 'right sleeve points -x and down');
  }
  assert.ok(tee.mesh.sleeves.L.tip.x > tee.info.bodyMidX);
  assert.ok(tee.mesh.sleeves.R.tip.x < tee.info.bodyMidX);
});

test('sleeveless / no protrusion: no sleeves, all weight on torso', () => {
  const rect = [[100, 20], [400, 20], [400, 500], [100, 500]];
  const { mesh } = garment(rect, 500, 520);
  assert.equal(mesh.sleeves.L, null);
  assert.equal(mesh.sleeves.R, null);
  for (let i = 0; i < mesh.n; i++) assert.equal(mesh.weights[i * 5 + BONE.TORSO], 1);
});

test('skin: rest-like arms reproduce the rigid overlay exactly where arms do not move', () => {
  const body = measureBody(pose(), FRAME);
  const fit = computeGarmentFit(body, tee.info);
  const pos = skinMesh(tee.mesh, body, fit, null, { arms: false });
  for (let i = 0; i < tee.mesh.n; i += 7) {
    const r = garmentToFrame(fit, tee.mesh.restX[i], tee.mesh.restY[i]);
    near(pos.x[i], r.x, 1e-3);
    near(pos.y[i], r.y, 1e-3);
  }
});

test('skin: torso vertices ignore arm motion; sleeves follow the arm direction', () => {
  const down = measureBody(pose(), FRAME);
  const up = measureBody(
    pose({ elbowL: [640 + 130 + 120, 250 - 80], wristL: [640 + 130 + 200, 250 - 190], elbowR: [640 - 130 - 120, 250 - 80], wristR: [640 - 130 - 200, 250 - 190] }),
    FRAME,
  );
  const fitD = computeGarmentFit(down, tee.info);
  const fitU = computeGarmentFit(up, tee.info);
  const a = skinMesh(tee.mesh, down, fitD);
  const b = skinMesh(tee.mesh, up, fitU);
  let maxTorsoMove = 0;
  let sleeveMoved = 0;
  for (let i = 0; i < tee.mesh.n; i++) {
    const wT = tee.mesh.weights[i * 5];
    const d = Math.hypot(a.x[i] - b.x[i], a.y[i] - b.y[i]);
    if (wT === 1) maxTorsoMove = Math.max(maxTorsoMove, d);
    else sleeveMoved = Math.max(sleeveMoved, d);
  }
  assert.ok(maxTorsoMove < 1e-3, `torso-only vertices moved ${maxTorsoMove}`);
  assert.ok(sleeveMoved > 30, `sleeve should move a lot when the arm is raised (${sleeveMoved})`);

  // The cuff vertex (farthest sleeve vertex) must lie along shoulder -> elbow
  const sl = tee.mesh.sleeves.L;
  let best = -1;
  let bd = -1;
  for (let i = 0; i < tee.mesh.n; i++) {
    const d = Math.hypot(tee.mesh.restX[i] - sl.J.x, tee.mesh.restY[i] - sl.J.y);
    if (tee.mesh.weights[i * 5 + BONE.L_UP] > 0.99 && d > bd) {
      bd = d;
      best = i;
    }
  }
  const S = up.leftShoulder;
  const E = up.arms.left.elbow;
  const armAng = Math.atan2(E.y - S.y, E.x - S.x);
  const cuffAng = Math.atan2(b.y[best] - S.y, b.x[best] - S.x);
  near(Math.abs(((cuffAng - armAng + Math.PI * 3) % (2 * Math.PI)) - Math.PI) / DEG, 0, 14, 'cuff direction vs arm direction (deg)');
});

test('skin: long sleeve bends at the elbow (forearm follows wrist direction) and cuff reaches the wrist', () => {
  const body = measureBody(
    pose({ elbowL: [640 + 130 + 140, 250 + 20], wristL: [640 + 130 + 140 + 10, 250 + 20 + 200] }), // upper arm out, forearm straight down
    FRAME,
  );
  const fit = computeGarmentFit(body, hood.info);
  const pos = skinMesh(hood.mesh, body, fit);
  const sl = hood.mesh.sleeves.L;
  let best = -1;
  let bd = -1;
  for (let i = 0; i < hood.mesh.n; i++) {
    const d = Math.hypot(hood.mesh.restX[i] - sl.J.x, hood.mesh.restY[i] - sl.J.y);
    if (hood.mesh.weights[i * 5 + BONE.L_LO] > 0.99 && d > bd) {
      bd = d;
      best = i;
    }
  }
  const W = body.arms.left.wrist;
  const dist = Math.hypot(pos.x[best] - W.x, pos.y[best] - W.y);
  assert.ok(dist < 0.45 * body.shoulderWidth, `cuff should land near the wrist, distance ${dist.toFixed(1)} px`);
});

test('skin: untracked / low-visibility arms degrade to the rigid torso transform (no NaN, no jump)', () => {
  const lm = pose();
  lm[LM.LEFT_ELBOW].visibility = 0.05;
  const body = measureBody(lm, FRAME);
  const fit = computeGarmentFit(body, tee.info);
  const pos = skinMesh(tee.mesh, body, fit);
  assert.equal(pos.armsApplied.left, false);
  assert.equal(pos.armsApplied.right, true);
  for (let i = 0; i < tee.mesh.n; i++) {
    assert.ok(Number.isFinite(pos.x[i]) && Number.isFinite(pos.y[i]));
    if (tee.mesh.weights[i * 5 + BONE.L_UP] > 0) {
      const r = garmentToFrame(fit, tee.mesh.restX[i], tee.mesh.restY[i]);
      near(pos.x[i], r.x, 1e-3);
    }
  }
});

test('skin: garment shoulder joint stays on the shoulder landmark when arms move', () => {
  const body = measureBody(pose({ elbowL: [640 + 300, 250 + 40], wristL: [640 + 420, 250 + 80] }), FRAME);
  const fit = computeGarmentFit(body, tee.info);
  const pos = skinMesh(tee.mesh, body, fit);
  const sl = tee.mesh.sleeves.L;
  // pick the vertex nearest the rest joint J
  let best = 0;
  let bd = 1e9;
  for (let i = 0; i < tee.mesh.n; i++) {
    const d = Math.hypot(tee.mesh.restX[i] - sl.J.x, tee.mesh.restY[i] - sl.J.y);
    if (d < bd) {
      bd = d;
      best = i;
    }
  }
  assert.ok(Math.hypot(pos.x[best] - body.leftShoulder.x, pos.y[best] - body.leftShoulder.y) < 0.12 * body.shoulderWidth);
});
