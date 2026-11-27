import test from 'node:test';
import assert from 'node:assert/strict';
import { pose, makeShirt, FRAME } from './helpers.mjs';
import { prepareGarment } from '../src/engine/garment.js';
import { buildCollar } from '../src/engine/collar.js';
import { measureBody, DEG } from '../src/engine/fit.js';
import * as G from '../src/engine/garment3d.js';

const sh = makeShirt();
const prep = prepareGarment(sh.rgba, sh.W, sh.H);
const collar = buildCollar(prep.rgba, prep.width, prep.height, prep.info);
const info = collar ? collar.info : prep.info;
const front = collar ? collar.front : prep.rgba;
const union = collar ? collar.union : prep.rgba;
const [tw, th] = collar ? [collar.width, collar.height] : [prep.width, prep.height];

const world = (lm, yawDeg = 0) => {
  const y = yawDeg * DEG;
  return lm.map((l) => {
    const dx = (l.x - 0.5) * 0.76;
    return { x: dx * Math.cos(y), y: l.y, z: dx * Math.sin(y), visibility: l.visibility };
  });
};
const setup = (poseOpts = {}, yawDeg = 0) => {
  const lm = pose(poseOpts);
  const body = measureBody(lm, FRAME);
  const psi = yawDeg * DEG;
  const P = G.computePose3D(body, lm, world(lm, yawDeg), psi, FRAME, {});
  return { lm, body, P };
};
const build = () => G.buildGarment3D(front, union, tw, th, info);
const bad = (a) => a.reduce((c, v) => c + (Number.isFinite(v) ? 0 : 1), 0);
const stats = (pos, n, sheet, axis) => {
  let lo = Infinity, hi = -Infinity, sum = 0;
  for (let i = 0; i < n; i++) {
    const v = pos[(sheet * n + i) * 3 + axis];
    lo = Math.min(lo, v); hi = Math.max(hi, v); sum += v;
  }
  return { lo, hi, mean: sum / n };
};

test('3D garment builds with two sheets, finite geometry and sensible thickness', () => {
  const g = build();
  assert.ok(g.n > 300);
  assert.equal(g.index.length, (g.mesh.tris.length / 3) * 6);
  const rest = G.restPositions(g, 1.2);
  assert.equal(bad(rest.front), 0);
  // chest thickness is a believable fraction of the body width (not flat, not a barrel)
  const s = stats(rest.front, g.n, 0, 2);
  assert.ok(s.hi > 0.1 * info.bodyWidth * 0.3 && s.hi < 0.6 * info.bodyWidth, `max depth ${s.hi}`);
  // side seams close: thickness goes to ~0 at the silhouette edge of the torso
  let edgeMax = 0;
  for (let i = 0; i < g.n; i++) {
    const lat = Math.abs(g.gx[i]) / (info.bodyWidth / 2);
    if (lat > 0.98 && g.mesh.wArm[i] === 0) edgeMax = Math.max(edgeMax, rest.front[i * 3 + 2]);
  }
  assert.ok(edgeMax < 0.12 * info.bodyWidth, `side seam gap ${edgeMax}`);
});

test('facing the camera: front sheet is closer to the camera than the back sheet', () => {
  const g = build();
  const live = new G.Garment3D(g);
  const { P } = setup();
  const pos = live.update(P, { physics: false });
  assert.equal(bad(pos), 0);
  const zf = stats(pos, g.n, 0, 2).mean;
  const zb = stats(pos, g.n, 1, 2).mean;
  assert.ok(zf < zb - 5, `front z ${zf} should be smaller (closer) than back z ${zb}`);
});

test('turning: the garment gets narrower on screen and the sheets separate sideways', () => {
  const g = build();
  const width = (yaw) => {
    const live = new G.Garment3D(g);
    const { P } = setup({}, 0);
    const P2 = G.computePose3D(measureBody(pose(), FRAME), pose(), world(pose(), yaw), yaw * DEG, FRAME, {});
    const pos = live.update(P2, { physics: false });
    const xf = stats(pos, g.n, 0, 0);
    return { w: xf.hi - xf.lo, f: P2.f, mean0: stats(pos, g.n, 0, 0).mean, mean1: stats(pos, g.n, 1, 0).mean };
  };
  const w0 = width(0);
  const w60 = width(60);
  // forward vector swings from the camera axis to the side
  assert.ok(Math.abs(w0.f[2] + 1) < 1e-6);
  assert.ok(Math.abs(w60.f[0]) > 0.8);
  // front and back sheets are displaced in x relative to each other (you start to see the side)
  assert.ok(Math.abs(w60.mean0 - w60.mean1) > 20, `sheets x offset ${Math.abs(w60.mean0 - w60.mean1)}`);
  assert.ok(Math.abs(w0.mean0 - w0.mean1) < 5);
});

