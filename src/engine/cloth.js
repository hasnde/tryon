// 2D cloth for the garment: skinned targets + soft-attached position-based dynamics.
// Pure JS (no DOM) so it can be unit-tested in Node.
//
// What this is, honestly: the garment image is cut into a triangle mesh. Every frame
//  1. TARGETS: each mesh point gets a target position from the body. Torso points follow the
//     rigid torso fit (fit.js); sleeve points are skinned to a two-bone arm (upper arm, forearm)
//     built from shoulder/elbow/wrist landmarks, so sleeves bend with the arms.
//  2. PHYSICS: points are simulated with Verlet integration, edge-length constraints (stretch,
//     shear, bend), gravity and damping, and are pulled toward their targets by springs that are
//     stiff at the collar/shoulders and soft toward the hem and cuffs. The fabric therefore lags,
//     swings and settles when you move instead of being glued to the body.
//  3. FOLDS: where the mesh is compressed relative to the flat garment (armpits, elbows, hem when
//     you lean) the area shrinks; that becomes smooth per-vertex darkening that reads as a crease.
//     It is a shading cue on a 2D mesh, not a 3D simulation.
//
// It is NOT a 3D cloth solver: there is no depth, self-collision or body collision, so cloth
// cannot wrap around the body, and folds are only suggested by shading.

