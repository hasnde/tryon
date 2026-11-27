// Renders six synthetic poses through the real fit/cloth/compositor/renderer code and prints metrics
// (own-shirt pixels left, background reconstruction error, ms per frame). Needs: npm i -D playwright
// Usage: npm start (other terminal); node tests/browser/synthetic-render.cjs
const { chromium } = require('playwright');
const fs = require('fs');
const SP = process.env.OUT || 'test-output'; // screenshots go here
const BASE = process.env.URL || 'http://localhost:5173/'; // run `npm start` first
fs.mkdirSync(SP, { recursive: true });
(async () => {
  const b = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] }); const p = await b.newPage({ viewport: { width: 1500, height: 900 } });
  const logs = []; p.on('console', m => logs.push(m.text())); p.on('pageerror', e => logs.push('PAGEERR ' + e.message + ' ' + (e.stack||'').split('\n')[1]));
  await p.goto(BASE);
  const result = await p.evaluate(async () => {
    const F = await import('/src/fit.js'), G = await import('/src/garment.js'), C = await import('/src/cloth.js');
    const { Compositor } = await import('/src/composite.js'); const { Renderer } = await import('/src/render.js');
    const { LM, DEG } = F;
    const W = 640, H = 480;
    // ---- garment ----
    const bmp = await createImageBitmap(await (await fetch('/samples/tshirt.png')).blob());
    const gc = document.createElement('canvas'); gc.width = bmp.width; gc.height = bmp.height;
    const gx = gc.getContext('2d', { willReadFrequently: true }); gx.drawImage(bmp, 0, 0);
    const d = gx.getImageData(0, 0, gc.width, gc.height);
    const prep = G.prepareGarment(d.data, gc.width, gc.height);
    const tex = document.createElement('canvas'); tex.width = prep.width; tex.height = prep.height;
    tex.getContext('2d').putImageData(new ImageData(prep.rgba, prep.width, prep.height), 0, 0);
    const mesh = C.buildClothMesh(prep.rgba, prep.width, prep.height, prep.info);
    const garment = { canvas: tex, info: prep.info, mesh };

    // ---- synthetic world ----
    const drawBg = (c) => { for (let y = 0; y < H; y += 40) { c.fillStyle = (y / 40) % 2 ? '#5b6b7b' : '#7a8794'; c.fillRect(0, y, W, 40); }
      c.strokeStyle = '#2f3a45'; c.lineWidth = 3; for (let x = 0; x < W; x += 64) { c.beginPath(); c.moveTo(x, 0); c.lineTo(x, H); c.stroke(); }
      c.fillStyle = '#c9a227'; c.fillRect(60, 60, 90, 60); c.fillStyle = '#3d7a4a'; c.fillRect(520, 300, 70, 110); };
    const geom = (s) => {
      const sw = s.sw, yaw = 0, r = (s.roll || 0) * DEG, ux = Math.cos(r), uy = Math.sin(r), dx = -uy, dy = ux;
      const sh = { l: { x: s.cx + ux * sw / 2, y: s.cy + uy * sw / 2 }, r: { x: s.cx - ux * sw / 2, y: s.cy - uy * sw / 2 } };
      const hc = { x: s.cx + dx * sw * 1.55, y: s.cy + dy * sw * 1.55 }, hw = sw * 0.8;
      const hip = { l: { x: hc.x + ux * hw / 2, y: hc.y + uy * hw / 2 }, r: { x: hc.x - ux * hw / 2, y: hc.y - uy * hw / 2 } };
      const ang = (s.arm ?? 12) * DEG, up = sw * 0.75, fo = sw * 0.7;
      const arm = {};
      for (const [k, side] of [['l', 1], ['r', -1]]) { const e = { x: sh[k].x + side * Math.sin(ang) * up, y: sh[k].y + Math.cos(ang) * up };
        const a2 = ang + (s.bend || 0) * DEG; const w = { x: e.x + side * Math.sin(a2) * fo, y: e.y + Math.cos(a2) * fo }; arm[k] = { e, w }; }
      return { sw, sh, hip, arm, head: { x: s.cx - dx * sw * 0.45, y: s.cy - dy * sw * 0.45, r: sw * 0.22 }, neck: { x: s.cx - dx * sw * 0.18, y: s.cy - dy * sw * 0.18 } };
    };
    const cap = (c, a, b, w) => { c.lineWidth = w; c.lineCap = 'round'; c.beginPath(); c.moveTo(a.x, a.y); c.lineTo(b.x, b.y); c.stroke(); };
    const lerp = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
    // draws one class layer (shapes only) with the given colour; used for pixels and for labels
    const layer = (c, g, kind, col) => {
      c.fillStyle = col; c.strokeStyle = col;
      if (kind === 'clothes') { // baggy long-sleeved shirt
        const pad = g.sw * 0.2; c.beginPath(); c.moveTo(g.sh.l.x + pad, g.sh.l.y); c.lineTo(g.sh.r.x - pad, g.sh.r.y); c.lineTo(g.hip.r.x - pad, g.hip.r.y); c.lineTo(g.hip.l.x + pad, g.hip.l.y); c.closePath(); c.fill();
        for (const k of ['l', 'r']) { cap(c, g.sh[k], g.arm[k].e, g.sw * 0.4); cap(c, g.arm[k].e, lerp(g.arm[k].e, g.arm[k].w, 0.85), g.sw * 0.36); } }
      if (kind === 'skin') { for (const k of ['l', 'r']) { c.beginPath(); c.arc(g.arm[k].w.x, g.arm[k].w.y, g.sw * 0.13, 0, 7); c.fill(); cap(c, lerp(g.arm[k].e, g.arm[k].w, 0.8), g.arm[k].w, g.sw * 0.2); } cap(c, g.neck, g.sh.l.x ? { x: (g.sh.l.x + g.sh.r.x) / 2, y: (g.sh.l.y + g.sh.r.y) / 2 } : g.neck, g.sw * 0.22); }
      if (kind === 'face') { c.beginPath(); c.arc(g.head.x, g.head.y, g.head.r, 0, 7); c.fill(); }
    };
    const thresh = (draw) => { const cv = document.createElement('canvas'); cv.width = W; cv.height = H; const c = cv.getContext('2d', { willReadFrequently: true }); c.fillStyle = '#000'; c.fillRect(0, 0, W, H); draw(c); const px = c.getImageData(0, 0, W, H).data; const m = new Uint8Array(W * H); for (let i = 0; i < m.length; i++) m[i] = px[i * 4] > 127 ? 1 : 0; return m; };
    const world = (s, withPerson = true) => {
      const cv = document.createElement('canvas'); cv.width = W; cv.height = H; const c = cv.getContext('2d', { willReadFrequently: true }); drawBg(c);
      const g = geom(s); const cat = new Uint8Array(W * H);
      if (withPerson) {
        layer(c, g, 'clothes', s.shirt || '#c62828'); layer(c, g, 'skin', '#e8b89a'); layer(c, g, 'face', '#e8b89a');
        const mc = thresh((cc) => layer(cc, g, 'clothes', '#fff')), ms = thresh((cc) => layer(cc, g, 'skin', '#fff')), mf = thresh((cc) => layer(cc, g, 'face', '#fff'));
        for (let i = 0; i < cat.length; i++) cat[i] = mf[i] ? 3 : ms[i] ? 2 : mc[i] ? 4 : 0;
      }
      const lm = Array.from({ length: 33 }, () => ({ x: .5, y: .5, z: 0, visibility: 0 })); const put = (i, q) => (lm[i] = { x: q.x / W, y: q.y / H, z: 0, visibility: 1 });
      put(LM.LEFT_SHOULDER, g.sh.l); put(LM.RIGHT_SHOULDER, g.sh.r); put(LM.LEFT_HIP, g.hip.l); put(LM.RIGHT_HIP, g.hip.r);
      put(LM.LEFT_ELBOW, g.arm.l.e); put(LM.RIGHT_ELBOW, g.arm.r.e); put(LM.LEFT_WRIST, g.arm.l.w); put(LM.RIGHT_WRIST, g.arm.r.w);
      return { cv, cat, lm, g };
    };

    const comp = new Compositor(); comp.resize(W, H);
    // The person walks around so the app can learn the background (as happens in real use)
    let ver = 0;
    for (let i = 0; i < 24; i++) { const wd = world({ cx: [130, 320, 510][i % 3], cy: 170, sw: 190 }); comp.update({ cat: wd.cat, w: W, h: H, version: ++ver }, wd.cv); }
    comp._updateFallback();
    const truth = document.createElement('canvas'); truth.width = W; truth.height = H; drawBg(truth.getContext('2d'));
    const truthPx = truth.getContext('2d').getImageData(0, 0, W, H).data;

    const host = document.createElement('div'); host.style.cssText = 'position:fixed;inset:0;background:#222;display:grid;grid-template-columns:repeat(3,480px);gap:6px;padding:6px;z-index:99'; document.body.appendChild(host);
    const metrics = {};
    const render = (s, { hide, label, sim, steps = 0, wire = false, prevTargets = null }) => {
      const wd = world(s);
      if (hide) comp.update({ cat: wd.cat, w: W, h: H, version: ++ver }, wd.cv);
      const R = new Renderer(document.createElement('canvas')); R.mirror = false; R.resizeToVideo({ videoWidth: W, videoHeight: H }); R.setGarment(garment);
      R.drawVideo(wd.cv);
      const body = F.measureBody(wd.lm, { width: W, height: H }); const fit = F.computeGarmentFit(body, prep.info);
      const t = new Float32Array(mesh.n * 2); C.computeTargets(mesh, fit, body, t);
      const short = C.shortSleeves(mesh, fit, body);
      for (let i = 0; i < steps; i++) sim.step(t, fit, body.shoulderWidth, 1 / 30);
      if (hide) comp.replaceOwnClothes(R.sctx, body, short);
      R.drawGarment(sim.x, { vertShade: sim.vertShade, gain: hide ? comp.lightGain() : 1, shadowPx: body.shoulderWidth * 0.05 });
      if (hide) comp.restoreFront(R.sctx, wd.cv, body, short);
      R.present(); if (wire) R.drawDebug(wd.lm, body, fit, [], sim.x);
      const view = R.canvas; view.style.width = '480px'; const ctx = view.getContext('2d'); ctx.fillStyle = '#000'; ctx.fillRect(0, 0, 330, 26); ctx.fillStyle = '#fff'; ctx.font = '600 16px sans-serif'; ctx.fillText(label, 8, 19); host.appendChild(view);
      // metrics: red shirt pixels still visible; background error where own clothes were
      const px = R.scene.getContext('2d').getImageData(0, 0, W, H).data; let red = 0, errSum = 0, errN = 0;
      for (let i = 0; i < W * H; i++) { const r = px[i * 4], g = px[i * 4 + 1], bb = px[i * 4 + 2]; if (r > 150 && g < 80 && bb < 80) red++; }
      return { red, px, wd, t, fit, body };
    };

    const sim = new C.ClothSim(mesh);
    const pose0 = { cx: 320, cy: 170, sw: 190, arm: 12 };
    { const wd = world(pose0); const body = F.measureBody(wd.lm, { width: W, height: H }); const fit = F.computeGarmentFit(body, prep.info); const t = new Float32Array(mesh.n * 2); C.computeTargets(mesh, fit, body, t); sim.snap(t); }
    // 1: original
    { const wd = world(pose0); const R = new Renderer(document.createElement('canvas')); R.mirror = false; R.resizeToVideo({ videoWidth: W, videoHeight: H }); R.drawVideo(wd.cv); R.present(); const v = R.canvas; v.style.width = '480px'; const c = v.getContext('2d'); c.fillStyle = '#000'; c.fillRect(0, 0, 330, 26); c.fillStyle = '#fff'; c.font = '600 16px sans-serif'; c.fillText('1. camera: person in own red shirt', 8, 19); host.appendChild(v);
      const px = R.scene.getContext('2d').getImageData(0, 0, W, H).data; let red = 0; for (let i = 0; i < W * H; i++) if (px[i*4] > 150 && px[i*4+1] < 80 && px[i*4+2] < 80) red++; metrics.redOriginal = red; }
    const off = render(pose0, { hide: false, label: '2. garment only (own shirt shows)', sim, steps: 30 });
    const on = render(pose0, { hide: true, label: '3. + hide own clothes', sim, steps: 0 });
    metrics.redWithGarmentOnly = off.red; metrics.redHidden = on.red;
    // background reconstruction error in the area the own shirt covered but the new garment does not
    { const wd = on.wd; let sum = 0, n = 0; const ref = on.px; 
      // area = own clothes (dilated) minus where new garment drawn: approximate garment coverage by re-rendering garment only
      const R2 = new Renderer(document.createElement('canvas')); R2.useGL = false; R2.mirror = false; R2.resizeToVideo({ videoWidth: W, videoHeight: H }); R2.setGarment(garment); R2.drawGarment(sim.x, {}); const gpx = R2.sctx.getImageData(0, 0, W, H);
      const lay = R2.layer.getContext('2d').getImageData(0, 0, W, H).data;
      const zs = comp.zSkin.c.getContext('2d').getImageData(0, 0, comp.aw, comp.ah).data;
      for (let i = 0; i < W * H; i++) { const zi = (Math.floor((i / W | 0) * comp.ah / H) * comp.aw + Math.floor((i % W) * comp.aw / W)) * 4 + 3; if (wd.cat[i] === 4 && lay[i * 4 + 3] < 10 && zs[zi] < 10) { const dr = Math.abs(ref[i*4]-truthPx[i*4]) + Math.abs(ref[i*4+1]-truthPx[i*4+1]) + Math.abs(ref[i*4+2]-truthPx[i*4+2]); sum += dr / 3; n++; } }
      metrics.exposedPixels = n; metrics.bgMeanAbsErr0to255 = +(sum / Math.max(1, n)).toFixed(1); }
    // 4: arms raised
    const poseUp = { cx: 320, cy: 190, sw: 190, arm: 125, bend: 25 };
    render(poseUp, { hide: true, label: '4. arms raised (sleeves follow)', sim, steps: 40 });
    // 5/6: sudden move, then settle
    const poseMove = { cx: 400, cy: 175, sw: 190, arm: 12, roll: 10 };
    render(poseMove, { hide: true, label: '5. 1 frame after a sudden move', sim, steps: 1 });
    render(poseMove, { hide: true, label: '6. settled + mesh wireframe', sim, steps: 45, wire: true });
    // per-frame cost of the whole composition pipeline (software-rendered headless Chromium: pessimistic)
    { const wd = world(pose0); const R = new Renderer(document.createElement('canvas')); R.mirror = true; R.resizeToVideo({ videoWidth: W, videoHeight: H }); R.setGarment(garment);
      const body = F.measureBody(wd.lm, { width: W, height: H }); const fit = F.computeGarmentFit(body, prep.info); const t = new Float32Array(mesh.n * 2); const short = C.shortSleeves(mesh, fit, body);
      const N = 40; const t0 = performance.now();
      for (let i = 0; i < N; i++) { R.drawVideo(wd.cv); C.computeTargets(mesh, fit, body, t); sim.step(t, fit, body.shoulderWidth, 1 / 30); comp.replaceOwnClothes(R.sctx, body, short); R.drawGarment(sim.x, { vertShade: sim.vertShade, gain: 1, shadowPx: 9 }); comp.restoreFront(R.sctx, wd.cv, body, short); R.present(); }
      R.sctx.getImageData(0, 0, 1, 1); metrics.msPerFrameComposite = +((performance.now() - t0) / N).toFixed(1); metrics.meshPoints = mesh.n; metrics.meshTriangles = mesh.tris.length / 3;
      const t1 = performance.now(); for (let i = 0; i < 200; i++) { C.computeTargets(mesh, fit, body, t); sim.step(t, fit, body.shoulderWidth, 1 / 30); } metrics.msPerFrameSimOnly = +((performance.now() - t1) / 200).toFixed(2); }
    return metrics;
  });
  console.log(JSON.stringify(result, null, 2));
  await p.screenshot({ path: SP + '/wear.png' });
  console.log(logs.join('\n')); await b.close();
})().catch(e => { console.error('FAIL', e); process.exit(1); });