test('facing away (yaw 180): front sheet is farther from the camera than the back sheet', () => {
  const g = build();
  const live = new G.Garment3D(g);
  const lm = pose();
  const P = G.computePose3D(measureBody(lm, FRAME), lm, world(lm, 180), Math.PI, FRAME, {});
  const pos = live.update(P, { physics: false });
  assert.equal(bad(pos), 0);
  assert.ok(stats(pos, g.n, 0, 2).mean > stats(pos, g.n, 1, 2).mean + 5);
});

test('sleeves follow the arms in 3D: raising an arm moves the cuff up', () => {
  const g = build();
  const cuffY = (armAngleDeg) => {
    const live = new G.Garment3D(g);
    const { P } = setup({ armAngleDeg });
    const pos = live.update(P, { physics: false });
    // lowest sleeve vertex of the wearer's left arm sheet
    let ys = [];
    for (let i = 0; i < g.n; i++) if (g.mesh.armIdx[i] === 0 && g.mesh.wArm[i] > 0.95) ys.push(pos[i * 3 + 1]);
    return Math.max(...ys);
  };
  assert.ok(cuffY(100) < cuffY(10) - 40, 'cuff should be much higher when the arm is raised');
});

test('cloth lag settles onto the pose and is stable even with a long frame time', () => {
  const g = build();
  const live = new G.Garment3D(g);
  const a = setup({ cx: 500 }).P;
  const b = setup({ cx: 700 }).P;
  live.update(a, { physics: true, dt: 1 / 30 });
  live.update(b, { physics: true, dt: 1 / 15 }); // jump 200 px with a long frame
  assert.equal(bad(live.pos), 0);
  const lagNow = live.q[1] - live.tgt.mid[1];
  for (let i = 0; i < 120; i++) live.update(b, { physics: true, dt: 1 / 30 });
  assert.equal(bad(live.pos), 0);
  let maxOff = 0;
  for (let i = 0; i < g.n; i++) maxOff = Math.max(maxOff, Math.hypot(live.q[i * 3] - live.tgt.mid[i * 3], live.q[i * 3 + 1] - live.tgt.mid[i * 3 + 1]));
  assert.ok(maxOff < 4, `cloth should settle on the pose, off by ${maxOff}px`);
  // a huge frame time must not blow up
  live.update(a, { physics: true, dt: 5 });
  assert.equal(bad(live.pos), 0);
});

test('folds appear where the cloth is compressed (bent elbow)', () => {
  const g = build();
  const live = new G.Garment3D(g);
  const { P } = setup({ armAngleDeg: 40, elbowBendDeg: 110 });
  live.update(P, { physics: true, dt: 1 / 30 });
  let mx = 0;
  for (const c of live.crease) mx = Math.max(mx, c);
  assert.ok(mx > 0.05, `max crease ${mx}`);
  const straight = new G.Garment3D(g);
  straight.update(setup({ armAngleDeg: 40 }).P, { physics: true, dt: 1 / 30 });
  let mx2 = 0;
  for (const c of straight.crease) mx2 = Math.max(mx2, c);
  assert.ok(mx > mx2, 'bending the elbow creases more than a straight arm');
});

test('pinching the cloth with a hand pulls it toward the hand and wrinkles around it', () => {
  const g = build();
  const mk = (pinch) => {
    const live = new G.Garment3D(g);
    const { P } = setup();
    // fake a hand pinching the chest
    const cx = P.anchor[0];
    const cy = P.anchor[1] + 0.6 * P.Wpx;
    P.hands = pinch ? [{ side: 'left', pinch: true, p: [cx + 0.25 * P.Wpx, cy - 0.2 * P.Wpx, -20] }] : [];
    live.update(P, { physics: true, pull: true, dt: 1 / 30 });
    for (let i = 0; i < 40; i++) live.update(P, { physics: true, pull: true, dt: 1 / 30 });
    return live;
  };
  const a = mk(false);
  const b = mk(true);
  let moved = 0;
  for (let i = 0; i < a.n; i++) moved = Math.max(moved, Math.hypot(a.pos[i * 3] - b.pos[i * 3], a.pos[i * 3 + 1] - b.pos[i * 3 + 1], a.pos[i * 3 + 2] - b.pos[i * 3 + 2]));
  assert.ok(moved > 8, `pulled cloth moved ${moved}px`);
  assert.equal(bad(b.pos), 0);
  assert.ok(b.pulling);
});