const SOLID = 128;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const smoothstep = (a, b, x) => {
  if (b === a) return x < a ? 0 : 1;
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const normAngle = (a) => {
  while (a > Math.PI) a -= 2 * Math.PI;
  while (a <= -Math.PI) a += 2 * Math.PI;
  return a;
};

export const CLOTH_DEFAULTS = Object.freeze({
  cells: 30, // mesh resolution along the longest garment side
  iterations: 6,
  damping: 7, // 1/s: higher = settles faster
  gravity: 0.35, // in body-widths per second^2 (scaled by shoulder width)
  stretch: 0.8,
  shear: 0.45,
  bend: 0.18,
  followTop: 0.95, // spring strength toward the target at the collar/shoulders (per frame)
  followHem: 0.16, // ... at the hem
  followSleeve: 0.45, // ... at the cuff end of sleeves
  maxDeviation: 0.35, // never farther than this many shoulder-widths from the target
  maxStep: 0.25, // velocity clamp, shoulder-widths per frame
  restBlend: 0.2, // 0 = edges keep the length they have in the posed targets, 1 = flat-garment length
  creaseGain: 1.1, // fold shading strength
  creaseDeadzone: 0.1, // ignore compression smaller than this fraction
  creaseMax: 0.32, // maximum darkening (alpha)
});

/**
 * Build the mesh and skinning data for a prepared garment.
 * @param rgba cropped garment pixels (as returned by prepareGarment)
 * @param info garment info (bodyWidth, bodyMidX, shoulderY, hemY, defaultFitFactor)
 */
export function buildClothMesh(rgba, w, h, info, opts = {}) {
  const o = { ...CLOTH_DEFAULTS, ...opts };
  const cs = Math.max(6, Math.max(w, h) / o.cells);
  const cols = Math.ceil(w / cs);
  const rows = Math.ceil(h / cs);
  const gw = cols + 1;

  // 1. cells that contain any garment pixel
  const cellUsed = new Uint8Array(cols * rows);
  for (let cy = 0; cy < rows; cy++) {
    for (let cx = 0; cx < cols; cx++) {
      const x0 = Math.floor(cx * cs);
      const x1 = Math.min(w, Math.ceil((cx + 1) * cs));
      const y0 = Math.floor(cy * cs);
      const y1 = Math.min(h, Math.ceil((cy + 1) * cs));
      let used = 0;
      for (let y = y0; y < y1 && !used; y += 2) {
        for (let x = x0; x < x1; x += 2) {
          if (rgba[(y * w + x) * 4 + 3] >= 16) {
            used = 1;
            break;
          }
        }
      }
      cellUsed[cy * cols + cx] = used;
    }
  }

  // 2. particles at used cell corners
  const idOf = new Int32Array(gw * (rows + 1)).fill(-1);
  const rest = [];
  const gridXY = [];
  const need = (gx, gy) => {
    const k = gy * gw + gx;
    if (idOf[k] < 0) {
      idOf[k] = rest.length / 2;
      rest.push(Math.min(w, gx * cs), Math.min(h, gy * cs));
      gridXY.push(gx, gy);
    }
    return idOf[k];
  };
  const tris = [];
  for (let cy = 0; cy < rows; cy++) {
    for (let cx = 0; cx < cols; cx++) {
      if (!cellUsed[cy * cols + cx]) continue;
      const a = need(cx, cy);
      const b = need(cx + 1, cy);
      const c = need(cx, cy + 1);
      const d = need(cx + 1, cy + 1);
      tris.push(a, b, c, b, d, c);
    }
  }
  const n = rest.length / 2;
  if (!n) throw new Error('Garment produced an empty cloth mesh.');
  const restPos = Float32Array.from(rest);

  // 3. constraints (rest vectors kept in garment units so scale/yaw can be applied later)
  const ea = [];
  const eb = [];
  const edx = [];
  const edy = [];
  const eType = []; // 0 stretch, 1 shear, 2 bend
  const link = (g1x, g1y, g2x, g2y, type) => {
    if (g2x < 0 || g2y < 0 || g2x > cols || g2y > rows) return;
    const a = idOf[g1y * gw + g1x];
    const b = idOf[g2y * gw + g2x];
    if (a < 0 || b < 0) return;
    ea.push(a);
    eb.push(b);
    edx.push(restPos[b * 2] - restPos[a * 2]);
    edy.push(restPos[b * 2 + 1] - restPos[a * 2 + 1]);
    eType.push(type);
  };
  for (let i = 0; i < n; i++) {
    const gx = gridXY[i * 2];
    const gy = gridXY[i * 2 + 1];
    link(gx, gy, gx + 1, gy, 0);
    link(gx, gy, gx, gy + 1, 0);
    link(gx, gy, gx + 1, gy + 1, 1);
    link(gx + 1, gy, gx, gy + 1, 1);
    link(gx, gy, gx + 2, gy, 2);
    link(gx, gy, gx, gy + 2, 2);
  }

  // 4. triangle rest areas
  const triArr = Uint32Array.from(tris);
  const restArea = new Float32Array(triArr.length / 3);
  for (let t = 0; t < restArea.length; t++) {
    const [a, b, c] = [triArr[t * 3], triArr[t * 3 + 1], triArr[t * 3 + 2]];
    const ux = restPos[b * 2] - restPos[a * 2];
    const uy = restPos[b * 2 + 1] - restPos[a * 2 + 1];
    const vx = restPos[c * 2] - restPos[a * 2];
    const vy = restPos[c * 2 + 1] - restPos[a * 2 + 1];
    restArea[t] = Math.abs(ux * vy - uy * vx) / 2;
  }

  // 5. arm/sleeve data from the silhouette
  const fit0 = info.defaultFitFactor ?? 1.2;
  const midX = info.bodyMidX;
  const halfBody = info.bodyWidth / 2;
  const arms = [];
  for (const side of [1, -1]) {
    // side +1 = right half of the garment image = the wearer's LEFT arm
    let cnt = 0;
    let sx = 0;
    let sy = 0;
    let maxOut = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (rgba[(y * w + x) * 4 + 3] < SOLID) continue;
        const out = side * (x - midX) - halfBody;
        if (out > 2) {
          cnt++;
          sx += x;
          sy += y;
          if (out > maxOut) maxOut = out;
        }
      }
    }
    if (cnt < 0.02 * info.bodyWidth * info.bodyWidth || maxOut < 0.08 * info.bodyWidth) {
      arms.push(null); // sleeveless / no visible sleeve
      continue;
    }
    const S0 = { x: midX + (side * info.bodyWidth) / (2 * fit0), y: info.shoulderY };
    const cx = sx / cnt;
    const cy = sy / cnt;
    let dx = cx - S0.x;
    let dy = cy - S0.y;
    const len = Math.hypot(dx, dy) || 1;
    dx /= len;
    dy /= len;
    if (dy < 0.2) {
      // sleeve centre above the shoulder pivot (odd image): fall back to "outward and a bit down"
      dx = side * 0.8;
      dy = 0.6;
      const l2 = Math.hypot(dx, dy);
      dx /= l2;
      dy /= l2;
    }
    arms.push({ side, S0, d0: { x: dx, y: dy }, maxOut });
  }

  // 6. per-particle skinning weights and spring strengths
  const wArm = new Float32Array(n);
  const armIdx = new Int8Array(n).fill(-1); // index into arms[] (0 = wearer's left, 1 = wearer's right)
  const tAlong = new Float32Array(n);
  const follow = new Float32Array(n);
  const hemY = info.hemY ?? h;
  const span = Math.max(1, hemY - info.shoulderY);
  for (let i = 0; i < n; i++) {
    const px = restPos[i * 2];
    const py = restPos[i * 2 + 1];
    const v = clamp((py - info.shoulderY) / span, 0, 1);
    let k = o.followTop + (o.followHem - o.followTop) * Math.pow(v, 0.7);
    const side = px >= midX ? 1 : -1;
    const ai = side === 1 ? 0 : 1;
    const arm = arms[ai];
    if (arm) {
      const outward = side * (px - midX) - halfBody;
      if (outward > 0) {
        const ramp = Math.max(10, 0.5 * arm.maxOut);
        wArm[i] = smoothstep(0, ramp, outward);
        armIdx[i] = ai;
        tAlong[i] = (px - arm.S0.x) * arm.d0.x + (py - arm.S0.y) * arm.d0.y;
        const along = clamp(tAlong[i] / Math.max(1, arm.maxOut * 1.6), 0, 1);
        const kSleeve = 0.85 + (o.followSleeve - 0.85) * along;
        k = k + (kSleeve - k) * wArm[i];
      }
    }
    follow[i] = clamp(k, 0.02, 1);
  }

  // how far each sleeve reaches along its arm direction (garment units), for "does it cover the forearm?"
  for (let ai = 0; ai < 2; ai++) {
    if (!arms[ai]) continue;
    let maxT = 0;
    for (let i = 0; i < n; i++) if (armIdx[i] === ai && wArm[i] > 0.9) maxT = Math.max(maxT, tAlong[i]);
    arms[ai].maxT = maxT + cs;
  }

  return {
    w,
    h,
    cs,
    n,
    rest: restPos,
    tris: triArr,
    restArea,
    edges: {
      a: Uint32Array.from(ea),
      b: Uint32Array.from(eb),
      dx: Float32Array.from(edx),
      dy: Float32Array.from(edy),
      type: Uint8Array.from(eType),
    },
    arms,
    wArm,
    armIdx,
    tAlong,
    follow,
  };
}

