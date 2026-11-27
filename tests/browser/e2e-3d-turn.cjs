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
export class PoseTracker { constructor(){ this.fileset={}; } static async checkAssets(){ return []; } async init(v){ return { delegate: 'FAKE', variant: v }; } detect(video, now){ const w = window.__world; if(!w) return null; return { landmarks: w.lm, worldLandmarks: w.lm0.map((l,i)=>{ const yaw=(window.__yaw||0)*Math.PI/180; const dx=(l.x-w.s.cx/640)*0.76; return {x:dx*Math.cos(yaw),y:l.y,z:dx*Math.sin(yaw),visibility:l.visibility}; }), ms: 1.5 }; } resetTimeline(){} close(){} }`;
const FAKE_SEG = `
export class PersonSegmenter { constructor(){ this.lastMs = 2; this.v = 0; } static async isAvailable(){ return true; } async init(){ return { delegate: 'FAKE' }; } segment(video, now){ const w = window.__world; if(!w) return null; return { cat: w.cat, w: 640, h: 480, version: ++this.v }; } resetTimeline(){} close(){} }`;
const INIT = `
(() => {
  const W = 640, H = 480, DEG = Math.PI / 180;
  const drawBg = (c) => { for (let y = 0; y < H; y += 40) { c.fillStyle = (y / 40) % 2 ? '#5b6b7b' : '#7a8794'; c.fillRect(0, y, W, 40); } c.strokeStyle = '#2f3a45'; c.lineWidth = 3; for (let x = 0; x < W; x += 64) { c.beginPath(); c.moveTo(x, 0); c.lineTo(x, H); c.stroke(); } c.fillStyle = '#c9a227'; c.fillRect(60, 60, 90, 60); c.fillStyle = '#3d7a4a'; c.fillRect(520, 300, 70, 110); };
  const cap = (c, a, b, w) => { c.lineWidth = w; c.lineCap = 'round'; c.beginPath(); c.moveTo(a.x, a.y); c.lineTo(b.x, b.y); c.stroke(); };
  const lerp = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  const geom = (s) => { const sw = s.sw, r = (s.roll || 0) * DEG, ux = Math.cos(r), uy = Math.sin(r), dx = -uy, dy = ux;
    const sh = { l: { x: s.cx + ux * sw / 2, y: s.cy + uy * sw / 2 }, r: { x: s.cx - ux * sw / 2, y: s.cy - uy * sw / 2 } };
    const hc = { x: s.cx + dx * sw * 1.55, y: s.cy + dy * sw * 1.55 }, hw = sw * 0.8; const hip = { l: { x: hc.x + ux * hw / 2, y: hc.y + uy * hw / 2 }, r: { x: hc.x - ux * hw / 2, y: hc.y - uy * hw / 2 } };
    const ang = s.arm * DEG, up = sw * 0.75, fo = sw * 0.7, arm = {};
    for (const [k, side] of [['l', 1], ['r', -1]]) { const e = { x: sh[k].x + side * Math.sin(ang) * up, y: sh[k].y + Math.cos(ang) * up }; const a2 = ang + (s.bend || 0) * DEG; arm[k] = { e, w: { x: e.x + side * Math.sin(a2) * fo, y: e.y + Math.cos(a2) * fo } }; }
    return { sw, sh, hip, arm, head: { x: s.cx - dx * sw * 0.45, y: s.cy - dy * sw * 0.45, r: sw * 0.22 }, neck: { x: s.cx - dx * sw * 0.18, y: s.cy - dy * sw * 0.18 } }; };
  const layer = (c, g, kind, col) => { c.fillStyle = col; c.strokeStyle = col;
    if (kind === 'clothes') { const pad = g.sw * 0.2; c.beginPath(); c.moveTo(g.sh.l.x + pad, g.sh.l.y); c.lineTo(g.sh.r.x - pad, g.sh.r.y); c.lineTo(g.hip.r.x - pad, g.hip.r.y); c.lineTo(g.hip.l.x + pad, g.hip.l.y); c.closePath(); c.fill(); for (const k of ['l', 'r']) { cap(c, g.sh[k], g.arm[k].e, g.sw * 0.4); cap(c, g.arm[k].e, lerp(g.arm[k].e, g.arm[k].w, 0.85), g.sw * 0.36); } }
    if (kind === 'skin') { for (const k of ['l', 'r']) { c.beginPath(); c.arc(g.arm[k].w.x, g.arm[k].w.y, g.sw * 0.13, 0, 7); c.fill(); cap(c, lerp(g.arm[k].e, g.arm[k].w, 0.8), g.arm[k].w, g.sw * 0.2); } cap(c, g.neck, { x: (g.sh.l.x + g.sh.r.x) / 2, y: (g.sh.l.y + g.sh.r.y) / 2 }, g.sw * 0.22); }
    if (kind === 'face') { c.beginPath(); c.arc(g.head.x, g.head.y, g.head.r, 0, 7); c.fill(); } };
  const lab = document.createElement('canvas'); lab.width = W; lab.height = H; const lc = lab.getContext('2d', { willReadFrequently: true });
  const mask = (g, kind) => { lc.fillStyle = '#000'; lc.fillRect(0, 0, W, H); layer(lc, g, kind, '#fff'); return lc.getImageData(0, 0, W, H).data; };
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H; const c = cv.getContext('2d');
  window.__world = null; window.__frames = 0;
  const t0 = performance.now();
  const tick = () => {
    const t = (performance.now() - t0) / 1000;
    const s = { cx: 320 + 70 * Math.sin(t * 1.3), cy: 175 + 10 * Math.sin(t * 2.1), sw: 190 + 18 * Math.sin(t * 0.7), roll: 8 * Math.sin(t * 1.1), arm: window.__arm != null ? window.__arm : 14 + 55 * (0.5 + 0.5 * Math.sin(t * 0.9)), bend: window.__arm != null ? (window.__bend||0) : 20 * Math.sin(t * 0.9) };
    const yawR=(window.__yaw||0)*DEG, cs=Math.cos(yawR), full=geom(s); s.sw*=Math.max(0.22,Math.abs(cs)); const g = geom(s); const swp=cs<0; drawBg(c); layer(c, g, 'clothes', '#c62828'); layer(c, g, 'skin', '#e8b89a'); layer(c, g, 'face', '#e8b89a');
    const mc = mask(g, 'clothes'), ms = mask(g, 'skin'), mf = mask(g, 'face'); const cat = new Uint8Array(W * H);
    for (let i = 0; i < cat.length; i++) cat[i] = mf[i * 4] > 127 ? 3 : ms[i * 4] > 127 ? 2 : mc[i * 4] > 127 ? 4 : 0;
    const lm = Array.from({ length: 33 }, () => ({ x: .5, y: .5, z: 0, visibility: 0 })); const put = (i, q) => (lm[i] = { x: q.x / W, y: q.y / H, z: 0, visibility: 1 });
    const A=swp?'r':'l',B=swp?'l':'r'; put(11, g.sh[A]); put(12, g.sh[B]); put(23, g.hip[A]); put(24, g.hip[B]); put(13, g.arm[A].e); put(14, g.arm[B].e); put(15, g.arm[A].w); put(16, g.arm[B].w);
    const lm0=Array.from({length:33},()=>({x:.5,y:.5,z:0,visibility:0})); const p0=(i,q)=>(lm0[i]={x:q.x/W,y:q.y/H,z:0,visibility:1}); p0(11,full.sh.l);p0(12,full.sh.r);p0(23,full.hip.l);p0(24,full.hip.r);p0(13,full.arm.l.e);p0(14,full.arm.r.e);p0(15,full.arm.l.w);p0(16,full.arm.r.w);
    window.__world = { lm, lm0, cat, s }; window.__frames++;
    setTimeout(tick, 60);
  };
  tick();
  const stream = cv.captureStream(15);
  navigator.mediaDevices.getUserMedia = async () => stream;
  navigator.mediaDevices.enumerateDevices = async () => [{ kind: 'videoinput', deviceId: 'synthetic', label: 'Synthetic mannequin camera' }];
})();`;
(async () => {
  const b = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'] });
  const ctx = await b.newContext({ viewport: { width: 1280, height: 820 } }); const p = await ctx.newPage();
  const logs = []; p.on('console', m => { if (!/GL Driver|willReadFrequently/.test(m.text())) logs.push(`[${m.type()}] ${m.text()}`); }); p.on('pageerror', e => logs.push('[pageerror] ' + e.message + '\n' + (e.stack || '').split('\n').slice(0, 3).join('\n')));
  await p.route('**/src/engine/pose.js', r => r.fulfill({ contentType: 'text/javascript', body: FAKE_POSE }));
  await p.route('**/src/engine/segment.js', r => r.fulfill({ contentType: 'text/javascript', body: FAKE_SEG }));
  await p.addInitScript(INIT);
  await p.goto(BASE);
  await p.selectOption('#sampleSelect', '/samples/tshirt.png'); await p.waitForFunction(() => document.getElementById('garmentInfo').textContent.includes('Looks like'));
  await p.click('#toggleBtn');
  await p.waitForFunction(() => /Tracking/.test(document.getElementById('status').textContent), null, { timeout: 15000 }).catch(() => {});
  await p.waitForTimeout(5000);
  const read = () => p.evaluate(() => ({ status: document.getElementById('status').textContent, fps: document.getElementById('fps').textContent, seg: document.getElementById('segState').textContent, errors: document.getElementById('errors').hidden ? '(none)' : document.getElementById('errors').textContent, metrics: document.getElementById('metrics').textContent }));
  const r1 = await read(); console.log('--- 3D, hide ON ---\n', JSON.stringify(r1, null, 1));
  await p.screenshot({ path: SP + '/t3d_front.png' });
  for (const yaw of [35, 65, 100, 180]) { await p.evaluate((y) => { window.__yaw = y; }, yaw); await p.waitForTimeout(1500); await p.screenshot({ path: SP + '/t3d_yaw' + yaw + '.png' }); }
  await p.evaluate(() => { window.__yaw = 0; window.__arm = -38; window.__bend = -40; }); await p.waitForTimeout(2000); await p.screenshot({ path: SP + '/t3d_handchest.png' });
  await p.evaluate(() => { window.__arm = null; }); await p.waitForTimeout(1200);
  await p.uncheck('#hideClothes'); await p.waitForTimeout(1200); await p.screenshot({ path: SP + '/t3d_nohide.png' });
  console.log('--- browser log ---\n' + (logs.join('\n') || '(clean)')); await b.close();
})().catch(e => { console.error('E2E FAIL', e); process.exit(1); });