test('yaw dead zone ignores noise and caps extreme turns; facing away is preserved', () => {
  assert.equal(G.effectiveYaw3D(4 * DEG).yaw, 0);
  assert.ok(Math.abs(G.effectiveYaw3D(40 * DEG).yaw - 31 * DEG) < 1e-6);
  assert.ok(G.effectiveYaw3D(120 * DEG).away);
  assert.ok(G.effectiveYaw3D(-175 * DEG).yaw < -Math.PI / 2);
  assert.ok(Math.abs(G.effectiveYaw3D(89 * DEG).yaw) <= 82 * DEG + 1e-9);
});

test('back texture is plain: a print on the front does not show up on the back', () => {
  const logoShirt = makeShirt({ logo: true });
  const pr = prepareGarment(logoShirt.rgba, logoShirt.W, logoShirt.H);
  const back = G.makeBackTexture(pr.rgba, pr.rgba, pr.width, pr.height);
  const at = (x, y) => [back[(y * pr.width + x) * 4], back[(y * pr.width + x) * 4 + 1], back[(y * pr.width + x) * 4 + 2]];
  const a = at(Math.round(pr.info.bodyMidX), Math.round(pr.info.shoulderY + 0.4 * (pr.info.hemY - pr.info.shoulderY)));
  const b = at(Math.round(pr.info.bodyMidX) + 80, Math.round(pr.info.hemY - 30));
  const d = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  assert.ok(d < 40, `back colour should be uniform, differs by ${d}`);
});

test('bleedColors fills transparent pixels with neighbouring colour', () => {
  const w = 5, h = 1;
  const px = new Uint8ClampedArray(w * h * 4);
  px.set([200, 100, 50, 255], 0);
  const out = G.bleedColors(px, w, h, 3);
  assert.deepEqual([...out.slice(4, 7)], [200, 100, 50]);
  assert.equal(out[7], 0, 'alpha must not change');
});

test('a pinch grabs the cloth, keeps holding while the fingers are loosely closed, follows the hand, and lets go when they open', () => {
  const g = build();
  const live = new G.Garment3D(g);
  const { P } = setup();
  const cx = P.anchor[0] + 0.1 * P.Wpx;
  const cy = P.anchor[1] + 0.6 * P.Wpx;
  const hand = (dx, ratio) => [{ side: 'left', pinch: ratio < 0.42, ratio, p: [cx + dx, cy, -20] }];
  const run = (n) => { for (let i = 0; i < n; i++) live.update(P, { physics: true, pull: true, dt: 1 / 30 }); };
  const base = new G.Garment3D(g);
  P.hands = [];
  for (let i = 0; i < 30; i++) base.update(P, { physics: true, pull: true, dt: 1 / 30 });
  P.hands = hand(0, 0.2); run(30);
  assert.ok(live.grab.left, 'grabbed');
  P.hands = hand(0.5 * P.Wpx, 0.5); run(40); // fingers relax a bit and the hand moves away: still held, cloth stretches along
  assert.ok(live.grab.left && !live.grab.left.releasing, 'hysteresis keeps the grab');
  let far = 0;
  for (let i = 0; i < live.n; i++) far = Math.max(far, Math.hypot(live.pos[i * 3] - base.pos[i * 3], live.pos[i * 3 + 1] - base.pos[i * 3 + 1]));
  assert.ok(far > 0.25 * P.Wpx, `cloth followed the hand: ${far}px`);
  assert.equal(bad(live.pos), 0);
  P.hands = hand(0.5 * P.Wpx, 0.9); run(60); // open the fingers: it springs back
  assert.equal(live.grab.left, null);
  let back = 0;
  for (let i = 0; i < live.n; i++) back = Math.max(back, Math.hypot(live.pos[i * 3] - base.pos[i * 3], live.pos[i * 3 + 1] - base.pos[i * 3 + 1]));
  assert.ok(back < far * 0.35, `released cloth returned (${back} < ${far})`);
});