/**
 * Per-point target positions in frame pixels: torso fit + two-bone arm skinning for sleeves.
 * @param mesh   from buildClothMesh
 * @param fit    from computeGarmentFit
 * @param body   from measureBody (ok === true)
 * @param out    Float32Array(n*2), filled
 */
export function computeTargets(mesh, fit, body, out) {
  const c = Math.cos(fit.rotation);
  const s = Math.sin(fit.rotation);
  const tx = (gx, gy) => {
    const dx = (gx - fit.anchorX) * fit.scaleX;
    const dy = (gy - fit.anchorY) * fit.scaleY;
    return [fit.x + dx * c - dy * s, fit.y + dx * s + dy * c];
  };
  const linear = (vx, vy) => [(vx * fit.scaleX) * c - (vy * fit.scaleY) * s, (vx * fit.scaleX) * s + (vy * fit.scaleY) * c];

  // per-arm frame data
  const arm = [null, null];
  for (let ai = 0; ai < 2; ai++) {
    const a = mesh.arms[ai];
    if (!a) continue;
    const lm = ai === 0 ? body.arms.left : body.arms.right;
    const sh = ai === 0 ? body.leftShoulder : body.rightShoulder;
    const S = tx(a.S0.x, a.S0.y);
    const outward = ai === 0 ? body.u : { x: -body.u.x, y: -body.u.y }; // from body centre toward this shoulder

    // rest direction after the torso transform
    const rv = linear(a.d0.x, a.d0.y);
    const restAng = Math.atan2(rv[1], rv[0]);

    // current directions from landmarks, with a "hanging down" fallback when the arm is not visible
    const fb = Math.atan2(body.downDir.y + 0.15 * outward.y, body.downDir.x + 0.15 * outward.x);
    const elbowOk = lm.elbow.v >= 0.5 && Number.isFinite(lm.elbow.x);
    const wristOk = elbowOk && lm.wrist.v >= 0.5 && Number.isFinite(lm.wrist.x);
    const upperAng = elbowOk ? Math.atan2(lm.elbow.y - sh.y, lm.elbow.x - sh.x) : fb;
    const foreAng = wristOk ? Math.atan2(lm.wrist.y - lm.elbow.y, lm.wrist.x - lm.elbow.x) : upperAng;
    const th1 = normAngle(upperAng - restAng);
    const th2 = normAngle(foreAng - restAng);

    const scale = Math.max(1e-6, (fit.scaleX + fit.scaleY) / 2);
    const Lu = elbowOk ? Math.hypot(lm.elbow.x - sh.x, lm.elbow.y - sh.y) / scale : Infinity;
    let E = null;
    if (elbowOk && Number.isFinite(Lu)) {
      const e0 = tx(a.S0.x + a.d0.x * Lu, a.S0.y + a.d0.y * Lu);
      const dx = e0[0] - S[0];
      const dy = e0[1] - S[1];
      const c1 = Math.cos(th1);
      const s1 = Math.sin(th1);
      E = [S[0] + dx * c1 - dy * s1, S[1] + dx * s1 + dy * c1];
    }
    arm[ai] = { S, th1, th2, Lu, E, band: Number.isFinite(Lu) ? 0.14 * Lu : 1 };
  }

  for (let i = 0; i < mesh.n; i++) {
    const base = tx(mesh.rest[i * 2], mesh.rest[i * 2 + 1]);
    const ai = mesh.armIdx[i];
    const w = mesh.wArm[i];
    if (ai < 0 || w <= 0 || !arm[ai]) {
      out[i * 2] = base[0];
      out[i * 2 + 1] = base[1];
      continue;
    }
    const A = arm[ai];
    const c1 = Math.cos(A.th1);
    const s1 = Math.sin(A.th1);
    const dx = base[0] - A.S[0];
    const dy = base[1] - A.S[1];
    let px = A.S[0] + dx * c1 - dy * s1;
    let py = A.S[1] + dx * s1 + dy * c1;
    if (A.E) {
      const k = smoothstep(A.Lu - A.band, A.Lu + A.band, mesh.tAlong[i]);
      if (k > 0) {
        const dth = A.th2 - A.th1;
        const c2 = Math.cos(dth);
        const s2 = Math.sin(dth);
        const ex = px - A.E[0];
        const ey = py - A.E[1];
        const fx = A.E[0] + ex * c2 - ey * s2;
        const fy = A.E[1] + ex * s2 + ey * c2;
        px += (fx - px) * k;
        py += (fy - py) * k;
      }
    }
    out[i * 2] = base[0] + (px - base[0]) * w;
    out[i * 2 + 1] = base[1] + (py - base[1]) * w;
  }
  return out;
}

