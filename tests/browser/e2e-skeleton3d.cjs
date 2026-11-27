// Runs the REAL app (main.js, cloth, compositor, renderer) with a synthetic animated mannequin as the camera
// and fake MediaPipe models that report the mannequin's true landmarks/labels. Needs: npm i -D playwright
// Usage: npm start (other terminal); node tests/browser/e2e-synthetic.cjs
const { chromium } = require('playwright');
const fs = require('fs');
const SP = process.env.OUT || 'test-output'; // screenshots go here
const BASE = process.env.URL || 'http://localhost:5173/'; // run `npm start` first
fs.mkdirSync(SP, { recursive: true });
const FAKE_POSE = `
export const POSE_CONNECTIONS = [{start:11,end:12},{start:11,end:13},{start:13,end:15},{start:12,end:14},{start:14,end:16},{start:11,end:23},{start:12,end:24},{start:23,end:24}];
export class PoseTracker { constructor(){ this.fileset={}; } static async checkAssets(){ return []; } async init(v){ return { delegate: 'FAKE', variant: v }; } detect(video, now){ const w = window.__world; if(!w) return null; return { landmarks: w.lm, worldLandmarks: w.wl, ms: 1.5 }; } resetTimeline(){} close(){} }`;
const FAKE_SEG = `
export class PersonSegmenter { constructor(){ this.lastMs = 2; this.v = 0; } static async isAvailable(){ return true; } async init(){ return { delegate: 'FAKE' }; } segment(video, now){ const w = window.__world; if(!w) return null; return { cat: w.cat, w: 640, h: 480, version: ++this.v }; } resetTimeline(){} close(){} }`;
const INIT = `
(() => {
  const W = 640, H = 480, DEG = Math.PI / 180;
  const drawBg = (c) => { for (let y = 0; y < H; y += 40) { c.fillStyle = (y / 40) % 2 ? '#5b6b7b' : '#7a8794'; c.fillRect(0, y, W, 40); } c.strokeStyle = '#2f3a45'; c.lineWidth = 3; for (let x = 0; x < W; x += 64) { c.beginPath(); c.moveTo(x, 0); c.lineTo(x, H); c.stroke(); } c.fillStyle = '#c9a227'; c.fillRect(60, 60, 90, 60); c.fillStyle = '#3d7a4a'; c.fillRect(520, 300, 70, 110); };
  const norm = (v) => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };
  const add = (a, b, k = 1) => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
  // ONE 3D skeleton (body frame: +x = the wearer's LEFT when facing the camera, y down, z toward the camera is NEGATIVE)
  // rotated by yaw about the vertical axis and projected orthographically: 2D landmarks, 3D landmarks and the drawn body all agree.
  const skeleton = (p) => {
    const sw = 190, hw = sw / 2, hh = sw * 0.4, hipY = sw * 1.55, th = sw * 0.55, cx = 320, cy = 150;
    const J = { sl: [hw, 0, 0], sr: [-hw, 0, 0], hl: [hh, hipY, 0], hr: [-hh, hipY, 0], neck: [0, -sw * 0.2, 0], head: [0, -sw * 0.52, 0] };
    for (const [k, side] of [['l', 1], ['r', -1]]) {
      const S = J['s' + k]; const a = p.a * DEG, a2 = p.a2 * DEG;
      const d1 = norm([side * Math.sin(a), Math.cos(a), -p.fwd]);
      const e = add(S, d1, sw * 0.75);
      const d2 = norm([side * Math.sin(a2), Math.cos(a2), -p.fwd2]);
      J['e' + k] = e; J['w' + k] = add(e, d2, sw * 0.7);
    }
    const yaw = p.yaw * DEG, cs = Math.cos(yaw), sn = Math.sin(yaw);
    const rot = (v) => [v[0] * cs + v[2] * sn, v[1], -v[0] * sn + v[2] * cs];
    const R = {}; for (const k in J) R[k] = rot(J[k]);
    const px = (v) => ({ x: cx + v[0], y: cy + v[1], z: v[2] });
    return { sw, th, J, R, px, rot, cx, cy, hipY };
  };
  const hull = (pts) => { pts = pts.slice().sort((a, b) => a.x - b.x || a.y - b.y); const cr = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x); const lo = []; for (const p of pts) { while (lo.length >= 2 && cr(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop(); lo.push(p); } const up = []; for (const p of pts.reverse()) { while (up.length >= 2 && cr(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop(); up.push(p); } return lo.slice(0, -1).concat(up.slice(0, -1)); };
  const cap = (c, a, b, w) => { c.lineWidth = w; c.lineCap = 'round'; c.beginPath(); c.moveTo(a.x, a.y); c.lineTo(b.x, b.y); c.stroke(); };
  const lerp = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: (a.z + b.z) / 2 });
  const torso = (K) => { const sw = K.sw, c = []; for (const dz of [-K.th / 2, K.th / 2]) { c.push(K.px(K.rot([K.J.sl[0] + 12, 0, dz])), K.px(K.rot([K.J.sr[0] - 12, 0, dz])), K.px(K.rot([K.J.hl[0] + 8, K.hipY, dz])), K.px(K.rot([K.J.hr[0] - 8, K.hipY, dz]))); } return hull(c); };
  const draw = (c, K, kind, col) => {
    c.fillStyle = col; c.strokeStyle = col; const P = (k) => K.px(K.R[k]); const sw = K.sw;
    const arms = ['l', 'r'].map((k) => ({ k, z: (K.R['e' + k][2] + K.R['w' + k][2]) / 2 })).sort((a, b) => b.z - a.z); // far arm first
    const drawArm = (k) => { const s = P('s' + k), e = P('e' + k), w = P('w' + k);
      if (kind === 'clothes') { cap(c, s, e, sw * 0.4); cap(c, e, lerp(e, w, 0.85), sw * 0.36); }
      if (kind === 'skin') { c.beginPath(); c.arc(w.x, w.y, sw * 0.13, 0, 7); c.fill(); cap(c, lerp(e, w, 0.8), w, sw * 0.2); } };
    const drawTorso = () => { if (kind === 'clothes') { const h = torso(K); c.beginPath(); h.forEach((p, i) => i ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y)); c.closePath(); c.fill(); }
      if (kind === 'skin') { cap(c, P('neck'), lerp(P('sl'), P('sr'), 0.5), sw * 0.22); } };
    const farFirst = arms[0].z > K.R.sl[2] * 0 ? 0 : 0; // arms are ordered by depth; the torso sits at depth ~0
    for (const a of arms) if (a.z > 0) drawArm(a.k);
    drawTorso();
    for (const a of arms) if (a.z <= 0) drawArm(a.k);
    if (kind === 'face') { const h = P('head'); c.beginPath(); c.arc(h.x, h.y, sw * 0.22, 0, 7); c.fill(); }
  };
  const lab = document.createElement('canvas'); lab.width = W; lab.height = H; const lc = lab.getContext('2d', { willReadFrequently: true });
  const mask = (K, kind) => { lc.fillStyle = '#000'; lc.fillRect(0, 0, W, H); draw(lc, K, kind, '#fff'); return lc.getImageData(0, 0, W, H).data; };
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H; const c = cv.getContext('2d');
  window.__sk = { yaw: 0, a: 12, fwd: 0, a2: 12, fwd2: 0 }; window.__world = null; window.__frames = 0;
  const tick = () => {
    const K = skeleton(window.__sk);
    drawBg(c); draw(c, K, 'clothes', '#c62828'); draw(c, K, 'skin', '#e8b89a'); draw(c, K, 'face', '#e8b89a');
    const mc = mask(K, 'clothes'), ms = mask(K, 'skin'), mf = mask(K, 'face'); const cat = new Uint8Array(W * H);
    for (let i = 0; i < cat.length; i++) cat[i] = mf[i * 4] > 127 ? 3 : ms[i * 4] > 127 ? 2 : mc[i * 4] > 127 ? 4 : 0;
    const lm = Array.from({ length: 33 }, () => ({ x: .5, y: .5, z: 0, visibility: 0 }));
    const wl = Array.from({ length: 33 }, () => ({ x: 0, y: 0, z: 0, visibility: 0 }));
    const set = (i, key) => { const q = K.px(K.R[key]); lm[i] = { x: q.x / W, y: q.y / H, z: q.z / W, visibility: 1 };
      const m = 0.19 / (K.sw / 2); const hipMid = [(K.R.hl[0] + K.R.hr[0]) / 2, K.hipY, (K.R.hl[2] + K.R.hr[2]) / 2]; const v = K.R[key];
      wl[i] = { x: (v[0] - hipMid[0]) * m, y: (v[1] - hipMid[1]) * m, z: (v[2] - hipMid[2]) * m, visibility: 1 }; };
    set(11, 'sl'); set(12, 'sr'); set(23, 'hl'); set(24, 'hr'); set(13, 'el'); set(14, 'er'); set(15, 'wl'); set(16, 'wr'); set(0, 'head');
    window.__world = { lm, wl, cat }; window.__frames++;
    setTimeout(tick, 60);
  };
  tick();
  const stream = cv.captureStream(15);
  navigator.mediaDevices.getUserMedia = async () => stream;
  navigator.mediaDevices.enumerateDevices = async () => [{ kind: 'videoinput', deviceId: 'synthetic', label: 'Synthetic 3D skeleton camera' }];
})();`;
(async () => {
  const b = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'] });
  const ctx = await b.newContext({ viewport: { width: 1280, height: 820 } }); const p = await ctx.newPage();
  const logs = []; p.on('console', m => { if (!/GL Driver|willReadFrequently/.test(m.text())) logs.push(`[${m.type()}] ${m.text()}`); }); p.on('pageerror', e => logs.push('[pageerror] ' + e.message + '\n' + (e.stack || '').split('\n').slice(0, 3).join('\n')));
  await p.route('**/src/engine/pose.js', r => r.fulfill({ contentType: 'text/javascript', body: FAKE_POSE }));
  await p.route('**/src/engine/segment.js', r => r.fulfill({ contentType: 'text/javascript', body: FAKE_SEG }));
  await p.addInitScript(INIT);
  if (process.env.SETTINGS) await p.addInitScript(`localStorage.setItem('tryon.settings.v2', ${JSON.stringify(process.env.SETTINGS)});`);
  await p.goto(BASE);
  if (process.env.NOCRISP) await p.evaluate(() => document.getElementById('crispAlpha')?.remove());
  await p.setInputFiles('#garmentFile', process.env.GARMENT); await p.waitForFunction(() => document.getElementById('garmentInfo').textContent.includes('Looks like'));
  await p.click('#toggleBtn');
  await p.waitForFunction(() => /Tracking/.test(document.getElementById('status').textContent), null, { timeout: 15000 }).catch(() => {});
  await p.waitForTimeout(5000);
  const read = () => p.evaluate(() => ({ status: document.getElementById('status').textContent, fps: document.getElementById('fps').textContent, seg: document.getElementById('segState').textContent, errors: document.getElementById('errors').hidden ? '(none)' : document.getElementById('errors').textContent, metrics: document.getElementById('metrics').textContent }));
  const r1 = await read(); console.log('--- 3D, hide ON ---\n', JSON.stringify(r1, null, 1));
  const shots = [
    ['y0_down',   { yaw: 0,   a: 12,  fwd: 0, a2: 12, fwd2: 0 }],
    ['y35',       { yaw: 35,  a: 12,  fwd: 0, a2: 12, fwd2: 0 }],
    ['y70',       { yaw: 70,  a: 12,  fwd: 0, a2: 12, fwd2: 0 }],
    ['y90',       { yaw: 90,  a: 12,  fwd: 0, a2: 12, fwd2: 0 }],
    ['y125',      { yaw: 125, a: 12,  fwd: 0, a2: 12, fwd2: 0 }],
    ['y180',      { yaw: 180, a: 12,  fwd: 0, a2: 12, fwd2: 0 }],
    ['m90',       { yaw: -90, a: 12,  fwd: 0, a2: 12, fwd2: 0 }],
    ['flat',      { yaw: 0,   a: 90,  fwd: 0, a2: 90, fwd2: 0 }],
    ['raise',     { yaw: 0,   a: 150, fwd: 0, a2: 160, fwd2: 0 }],
    ['chest',     { yaw: 0,   a: 15,  fwd: 0.5, a2: -110, fwd2: 0.45 }],
    ['flat_y60',  { yaw: 60,  a: 90,  fwd: 0, a2: 90, fwd2: 0 }],
    ['raise_y40', { yaw: 40,  a: 140, fwd: 0, a2: 150, fwd2: 0 }],
  ];
  const only = process.env.SHOTS ? process.env.SHOTS.split(',') : null;
  for (const [name, sk] of shots.filter(([n]) => !only || only.includes(n))) { await p.evaluate((s) => { window.__sk = s; }, sk); await p.waitForTimeout(2600); await p.screenshot({ path: SP + '/sk_' + name + '.png' }); if (process.env.VERBOSE) console.log(name, JSON.stringify(await read())); }
  console.log('--- browser log ---\n' + (logs.join('\n') || '(clean)')); await b.close();
})().catch(e => { console.error('E2E FAIL', e); process.exit(1); });
