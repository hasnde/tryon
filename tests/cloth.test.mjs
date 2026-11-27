import test from 'node:test';
import assert from 'node:assert/strict';
import { DEG, measureBody, computeGarmentFit } from '../src/engine/fit.js';
import { prepareGarment } from '../src/engine/garment.js';
import { buildClothMesh, computeTargets, shortSleeves, ClothSim, CLOTH_DEFAULTS } from '../src/engine/cloth.js';
import { FRAME, pose, makeShirt } from './helpers.mjs';

const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg ?? ''} expected ${b} ±${eps}, got ${a}`);

function setup(shirtOpts = {}) {
  const { rgba, W, H } = makeShirt(shirtOpts);
  const g = prepareGarment(rgba, W, H);
  const mesh = buildClothMesh(g.rgba, g.width, g.height, g.info);
  return { g, mesh };
}
function frameFor(g, poseOpts = {}, fitParams = {}) {
  const body = measureBody(pose(poseOpts), FRAME);
  assert.equal(body.ok, true);
  const fit = computeGarmentFit(body, g.info, fitParams);
  return { body, fit };
}
const runSteps = (sim, targets, fit, sw, n, dt = 1 / 30) => {
  for (let i = 0; i < n; i++) sim.step(targets, fit, sw, dt);
};
/** worst error over torso points only (sleeve cuffs are allowed to relax a little, like soft fabric) */
const torsoErr = (sim, targets, mesh) => {
  let m = 0;
  for (let i = 0; i < mesh.n; i++) if (mesh.wArm[i] === 0) m = Math.max(m, Math.hypot(sim.x[i * 2] - targets[i * 2], sim.x[i * 2 + 1] - targets[i * 2 + 1]));
  return m;
};
const maxErr = (sim, targets) => {
  let m = 0;
  for (let i = 0; i < targets.length; i += 2) m = Math.max(m, Math.hypot(sim.x[i] - targets[i], sim.x[i + 1] - targets[i + 1]));
  return m;
};

test('mesh: valid triangles, constraints, both sleeves detected on a T-shirt', () => {
  const { mesh } = setup();
  assert.ok(mesh.n > 300 && mesh.n < 2500, `n=${mesh.n}`);
  for (const i of mesh.tris) assert.ok(i < mesh.n);
  assert.equal(mesh.tris.length % 3, 0);
  assert.ok(mesh.edges.a.length > mesh.n * 2);
  assert.ok(mesh.arms[0] && mesh.arms[1]);
  // sleeve direction points outward and downward in garment space
  assert.ok(mesh.arms[0].d0.x > 0 && mesh.arms[0].d0.y > 0.2);
  assert.ok(mesh.arms[1].d0.x < 0 && mesh.arms[1].d0.y > 0.2);
  // spring strength falls from collar to hem
  let top = 0;
  let bottom = 0;
  for (let i = 0; i < mesh.n; i++) {
    if (mesh.rest[i * 2 + 1] < 60 && mesh.wArm[i] === 0) top = Math.max(top, mesh.follow[i]);
    if (mesh.rest[i * 2 + 1] > 480) bottom = Math.max(bottom, mesh.follow[i]);
  }
  assert.ok(top > 0.8 && bottom < 0.3, `top ${top} bottom ${bottom}`);
});

test('mesh: sleeveless garment has no arm bones', () => {
  const { mesh } = setup({ sleeves: false });
  assert.equal(mesh.arms[0], null);
  assert.equal(mesh.arms[1], null);
  assert.ok(mesh.wArm.every((w) => w === 0));
});

test('targets: torso points follow the rigid fit exactly', () => {
  const { g, mesh } = setup();
  const { body, fit } = frameFor(g, { rollDeg: 12, cx: 700 });
  const t = computeTargets(mesh, fit, body, new Float32Array(mesh.n * 2));
  const c = Math.cos(fit.rotation);
  const s = Math.sin(fit.rotation);
  let checked = 0;
  for (let i = 0; i < mesh.n; i++) {
    if (mesh.wArm[i] !== 0) continue;
    const dx = (mesh.rest[i * 2] - fit.anchorX) * fit.scaleX;
    const dy = (mesh.rest[i * 2 + 1] - fit.anchorY) * fit.scaleY;
    near(t[i * 2], fit.x + dx * c - dy * s, 1e-3);
    near(t[i * 2 + 1], fit.y + dx * s + dy * c, 1e-3);
    checked++;
  }
  assert.ok(checked > 200);
});

/** angle (deg from straight down, outward positive) of the sleeve's mass centre as seen from the shoulder */
function sleeveAngle(mesh, targets, body, ai) {
  const sh = ai === 0 ? body.leftShoulder : body.rightShoulder;
  const side = ai === 0 ? 1 : -1;
  let sx = 0;
  let sy = 0;
  let w = 0;
  for (let i = 0; i < mesh.n; i++) {
    if (mesh.armIdx[i] !== ai || mesh.wArm[i] < 0.95) continue;
    sx += targets[i * 2];
    sy += targets[i * 2 + 1];
    w++;
  }
  assert.ok(w > 5, 'sleeve particles found');
  const dx = sx / w - sh.x;
  const dy = sy / w - sh.y;
  return Math.atan2(side * dx, dy) / DEG;
}

test('sleeves follow the arms: hanging, raised, and bent elbow', () => {
  const { g, mesh } = setup();
  const out = new Float32Array(mesh.n * 2);
  for (const [angle, label] of [[8, 'down'], [45, 'out 45'], [90, 'horizontal'], [140, 'raised']]) {
    const { body, fit } = frameFor(g, { armAngleDeg: angle });
    computeTargets(mesh, fit, body, out);
    for (const ai of [0, 1]) {
      const a = sleeveAngle(mesh, out, body, ai);
      // The sleeve centre lies near (but not exactly on) the arm bone: within 25 degrees of the arm angle
      assert.ok(Math.abs(a - angle) < 25, `${label} arm ${ai}: sleeve at ${a.toFixed(1)}°, arm at ${angle}°`);
    }
  }
});

test('sleeve targets are continuous and finite for every arm angle (no tearing at the armpit)', () => {
  const { g, mesh } = setup();
  const out = new Float32Array(mesh.n * 2);
  let prev = null;
  for (let angle = 0; angle <= 170; angle += 2) {
    const { body, fit } = frameFor(g, { armAngleDeg: angle, elbowBendDeg: angle > 60 ? 30 : 0 });
    computeTargets(mesh, fit, body, out);
    assert.ok(out.every(Number.isFinite));
    if (prev) {
      let m = 0;
      for (let i = 0; i < out.length; i++) m = Math.max(m, Math.abs(out[i] - prev[i]));
      assert.ok(m < 0.2 * 260 * 2.2, `jump of ${m.toFixed(1)}px between ${angle - 2}° and ${angle}°`);
    }
    prev = Float32Array.from(out);
  }
});

test('invisible arms fall back to sleeves hanging along the torso (no stuck T-pose)', () => {
  const { g, mesh } = setup();
  const lm = pose();
  for (const i of [13, 14, 15, 16]) lm[i].visibility = 0.05;
  const body = measureBody(lm, FRAME);
  const fit = computeGarmentFit(body, g.info);
  const out = computeTargets(mesh, fit, body, new Float32Array(mesh.n * 2));
  for (const ai of [0, 1]) assert.ok(Math.abs(sleeveAngle(mesh, out, body, ai)) < 25);
});

test('physics: static pose settles onto the targets (torso exact, cuffs relax slightly)', () => {
  const { g, mesh } = setup();
  const { body, fit } = frameFor(g);
  const t = computeTargets(mesh, fit, body, new Float32Array(mesh.n * 2));
  const sim = new ClothSim(mesh);
  sim.snap(t);
  runSteps(sim, t, fit, body.shoulderWidth, 120);
  assert.ok(sim.x.every(Number.isFinite));
  assert.ok(torsoErr(sim, t, mesh) < 2, `torso sag ${torsoErr(sim, t, mesh)}`);
  assert.ok(maxErr(sim, t) < 0.08 * body.shoulderWidth, `cuff relaxation ${maxErr(sim, t)}`);
});

test('physics: fabric lags the body then catches up; the collar leads the hem', () => {
  const { g, mesh } = setup();
  const a = frameFor(g, { cx: 500 });
  const b = frameFor(g, { cx: 740 }); // sudden 240 px move
  const tA = computeTargets(mesh, a.fit, a.body, new Float32Array(mesh.n * 2));
  const tB = computeTargets(mesh, b.fit, b.body, new Float32Array(mesh.n * 2));
  const sim = new ClothSim(mesh);
  sim.snap(tA);
  runSteps(sim, tB, b.fit, b.body.shoulderWidth, 1);
  let topErr = 0;
  let hemErr = 0;
  let nTop = 0;
  let nHem = 0;
  for (let i = 0; i < mesh.n; i++) {
    const e = Math.hypot(sim.x[i * 2] - tB[i * 2], sim.x[i * 2 + 1] - tB[i * 2 + 1]);
    if (mesh.rest[i * 2 + 1] < 60 && mesh.wArm[i] === 0) (topErr += e), nTop++;
    if (mesh.rest[i * 2 + 1] > 520) (hemErr += e), nHem++;
  }
  assert.ok(hemErr / nHem > topErr / nTop, `hem ${hemErr / nHem} should lag more than collar ${topErr / nTop}`);
  assert.ok(hemErr / nHem > 20, 'visible lag at the hem after one frame');
  runSteps(sim, tB, b.fit, b.body.shoulderWidth, 90);
  assert.ok(torsoErr(sim, tB, mesh) < 2, `converged torso: ${torsoErr(sim, tB, mesh)}`);
  assert.ok(maxErr(sim, tB) < 0.08 * b.body.shoulderWidth, `converged: ${maxErr(sim, tB)}`);
});

test('physics: stays finite and within the leash under violent random motion', () => {
  const { g, mesh } = setup();
  let seed = 42;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const sim = new ClothSim(mesh);
  const t = new Float32Array(mesh.n * 2);
  let first = true;
  for (let f = 0; f < 600; f++) {
    const { body, fit } = frameFor(g, {
      cx: 400 + rnd() * 480,
      cy: 200 + rnd() * 120,
      sw: 150 + rnd() * 200,
      rollDeg: (rnd() - 0.5) * 60,
      armAngleDeg: rnd() * 160,
      elbowBendDeg: (rnd() - 0.5) * 80,
    });
    computeTargets(mesh, fit, body, t);
    if (first) (sim.snap(t), (first = false));
    else sim.step(t, fit, body.shoulderWidth, 1 / 30);
    assert.ok(sim.x.every(Number.isFinite), `finite at frame ${f}`);
    assert.ok(maxErr(sim, t) <= CLOTH_DEFAULTS.maxDeviation * body.shoulderWidth + 1e-3, `leash at frame ${f}`);
  }
  assert.ok(sim.shade.every((s) => s >= -CLOTH_DEFAULTS.creaseMax - 1e-6 && s <= 1e-6));
});

test('physics: rest lengths follow the current scale (person walks toward the camera)', () => {
  const { g, mesh } = setup();
  const small = frameFor(g, { sw: 150 });
  const big = frameFor(g, { sw: 300 });
  const tS = computeTargets(mesh, small.fit, small.body, new Float32Array(mesh.n * 2));
  const tB = computeTargets(mesh, big.fit, big.body, new Float32Array(mesh.n * 2));
  const sim = new ClothSim(mesh);
  sim.snap(tS);
  runSteps(sim, tB, big.fit, big.body.shoulderWidth, 90);
  // mean structural edge length ~ rest * scale
  const E = mesh.edges;
  let ratioSum = 0;
  let cnt = 0;
  for (let e = 0; e < E.a.length; e++) {
    if (E.type[e] !== 0) continue;
    const len = Math.hypot(sim.x[E.b[e] * 2] - sim.x[E.a[e] * 2], sim.x[E.b[e] * 2 + 1] - sim.x[E.a[e] * 2 + 1]);
    ratioSum += len / Math.hypot(E.dx[e] * big.fit.scaleX, E.dy[e] * big.fit.scaleY);
    cnt++;
  }
  near(ratioSum / cnt, 1, 0.03);
});

test('fold shading: quiet at the garment\'s natural pose, creases where the cloth is compressed', () => {
  const { g, mesh } = setup();
  // The garment's own (flat) pose: arms out at the angle the sleeves were photographed at.
  const natural = Math.atan2(mesh.arms[0].d0.x, mesh.arms[0].d0.y) / DEG;
  const rest = frameFor(g, { armAngleDeg: natural });
  const t = computeTargets(mesh, rest.fit, rest.body, new Float32Array(mesh.n * 2));
  const sim = new ClothSim(mesh);
  sim.snap(t);
  runSteps(sim, t, rest.fit, rest.body.shoulderWidth, 60);
  const calm = Math.min(...sim.vertShade);
  assert.ok(calm > -0.1, `calm shading ${calm}`);
  // bend the arm sharply: armpit / elbow regions must compress and darken
  const bent = frameFor(g, { armAngleDeg: 100, elbowBendDeg: 70 });
  const t2 = computeTargets(mesh, bent.fit, bent.body, new Float32Array(mesh.n * 2));
  runSteps(sim, t2, bent.fit, bent.body.shoulderWidth, 30);
  const darkest = Math.min(...sim.vertShade);
  assert.ok(darkest < calm - 0.06, `expected visible creases, darkest ${darkest} vs calm ${calm}`);
  assert.ok(sim.vertShade.every((v) => v >= -CLOTH_DEFAULTS.creaseMax - 1e-6 && v <= 1e-6));
});

test('physics: recovers from corrupted state', () => {
  const { g, mesh } = setup();
  const { body, fit } = frameFor(g);
  const t = computeTargets(mesh, fit, body, new Float32Array(mesh.n * 2));
  const sim = new ClothSim(mesh);
  sim.snap(t);
  sim.x[10] = NaN;
  sim.step(t, fit, body.shoulderWidth, 1 / 30);
  assert.ok(sim.x.every(Number.isFinite));
});

test('shortSleeves: a sleeve ending above the elbow leaves the forearm bare; one reaching past it covers it', () => {
  const short = setup({ sleeveOut: 45, sleeveBottom: 130 }); // real-tee proportions: sleeve ends around mid upper arm
  const f = frameFor(short.g, { armAngleDeg: 10 });
  assert.deepEqual(shortSleeves(short.mesh, f.fit, f.body), [true, true]);
  // same garment, but an arm whose elbow is very close to the shoulder: the sleeve now passes the elbow
  const stubby = frameFor(short.g, { armAngleDeg: 10, upperScale: 0.3 });
  assert.deepEqual(shortSleeves(short.mesh, stubby.fit, stubby.body), [false, false]);
  // the long-sleeved fixture covers the forearm even on a normal arm
  const long = setup(); // sleeves reach ~287 garment units vs an upper arm of ~213
  const g = frameFor(long.g, { armAngleDeg: 10 });
  assert.deepEqual(shortSleeves(long.mesh, g.fit, g.body), [false, false]);
  // sleeveless garment: nothing covers the forearm
  const tank = setup({ sleeves: false });
  const t = frameFor(tank.g, { armAngleDeg: 10 });
  assert.deepEqual(shortSleeves(tank.mesh, t.fit, t.body), [true, true]);
  // arm not visible: assume covered
  const lm = pose();
  for (const i of [13, 14, 15, 16]) lm[i].visibility = 0.05;
  const body = measureBody(lm, FRAME);
  assert.deepEqual(shortSleeves(short.mesh, computeGarmentFit(body, short.g.info), body), [false, false]);
});