export class ClothSim {
  constructor(mesh, params = {}) {
    this.mesh = mesh;
    this.params = { ...CLOTH_DEFAULTS, ...params };
    this.x = new Float32Array(mesh.n * 2);
    this.p = new Float32Array(mesh.n * 2);
    this.shade = new Float32Array(mesh.restArea.length); // per triangle, <= 0: crease darkness
    this.vertShade = new Float32Array(mesh.n); // smoothed per vertex, used for rendering
    this._tmp = new Float32Array(mesh.n);
    this._cnt = new Float32Array(mesh.n);
    this.ready = false;
  }

  /** Jump straight to the targets (first frame, tracking regained, big discontinuities). */
  snap(targets) {
    this.x.set(targets);
    this.p.set(targets);
    this.shade.fill(0);
    this.vertShade.fill(0);
    this.ready = true;
  }

  /**
   * @param targets Float32Array(n*2) from computeTargets
   * @param fit     for scaleX / scaleY (rest lengths follow the current fit)
   * @param shoulderWidth px, the length unit for gravity and limits
   * @param dt      seconds since last step
   */
  step(targets, fit, shoulderWidth, dt) {
    const m = this.mesh;
    const P = this.params;
    if (!this.ready) return this.snap(targets);
    dt = clamp(dt, 1 / 120, 1 / 15);
    const x = this.x;
    const p = this.p;
    const n = m.n;
    const sx = fit.scaleX;
    const sy = fit.scaleY;

    // Verlet integration
    const damp = Math.exp(-P.damping * dt);
    const g = P.gravity * shoulderWidth * dt * dt;
    const vmax = P.maxStep * shoulderWidth;
    for (let i = 0; i < n; i++) {
      const i2 = i * 2;
      let vx = (x[i2] - p[i2]) * damp;
      let vy = (x[i2 + 1] - p[i2 + 1]) * damp;
      const sp = Math.hypot(vx, vy);
      if (sp > vmax) {
        vx *= vmax / sp;
        vy *= vmax / sp;
      }
      p[i2] = x[i2];
      p[i2 + 1] = x[i2 + 1];
      x[i2] += vx;
      x[i2 + 1] += vy + g;
    }

    // Edge rest lengths: mostly the length each edge has in the posed targets (so the arm skinning
    // does not fight the constraints), partly the flat-garment length (so the fabric keeps its size).
    const E = m.edges;
    const restLen = this._restLen || (this._restLen = new Float32Array(E.a.length));
    for (let e = 0; e < E.a.length; e++) {
      const a2 = E.a[e] * 2;
      const b2 = E.b[e] * 2;
      const tl = Math.hypot(targets[b2] - targets[a2], targets[b2 + 1] - targets[a2 + 1]);
      const gl = Math.hypot(E.dx[e] * sx, E.dy[e] * sy);
      restLen[e] = tl + (gl - tl) * P.restBlend;
    }

    // constraint + spring iterations
    const iters = P.iterations;
    const stiff = [P.stretch, P.shear, P.bend];
    for (let it = 0; it < iters; it++) {
      for (let e = 0; e < E.a.length; e++) {
        const a2 = E.a[e] * 2;
        const b2 = E.b[e] * 2;
        const dx = x[b2] - x[a2];
        const dy = x[b2 + 1] - x[a2 + 1];
        const len = Math.hypot(dx, dy) || 1e-6;
        const rest = restLen[e];
        const k = (0.5 * stiff[E.type[e]] * (len - rest)) / len;
        x[a2] += dx * k;
        x[a2 + 1] += dy * k;
        x[b2] -= dx * k;
        x[b2 + 1] -= dy * k;
      }
      for (let i = 0; i < n; i++) {
        const kk = 1 - Math.pow(1 - m.follow[i], 1 / iters);
        const i2 = i * 2;
        x[i2] += (targets[i2] - x[i2]) * kk;
        x[i2 + 1] += (targets[i2 + 1] - x[i2 + 1]) * kk;
      }
    }

    // keep the simulation within a leash of the targets, and recover from numerical trouble
    const maxDev = P.maxDeviation * shoulderWidth;
    let bad = false;
    for (let i = 0; i < n; i++) {
      const i2 = i * 2;
      if (!Number.isFinite(x[i2]) || !Number.isFinite(x[i2 + 1])) {
        bad = true;
        break;
      }
      const dx = x[i2] - targets[i2];
      const dy = x[i2 + 1] - targets[i2 + 1];
      const d = Math.hypot(dx, dy);
      if (d > maxDev) {
        x[i2] = targets[i2] + (dx * maxDev) / d;
        x[i2 + 1] = targets[i2 + 1] + (dy * maxDev) / d;
      }
    }
    if (bad) return this.snap(targets);

    this._updateShading(sx * sy);
  }

  _updateShading(areaScale) {
    const { tris, restArea, n } = this.mesh;
    const P = this.params;
    const x = this.x;
    const vs = this._tmp;
    const cnt = this._cnt;
    vs.fill(0);
    cnt.fill(0);
    for (let t = 0; t < restArea.length; t++) {
      const ia = tris[t * 3];
      const ib = tris[t * 3 + 1];
      const ic = tris[t * 3 + 2];
      const a = ia * 2;
      const b = ib * 2;
      const c = ic * 2;
      const cross = (x[b] - x[a]) * (x[c + 1] - x[a + 1]) - (x[b + 1] - x[a + 1]) * (x[c] - x[a]);
      const ratio = Math.abs(cross) / 2 / Math.max(1e-6, restArea[t] * areaScale);
      const squeeze = Math.max(0, 1 - ratio - P.creaseDeadzone);
      const target = -Math.min(P.creaseMax, squeeze * P.creaseGain);
      this.shade[t] += (target - this.shade[t]) * 0.4;
      for (const i of [ia, ib, ic]) {
        vs[i] += this.shade[t];
        cnt[i]++;
      }
    }
    // per-vertex average, then two smoothing passes along the structural edges (removes 1-triangle ticks)
    for (let i = 0; i < n; i++) vs[i] = cnt[i] ? vs[i] / cnt[i] : 0;
    const E = this.mesh.edges;
    const deg = this._deg || (this._deg = new Float32Array(n));
    const sum = this._sum || (this._sum = new Float32Array(n));
    for (let pass = 0; pass < 2; pass++) {
      sum.set(vs);
      deg.fill(1);
      for (let e = 0; e < E.a.length; e++) {
        if (E.type[e] !== 0) continue;
        sum[E.a[e]] += vs[E.b[e]];
        sum[E.b[e]] += vs[E.a[e]];
        deg[E.a[e]]++;
        deg[E.b[e]]++;
      }
      for (let i = 0; i < n; i++) vs[i] = sum[i] / deg[i];
    }
    this.vertShade.set(vs);
  }
}

/**
 * For each arm [wearer's left, right]: true if the garment's sleeve ends above the elbow (so the
 * forearm is bare and may be drawn in front of the garment), false if the sleeve covers it or the
 * arm is unknown. Sleeveless garments count as "short".
 */
export function shortSleeves(mesh, fit, body) {
  const scale = Math.max(1e-6, (fit.scaleX + fit.scaleY) / 2);
  const res = [true, true];
  for (let ai = 0; ai < 2; ai++) {
    const a = mesh.arms[ai];
    if (!a) continue;
    const lm = ai === 0 ? body.arms.left : body.arms.right;
    const sh = ai === 0 ? body.leftShoulder : body.rightShoulder;
    if (lm.elbow.v < 0.5 || !Number.isFinite(lm.elbow.x)) {
      res[ai] = false;
      continue;
    }
    const Lu = Math.hypot(lm.elbow.x - sh.x, lm.elbow.y - sh.y) / scale;
    res[ai] = a.maxT < Lu * 1.05;
  }
  return res;
}
