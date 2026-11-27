// True 3D garment: a front sheet and a back sheet (two surfaces joined at the side seams) wrapped around
// the body, skinned to the 3D pose, with a lagging cloth simulation, fold geometry and hand pulls.
// Pure JS (no DOM, no three.js) so the geometry can be unit-tested in Node.
//
// Coordinates ("hybrid pixel space", the same space the camera frame is in):
//   x right, y down (image pixels), z INTO the screen (so a smaller z is closer to the camera).
//   x/y come from the 2D landmarks (so the garment lines up with the video exactly); z comes from
//   MediaPipe's metric world landmarks scaled to pixels.
//
// Body frame (unit vectors, all in hybrid space):
//   s = wearer's right -> left shoulder   d = down the body   f = out of the chest (forward)
//   Facing the camera:  s = (1,0,0)  d = (0,1,0)  f = (0,0,-1).  Turn 90 degrees and f points sideways.
//
// Garment rest pose (garment image pixels, origin at the garment's neck/shoulder centre):
//   x = image x - bodyMidX, y = image y - shoulderY, z = thickness (front sheet +, back sheet -).
//   The torso cross-section is a super-ellipse across the body width; each sleeve is a tube around its axis.
//
// What this is: a parametric 3D garment built from ONE product photo. The front texture is the photo;
// the back is a plain, blurred copy of it (a photo of the front says nothing about the back).
// What it is not: a physically-based 3D cloth solver, or a scan of the real garment.

import { buildClothMesh } from './cloth.js';

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const smoothstep = (a, b, x) => {
  if (b === a) return x < a ? 0 : 1;
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const SOLID = 128;

export const G3_DEFAULTS = Object.freeze({
  cells: 46, // mesh resolution along the longest garment side
  chestDepth: 0.3, // half chest depth as a multiple of the shoulder width (before the loose-fit factor)
  superP: 2.4, // cross-section roundness: 2 = ellipse, higher = boxier
  sleeveRound: 0.92,
  followTopHz: 11, // spring frequency toward the body pose at the collar
  followHemHz: 2.6, // ... at the hem (swings more)
  damping: 0.62,
  maxDeviation: 0.3, // never farther than this many shoulder widths from the pose
  smoothing: 0.35, // neighbour smoothing of the lag offsets (keeps the cloth coherent)
  wrinkleAmp: 0.075, // fold height at full compression, in shoulder widths
  creaseGain: 5.5,
  creaseDead: 0.012,
  pullRadius: 0.2, // hand pull radius, shoulder widths
  pullLift: 0.17, // how far a pinched point lifts out of the surface, shoulder widths
});

// ---------------------------------------------------------------------------------------------
// small vector / matrix helpers (plain arrays, 3-vectors; matrices are row-major 9-arrays)
// ---------------------------------------------------------------------------------------------
const v3 = (x = 0, y = 0, z = 0) => [x, y, z];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const mul = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const norm = (a) => {
  const l = len(a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};

/** Rotation matrix taking unit vector a to unit vector b (Rodrigues). */
export function rotFromTo(a, b) {
  const c = clamp(dot(a, b), -1, 1);
  let axis = cross(a, b);
  let sn = len(axis);
  if (sn < 1e-6) {
    if (c > 0) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
    // opposite: rotate pi around any axis perpendicular to a
    axis = Math.abs(a[0]) < 0.9 ? cross(a, [1, 0, 0]) : cross(a, [0, 1, 0]);
    sn = 0;
  }
  const k = norm(axis);
  const s = sn;
  const t = 1 - c;
  const [x, y, z] = k;
  return [
    t * x * x + c, t * x * y - s * z, t * x * z + s * y,
    t * x * y + s * z, t * y * y + c, t * y * z - s * x,
    t * x * z - s * y, t * y * z + s * x, t * z * z + c,
  ];
}
const applyM = (m, p) => [
  m[0] * p[0] + m[1] * p[1] + m[2] * p[2],
  m[3] * p[0] + m[4] * p[1] + m[5] * p[2],
  m[6] * p[0] + m[7] * p[1] + m[8] * p[2],
];

// ---------------------------------------------------------------------------------------------
// textures
// ---------------------------------------------------------------------------------------------

/** Copy RGB from solid pixels into the transparent ones around them, so bilinear sampling at the edge never mixes in black. */
export function bleedColors(rgba, w, h, iterations = 4) {
  const out = new Uint8ClampedArray(rgba);
  const known = new Uint8Array(w * h);
  for (let p = 0; p < w * h; p++) known[p] = rgba[p * 4 + 3] >= 16 ? 1 : 0;
  let cur = known;
  for (let it = 0; it < iterations; it++) {
    const next = new Uint8Array(cur);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = y * w + x;
        if (cur[p]) continue;
        let r = 0, g = 0, b = 0, n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            const yy = y + dy;
            if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
            const q = yy * w + xx;
            if (!cur[q]) continue;
            r += out[q * 4];
            g += out[q * 4 + 1];
            b += out[q * 4 + 2];
            n++;
          }
        }
        if (n) {
          out[p * 4] = r / n;
          out[p * 4 + 1] = g / n;
          out[p * 4 + 2] = b / n;
          next[p] = 1;
        }
      }
    }
    cur = next;
  }
  return out;
}

/**
 * The back of the garment. A product photo only shows the front, so the back is a PLAIN version of it:
 * the garment's base colour (median of its solid pixels) with only a very soft, large-scale shading kept.
 * Logos and prints disappear instead of showing up mirrored on the back. Alpha comes from `alphaFrom`.
 */
export function makeBackTexture(colorFrom, alphaFrom, w, h, radius = 0) {
  const r = radius || Math.max(12, Math.round(Math.max(w, h) / 4));
  const wgt = new Float32Array(w * h);
  const ch = [new Float32Array(w * h), new Float32Array(w * h), new Float32Array(w * h)];
  const samples = [[], [], []];
  for (let p = 0; p < w * h; p++) {
    const a = colorFrom[p * 4 + 3] >= SOLID ? 1 : 0;
    wgt[p] = a;
    for (let c = 0; c < 3; c++) ch[c][p] = colorFrom[p * 4 + c] * a;
    if (a && p % 7 === 0) for (let c = 0; c < 3; c++) samples[c].push(colorFrom[p * 4 + c]);
  }
  const median = samples.map((v) => {
    if (!v.length) return 128;
    v.sort((x, y) => x - y);
    return v[v.length >> 1];
  });
  const blur1 = (src, horiz) => {
    const dst = new Float32Array(w * h);
    const n = horiz ? w : h;
    const m = horiz ? h : w;
    for (let j = 0; j < m; j++) {
      let acc = 0;
      const at = (i) => (horiz ? src[j * w + i] : src[i * w + j]);
      for (let i = 0; i < Math.min(n, r + 1); i++) acc += at(i);
      for (let i = 0; i < n; i++) {
        const add = i + r < n ? at(i + r) : 0;
        const rem = i - r - 1 >= 0 ? at(i - r - 1) : 0;
        if (i > 0) acc += add - rem;
        dst[horiz ? j * w + i : i * w + j] = acc;
      }
    }
    return dst;
  };
  const bw = blur1(blur1(wgt, true), false);
  const bc = ch.map((c) => blur1(blur1(c, true), false));
  const out = new Uint8ClampedArray(w * h * 4);
  for (let p = 0; p < w * h; p++) {
    const k = bw[p];
    for (let c = 0; c < 3; c++) {
      const soft = k > 1e-3 ? bc[c][p] / k : median[c];
      out[p * 4 + c] = 0.85 * median[c] + 0.15 * soft;
    }
    out[p * 4 + 3] = alphaFrom[p * 4 + 3];
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// garment geometry
// ---------------------------------------------------------------------------------------------

const superEllipse = (lat, p) => {
  const a = Math.min(1, Math.abs(lat));
  return Math.pow(Math.max(0, 1 - Math.pow(a, p)), 1 / p);
};

/** Sleeve cross-section at (x,y): half thickness and where the vertex sits across the sleeve (-1..1). */
function sleeveSection(rgba, w, h, x, y, nx, ny, maxScan) {
  const solid = (px, py) => {
    const ix = Math.round(px);
    const iy = Math.round(py);
    return ix >= 0 && iy >= 0 && ix < w && iy < h && rgba[(iy * w + ix) * 4 + 3] >= SOLID;
  };
  let x0 = x;
  let y0 = y;
  if (!solid(x0, y0)) {
    // vertex sits just outside the sleeve: step toward the sleeve a few pixels
    let found = false;
    for (let s = 1; s <= 6 && !found; s++) {
      for (const sg of [1, -1]) {
        if (solid(x + nx * s * sg, y + ny * s * sg)) {
          x0 = x + nx * s * sg;
          y0 = y + ny * s * sg;
          found = true;
          break;
        }
      }
    }
    if (!found) return { hw: 0, lat: 1 };
  }
  let a1 = 0;
  while (a1 < maxScan && solid(x0 + nx * (a1 + 1), y0 + ny * (a1 + 1))) a1++;
  let a2 = 0;
  while (a2 < maxScan && solid(x0 - nx * (a2 + 1), y0 - ny * (a2 + 1))) a2++;
  const hw = (a1 + a2) / 2 + 0.5;
  // offset of the vertex from the sleeve centre line, measured from the (possibly shifted) solid point
  const centreShift = (a1 - a2) / 2;
  const off = Math.hypot(x - x0, y - y0) * Math.sign((x - x0) * nx + (y - y0) * ny || 1);
  return { hw, lat: clamp((off - centreShift) / hw, -1, 1) };
}

/**
 * Build the 3D garment from the prepared textures.
 * @param front  RGBA of the front texture (neck opening transparent), w x h
 * @param union  RGBA whose alpha is the silhouette of BOTH sheets (front + inside-back panel + rising back collar)
 * @param info   garment info (shifted to the padded texture): bodyWidth, bodyMidX, shoulderY, hemY, bbox, defaultFitFactor
 */
export function buildGarment3D(front, union, w, h, info, opts = {}) {
  const o = { ...G3_DEFAULTS, ...opts };
  const mesh = buildClothMesh(union, w, h, info, { cells: o.cells });
  const n = mesh.n;
  const midX = info.bodyMidX;
  const halfBody = info.bodyWidth / 2;
  const shY = info.shoulderY;
  const top = info.bbox.y;
  const hem = info.hemY ?? h - 1;
  const span = Math.max(1, hem - shY);

  const gx = new Float32Array(n);
  const gy = new Float32Array(n);
  const torsoN = new Float32Array(n); // torso half thickness in units of "chest half depth" (0..1)
  const sleeveD = new Float32Array(n); // sleeve half thickness in garment pixels
  const hemT = new Float32Array(n); // 0 at the shoulder line .. 1 at the hem
  for (let i = 0; i < n; i++) {
    const x = mesh.rest[i * 2];
    const y = mesh.rest[i * 2 + 1];
    gx[i] = x - midX;
    gy[i] = y - shY;
    hemT[i] = clamp((y - shY) / span, 0, 1);
    const lat = (x - midX) / halfBody;
    // thickness fades toward the shoulder seam (front and back sheets meet over the shoulder)
    const rowT = clamp((y - top) / Math.max(1, shY + 0.1 * span - top), 0, 1);
    const prof = 0.22 + 0.78 * smoothstep(0, 1, rowT);
    // the belly is a bit fuller than the hem
    const belly = 1 + 0.08 * Math.sin(Math.PI * clamp(hemT[i], 0, 1));
    torsoN[i] = prof * belly * superEllipse(lat, o.superP);

    const ai = mesh.armIdx[i];
    if (ai >= 0 && mesh.wArm[i] > 0) {
      const arm = mesh.arms[ai];
      const nx = -arm.d0.y;
      const ny = arm.d0.x;
      const sec = sleeveSection(union, w, h, x, y, nx, ny, 0.6 * info.bodyWidth);
      sleeveD[i] = o.sleeveRound * sec.hw * superEllipse(sec.lat, 2.2);
    }
  }

  // side-seam / neighbour adjacency (stretch edges) for smoothing and creases
  const ea = mesh.edges.a;
  const eb = mesh.edges.b;
  const et = mesh.edges.type;
  const deg = new Uint16Array(n);
  let ne = 0;
  for (let e = 0; e < ea.length; e++) {
    if (et[e] !== 0) continue;
    deg[ea[e]]++;
    deg[eb[e]]++;
    ne++;
  }
  const nbStart = new Uint32Array(n + 1);
  for (let i = 0; i < n; i++) nbStart[i + 1] = nbStart[i] + deg[i];
  const nbList = new Uint32Array(nbStart[n]);
  const fill = new Uint32Array(n);
  const sEdgeA = new Uint32Array(ne);
  const sEdgeB = new Uint32Array(ne);
  const sEdgeL = new Float32Array(ne); // rest length in garment pixels
  let k = 0;
  for (let e = 0; e < ea.length; e++) {
    if (et[e] !== 0) continue;
    const a = ea[e];
    const b = eb[e];
    nbList[nbStart[a] + fill[a]++] = b;
    nbList[nbStart[b] + fill[b]++] = a;
    sEdgeA[k] = a;
    sEdgeB[k] = b;
    sEdgeL[k] = Math.hypot(mesh.edges.dx[e], mesh.edges.dy[e]);
    k++;
  }

  // triangles: front sheet uses indices 0..n-1, back sheet n..2n-1. Winding is chosen so the OUTER face of
  // each sheet is its front face (three.js convention, y up): the front sheet is reversed.
  const nt = mesh.tris.length / 3;
  const index = new Uint32Array(nt * 6);
  for (let t = 0; t < nt; t++) {
    const a = mesh.tris[t * 3];
    const b = mesh.tris[t * 3 + 1];
    const c = mesh.tris[t * 3 + 2];
    index[t * 6] = a;
    index[t * 6 + 1] = c;
    index[t * 6 + 2] = b;
    index[t * 6 + 3] = n + a;
    index[t * 6 + 4] = n + b;
    index[t * 6 + 5] = n + c;
  }
  const uv = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    const u = mesh.rest[i * 2] / w;
    const v = mesh.rest[i * 2 + 1] / h;
    uv[i * 2] = u;
    uv[i * 2 + 1] = v;
    uv[(n + i) * 2] = u;
    uv[(n + i) * 2 + 1] = v;
  }

  return {
    w, h, n, mesh, info, opts: o,
    gx, gy, torsoN, sleeveD, hemT,
    nbStart, nbList, sEdgeA, sEdgeB, sEdgeL,
    index, uv,
    front, union,
  };
}

/** Half chest depth in garment pixels for a given fit factor. */
export const chestHalfDepth = (g, fitFactor) => (g.opts.chestDepth * g.info.bodyWidth) / Math.max(0.5, fitFactor);

/** Rest-pose 3D positions (garment pixels, origin at the neck/shoulder centre). Returns {mid, front, back}. */
export function restPositions(g, fitFactor) {
  const n = g.n;
  const b0 = chestHalfDepth(g, fitFactor);
  const mid = new Float32Array(n * 3);
  const front = new Float32Array(n * 3);
  const back = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const w = g.mesh.wArm[i];
    const dt = (1 - w) * g.torsoN[i] * b0 + w * g.sleeveD[i];
    mid[i * 3] = front[i * 3] = back[i * 3] = g.gx[i];
    mid[i * 3 + 1] = front[i * 3 + 1] = back[i * 3 + 1] = g.gy[i];
    mid[i * 3 + 2] = 0;
    front[i * 3 + 2] = dt;
    back[i * 3 + 2] = -0.92 * dt; // the back is a little flatter
  }
  return { mid, front, back };
}

// ---------------------------------------------------------------------------------------------
// pose -> 3D body frame and joints
// ---------------------------------------------------------------------------------------------
const DEG = Math.PI / 180;

/**
 * Dead zone + clamp for the torso yaw (radians, 0 = facing the camera, +-pi = facing away). Depth from a
 * single camera is noisy, so small yaw is ignored and extreme yaw (where left/right get confused) is capped.
 */
export function effectiveYaw3D(psi, deadzoneDeg = 9, maxDeg = 82) {
  const away = Math.abs(psi) > Math.PI / 2;
  const base = away ? (psi > 0 ? Math.PI : -Math.PI) : 0;
  const delta = psi - base;
  const mag = clamp(Math.max(0, Math.abs(delta) - deadzoneDeg * DEG), 0, maxDeg * DEG);
  return { yaw: base + Math.sign(delta) * mag, away };
}

/**
 * Build the 3D body frame and joints from the 2D landmarks (pixels) and the yaw angle.
 *
 * @param body   measureBody() result (ok)
 * @param lm     smoothed landmarks (normalized)
 * @param world  smoothed world landmarks, or null
 * @param psi    signed torso yaw in radians: 0 = facing the camera, +-pi = facing away
 */
export function computePose3D(body, lm, world, psi, frame, params = {}) {
  const { width: Wf, height: Hf } = frame;
  const th = body.rotation;
  const cy = Math.cos(psi);
  const sy = Math.sin(psi);
  const ct = Math.cos(th);
  const st = Math.sin(th);
  const s = [cy * ct, cy * st, sy];
  const d = [-st, ct, 0];
  const up = [st, -ct, 0];
  const f = cross(s, up);

  const Wpx = body.frontalWidth ?? body.shoulderWidth / Math.max(0.45, Math.abs(cy));
  let worldW = 0.38;
  if (world?.[11] && world?.[12]) {
    worldW = Math.hypot(world[11].x - world[12].x, world[11].y - world[12].y, world[11].z - world[12].z);
    if (!(worldW > 0.15 && worldW < 0.8)) worldW = 0.38;
  }
  const pxPerM = Wpx / worldW;

  const anchor = [
    body.shoulderMid.x + body.u.x * (params.xOffset || 0) * body.shoulderWidth + body.downDir.x * (params.yOffset || 0) * body.torsoLength,
    body.shoulderMid.y + body.u.y * (params.xOffset || 0) * body.shoulderWidth + body.downDir.y * (params.yOffset || 0) * body.torsoLength,
    0,
  ];

  const wz = (i) => (world?.[i] && (world[i].visibility ?? 1) > 0.3 ? world[i].z : null);
  const px = (i) => [lm[i].x * Wf, lm[i].y * Hf];
  const joint = (si, ei, wi) => {
    const S2 = px(si);
    const E2 = px(ei);
    const W2 = px(wi);
    const vis = (i) => (lm[i]?.visibility ?? 0) >= 0.35;
    const eOk = vis(ei) && Number.isFinite(E2[0]);
    const wOk = eOk && vis(wi) && Number.isFinite(W2[0]);
    const zS = wz(si);
    const zRel = (i, ref) => {
      const a = wz(i);
      if (a == null || ref == null) return 0;
      return (a - ref) * pxPerM;
    };
    const zS3 = zS == null || wz(11) == null || wz(12) == null ? 0 : (zS - (wz(11) + wz(12)) / 2) * pxPerM;
    const S = [S2[0], S2[1], zS3];
    const lim = (dx, dy, dz) => clamp(dz, -0.85 * Math.hypot(dx, dy) - 4, 0.85 * Math.hypot(dx, dy) + 4);
    let E = null;
    let Wr = null;
    if (eOk) {
      const dx = E2[0] - S2[0];
      const dy = E2[1] - S2[1];
      E = [E2[0], E2[1], S[2] + lim(dx, dy, zRel(ei, zS))];
      if (wOk) {
        const ex = W2[0] - E2[0];
        const ey = W2[1] - E2[1];
        Wr = [W2[0], W2[1], E[2] + lim(ex, ey, zRel(wi, wz(ei)))];
      }
    }
    return { S, E, W: Wr };
  };
  const joints = { left: joint(11, 13, 15), right: joint(12, 14, 16) };

  // pinch points of the hands (thumb + index), for cloth pulling
  const hands = [];
  for (const [wi, ii, ti, side] of [[15, 19, 21, 'left'], [16, 20, 22, 'right']]) {
    const vis = (i) => (lm[i]?.visibility ?? 0) >= 0.35;
    if (!(vis(wi) && vis(ii) && vis(ti))) continue;
    const W2 = px(wi);
    const I2 = px(ii);
    const T2 = px(ti);
    const handLen = Math.hypot(I2[0] - W2[0], I2[1] - W2[1]);
    const gap = Math.hypot(I2[0] - T2[0], I2[1] - T2[1]);
    if (handLen < 0.04 * Wpx) continue;
    const pinch = gap < 0.42 * handLen;
    const zS = wz(wi);
    const zHand = zS == null || wz(11) == null || wz(12) == null ? 0 : (zS - (wz(11) + wz(12)) / 2) * pxPerM;
    hands.push({ side, pinch, ratio: gap / handLen, p: [(I2[0] + T2[0]) / 2, (I2[1] + T2[1]) / 2, zHand] });
  }

  return { s, d, up, f, anchor, Wpx, pxPerM, joints, hands, shoulderWidth: body.shoulderWidth, torsoLength: body.torsoLength };
}

// ---------------------------------------------------------------------------------------------
// skinning
// ---------------------------------------------------------------------------------------------

/** Per-arm rig for this frame: pivot, rotations. */
function buildRigs(g, pose, k) {
  const { s, d, f, anchor } = pose;
  const toWorld = (x, y, z) => [
    anchor[0] + k * (s[0] * x + d[0] * y + f[0] * z),
    anchor[1] + k * (s[1] * x + d[1] * y + f[1] * z),
    anchor[2] + k * (s[2] * x + d[2] * y + f[2] * z),
  ];
  const rigs = [null, null];
  for (let ai = 0; ai < 2; ai++) {
    const a = g.mesh.arms[ai];
    if (!a) continue;
    const jt = ai === 0 ? pose.joints.left : pose.joints.right;
    const outward = ai === 0 ? s : mul(s, -1);
    const S = toWorld(a.S0.x - g.info.bodyMidX, a.S0.y - g.info.shoulderY, 0);
    const D0 = norm([
      s[0] * a.d0.x + d[0] * a.d0.y,
      s[1] * a.d0.x + d[1] * a.d0.y,
      s[2] * a.d0.x + d[2] * a.d0.y,
    ]);
    let U;
    let Lupper = Infinity;
    if (jt.E) {
      const ev = sub(jt.E, jt.S);
      Lupper = len(ev);
      U = norm(ev);
    } else {
      U = norm(add(d, mul(outward, 0.15))); // arm not visible: let it hang
    }
    const R1 = rotFromTo(D0, U);
    let E = null;
    let R2 = null;
    if (jt.E) {
      E = add(S, mul(U, Lupper));
      const F = jt.W ? norm(sub(jt.W, jt.E)) : U;
      R2 = rotFromTo(U, F);
    }
    // how far the upper arm is raised: 0 hanging down, 1 horizontal (and beyond). Drives the shoulder lift.
    const raise = smoothstep(0.15, 1.0, 1 - dot(U, d));
    rigs[ai] = { S, R1, raise, up: mul(d, -1), E, R2, Lu: Number.isFinite(Lupper) ? Lupper / k : Infinity, band: Number.isFinite(Lupper) ? 0.3 * (Lupper / k) : 1 };
  }
  return { rigs, toWorld };
}

/**
 * Skin rest positions (mid, front, back) to hybrid pixel space.
 * @param rest {mid, front, back} from restPositions
 * @param k    pixels per garment pixel
 */
export function skinGarment(g, rest, pose, k, out) {
  const { rigs, toWorld } = buildRigs(g, pose, k);
  const n = g.n;
  const fn = (src, dst) => {
    for (let i = 0; i < n; i++) {
      const base = toWorld(src[i * 3], src[i * 3 + 1], src[i * 3 + 2]);
      const ai = g.mesh.armIdx[i];
      const w = g.mesh.wArm[i];
      let p = base;
      const R = ai >= 0 && w > 0 ? rigs[ai] : null;
      if (R) {
        const rel = sub(base, R.S);
        let p1 = add(R.S, applyM(R.R1, rel));
        if (R.E && R.R2) {
          const kk = smoothstep(R.Lu - R.band, R.Lu + R.band, g.mesh.tAlong[i]);
          if (kk > 0) {
            const p2 = add(R.E, applyM(R.R2, sub(p1, R.E)));
            p1 = add(p1, mul(sub(p2, p1), kk));
          }
        }
        // torso follow weight of this arm, so the weight never drops below what the neighbouring torso cloth gets
        // (otherwise the ramped seam vertices lag behind the torso and a gap opens at the shoulder)
        const dS = Math.hypot(base[0] - R.S[0], base[1] - R.S[1], base[2] - R.S[2]);
        const qf = 0.8 * (1 - smoothstep(0, 0.6 * g.info.bodyWidth * k, dS)) * (1 - smoothstep(0.12, 0.6, g.hemT[i]));
        p = add(base, mul(sub(p1, base), Math.max(w, qf)));
      } else {
        // SHOULDER FOLLOW: cloth of the upper torso near a shoulder follows part of that arm's rotation, so a raised
        // arm drags the yoke and the armpit side of the shirt with it instead of leaving the torso flat while only
        // the sleeve tube moves.
        let best = null;
        let bd = Infinity;
        for (const r of rigs) {
          if (!r) continue;
          const dd = Math.hypot(base[0] - r.S[0], base[1] - r.S[1], base[2] - r.S[2]);
          if (dd < bd) {
            bd = dd;
            best = r;
          }
        }
        if (best) {
          const rad = 0.6 * g.info.bodyWidth * k;
          const q = 0.8 * (1 - smoothstep(0, rad, bd)) * (1 - smoothstep(0.12, 0.6, g.hemT[i]));
          if (q > 1e-3) {
            const p1 = add(best.S, applyM(best.R1, sub(base, best.S)));
            p = add(base, mul(sub(p1, base), q));
          }
        }
      }
      // SHOULDER LIFT: a raised arm pulls the shoulder seam up (the whole yoke rides up the body). Applied to torso
      // AND sleeve vertices with the same falloff, so the shoulder-sleeve junction stays continuous.
      let near = null;
      let nd = Infinity;
      for (const r of rigs) {
        if (!r) continue;
        const dd = Math.hypot(base[0] - r.S[0], base[1] - r.S[1], base[2] - r.S[2]);
        if (dd < nd) {
          nd = dd;
          near = r;
        }
      }
      if (near && near.raise > 1e-3) {
        const radL = 0.55 * g.info.bodyWidth * k;
        const ql = (1 - smoothstep(0, radL, nd)) * (1 - smoothstep(0.1, 0.5, g.hemT[i]));
        if (ql > 1e-3) p = add(p, mul(near.up, 0.11 * g.info.bodyWidth * k * near.raise * ql));
      }
      dst[i * 3] = p[0];
      dst[i * 3 + 1] = p[1];
      dst[i * 3 + 2] = p[2];
    }
  };
  fn(rest.mid, out.mid);
  fn(rest.front, out.front);
  fn(rest.back, out.back);
  return out;
}

// ---------------------------------------------------------------------------------------------
// the live garment: skinned targets + lagging cloth + folds + hand pulls
// ---------------------------------------------------------------------------------------------
export class Garment3D {
  constructor(g) {
    this.g = g;
    const n = g.n;
    this.n = n;
    this.rest = null;
    this.restFit = NaN;
    this.tgt = { mid: new Float32Array(n * 3), front: new Float32Array(n * 3), back: new Float32Array(n * 3) };
    this.q = new Float32Array(n * 3); // simulated mid surface
    this.v = new Float32Array(n * 3);
    this.off = new Float32Array(n * 3);
    this.tmp = new Float32Array(n * 3);
    this.crease = new Float32Array(n);
    this.pos = new Float32Array(2 * n * 3); // front sheet then back sheet, hybrid pixel space
    this.live = false;
    this.pullAmt = new Float32Array(n);
    this.tm2 = new Float32Array(n * 3);
    this.restEdge = null;
    this.pulling = false;
    this.grab = { left: null, right: null }; // cloth currently held between two fingers
  }

  reset() {
    this.live = false;
  }

  /**
   * @param pose  computePose3D() result
   * @param opts  {fitFactor, scaleMul, physics, pull, dt}
   */
  update(pose, opts) {
    const g = this.g;
    const o = g.opts;
    const n = this.n;
    const fit = (opts.fitFactor ?? g.info.defaultFitFactor ?? 1.2) * (opts.scaleMul ?? 1);
    if (!this.rest || Math.abs(fit - this.restFit) > 1e-4) {
      this.rest = restPositions(g, fit);
      this.restFit = fit;
    }
    // pixels per garment pixel: the garment BODY width spans fitFactor shoulder widths
    const k = (fit * pose.Wpx) / g.info.bodyWidth;
    this.k = k;
    skinGarment(g, this.rest, pose, k, this.tgt);

    // ---- hand pull (pinch the cloth and pull it): modifies the target the cloth follows ----
    this.pulling = false;
    this.pullAmt.fill(0);
    this.tm2.set(this.tgt.mid);
    if (opts.pull) this._applyPull(pose, clamp(opts.dt ?? 1 / 30, 1 / 120, 1 / 10));
    else this.grab.left = this.grab.right = null;

    const { front: tf, back: tb } = this.tgt;
    const tm = this.tm2;
    const q = this.q;
    const v = this.v;
    const dt = clamp(opts.dt ?? 1 / 30, 1 / 120, 1 / 15);

    if (!this.live || !opts.physics) {
      q.set(tm);
      v.fill(0);
      this.off.fill(0);
      this.live = true;
    } else {
      const maxDev = o.maxDeviation * pose.Wpx;
      const gdir = pose.d;
      for (let i = 0; i < n; i++) {
        const hz = o.followTopHz + (o.followHemHz - o.followTopHz) * Math.pow(g.hemT[i], 0.75);
        const w0 = 2 * Math.PI * hz;
        // sleeve ends follow a little more softly than the shoulder
        const wArm = g.mesh.wArm[i];
        const w1 = w0 * (1 - 0.45 * wArm * smoothstep(0, 1.5 * g.info.bodyWidth * 0.5, g.mesh.tAlong[i]));
        // implicit Euler: stays stable at any frame time (a stiff collar spring at 30 fps is not stable explicitly)
        const den = 1 + 2 * o.damping * w1 * dt + w1 * w1 * dt * dt;
        for (let c = 0; c < 3; c++) {
          const j = i * 3 + c;
          const vn = (v[j] + dt * ((tm[j] - q[j]) * w1 * w1 + gdir[c] * 0.35 * pose.Wpx)) / den;
          v[j] = Number.isFinite(vn) ? vn : 0;
          q[j] += v[j] * dt;
          if (!Number.isFinite(q[j])) q[j] = tm[j];
        }
      }
      // neighbour smoothing of the offsets from the pose keeps neighbouring cloth moving together
      const off = this.off;
      const tmp = this.tmp;
      for (let i = 0; i < n * 3; i++) off[i] = q[i] - tm[i];
      for (let it = 0; it < 2; it++) {
        for (let i = 0; i < n; i++) {
          const a = g.nbStart[i];
          const b = g.nbStart[i + 1];
          if (b === a) {
            tmp[i * 3] = off[i * 3];
            tmp[i * 3 + 1] = off[i * 3 + 1];
            tmp[i * 3 + 2] = off[i * 3 + 2];
            continue;
          }
          let sx = 0, sy = 0, sz = 0;
          for (let e = a; e < b; e++) {
            const j = g.nbList[e] * 3;
            sx += off[j];
            sy += off[j + 1];
            sz += off[j + 2];
          }
          const m = b - a;
          const l = o.smoothing;
          tmp[i * 3] = off[i * 3] + l * (sx / m - off[i * 3]);
          tmp[i * 3 + 1] = off[i * 3 + 1] + l * (sy / m - off[i * 3 + 1]);
          tmp[i * 3 + 2] = off[i * 3 + 2] + l * (sz / m - off[i * 3 + 2]);
        }
        off.set(tmp);
      }
      for (let i = 0; i < n; i++) {
        let ox = off[i * 3];
        let oy = off[i * 3 + 1];
        let oz = off[i * 3 + 2];
        const l = Math.hypot(ox, oy, oz);
        if (l > maxDev) {
          const c = maxDev / l;
          ox *= c;
          oy *= c;
          oz *= c;
        }
        q[i * 3] = tm[i * 3] + ox;
        q[i * 3 + 1] = tm[i * 3 + 1] + oy;
        q[i * 3 + 2] = tm[i * 3 + 2] + oz;
      }
    }

    // ---- folds: edges that got shorter than in the flat garment ----
    this._creases(k, pose);

    // ---- final sheets: mid surface + thickness offset (+ fold geometry) ----
    const pos = this.pos;
    const amp = o.wrinkleAmp * pose.Wpx;
    for (let i = 0; i < n; i++) {
      // thickness offsets of the skinned target (front/back relative to the mid surface)
      const tm0 = this.tgt.mid;
      const fx = tf[i * 3] - tm0[i * 3];
      const fy = tf[i * 3 + 1] - tm0[i * 3 + 1];
      const fz = tf[i * 3 + 2] - tm0[i * 3 + 2];
      const bx = tb[i * 3] - tm0[i * 3];
      const by = tb[i * 3 + 1] - tm0[i * 3 + 1];
      const bz = tb[i * 3 + 2] - tm0[i * 3 + 2];
      let wx = 0, wy = 0, wz = 0;
      const c = this.crease[i];
      if (c > 0.001 && opts.physics) {
        // ridges across the direction the fabric is compressed (along the sleeve, down the torso)
        const sl = g.mesh.wArm[i] > 0.5;
        const phase = sl ? g.mesh.tAlong[i] / (0.2 * g.info.bodyWidth) : g.gy[i] / (0.17 * g.info.bodyWidth) + 0.9 * Math.sin(g.gx[i] / (0.3 * g.info.bodyWidth));
        const ridge = Math.sin(phase * 2 * Math.PI) * c * amp;
        const nl = Math.hypot(fx, fy, fz) || 1;
        wx = (fx / nl) * ridge;
        wy = (fy / nl) * ridge;
        wz = (fz / nl) * ridge;
      }
      pos[i * 3] = q[i * 3] + fx + wx;
      pos[i * 3 + 1] = q[i * 3 + 1] + fy + wy;
      pos[i * 3 + 2] = q[i * 3 + 2] + fz + wz;
      const j = (n + i) * 3;
      pos[j] = q[i * 3] + bx + wx;
      pos[j + 1] = q[i * 3 + 1] + by + wy;
      pos[j + 2] = q[i * 3 + 2] + bz + wz;
    }
    return this.pos;
  }

  _creases(k, pose) {
    const g = this.g;
    const o = g.opts;
    const n = this.n;
    const q = this.q;
    const acc = this.crease;
    const cnt = new Uint8Array(n);
    acc.fill(0);
    const ne = g.sEdgeA.length;
    for (let e = 0; e < ne; e++) {
      const a = g.sEdgeA[e];
      const b = g.sEdgeB[e];
      const L = g.sEdgeL[e] * k;
      if (L < 1e-3) continue;
      const dd = Math.hypot(q[a * 3] - q[b * 3], q[a * 3 + 1] - q[b * 3 + 1], q[a * 3 + 2] - q[b * 3 + 2]);
      const c = Math.max(0, 1 - dd / L - o.creaseDead);
      acc[a] += c;
      acc[b] += c;
      cnt[a]++;
      cnt[b]++;
    }
    for (let i = 0; i < n; i++) acc[i] = cnt[i] ? clamp((acc[i] / cnt[i]) * o.creaseGain, 0, 1) : 0;
    // smooth over neighbours so folds read as soft creases rather than per-vertex noise
    const tmp = new Float32Array(n);
    for (let it = 0; it < 2; it++) {
      for (let i = 0; i < n; i++) {
        const a = g.nbStart[i];
        const b = g.nbStart[i + 1];
        let s = acc[i];
        for (let e = a; e < b; e++) s += acc[g.nbList[e]];
        tmp[i] = s / (b - a + 1);
      }
      acc.set(tmp);
    }
    // pulled cloth wrinkles around the pinch
    if (this.pulling) for (let i = 0; i < n; i++) acc[i] = clamp(acc[i] + 0.9 * this.pullAmt[i], 0, 1);
  }

  /**
   * Pinch-and-pull. Two fingers closing on the cloth GRAB the nearest piece of it; while they stay closed the cloth
   * follows the hand wherever it goes (the cloth stretches into a tent around the fingers), and when they open it is
   * released and springs back through the cloth physics. Hysteresis (close < 0.42, open > 0.62 of the hand length)
   * keeps a noisy fingertip reading from dropping the grab.
   */
  _applyPull(pose, dt) {
    const g = this.g;
    const o = g.opts;
    const n = this.n;
    const tm = this.tm2;
    const R = o.pullRadius * pose.Wpx;
    const f = pose.f;
    const lift = o.pullLift * pose.Wpx;
    const maxPull = 1.1 * pose.Wpx;
    for (const side of ['left', 'right']) {
      const h = pose.hands.find((q) => q.side === side);
      let gr = this.grab[side];
      if (h) {
        const ratio = h.ratio ?? (h.pinch ? 0.2 : 1);
        const closed = gr && !gr.releasing ? ratio < 0.62 : ratio < 0.42;
        if (closed && !gr) {
          let best = -1;
          let bd = Infinity;
          for (let i = 0; i < n; i++) {
            const dx = this.tgt.front[i * 3] - h.p[0];
            const dy = this.tgt.front[i * 3 + 1] - h.p[1];
            const d2 = dx * dx + dy * dy;
            if (d2 < bd) {
              bd = d2;
              best = i;
            }
          }
          if (best >= 0 && Math.sqrt(bd) <= R * 1.4) gr = this.grab[side] = { idx: best, str: 0, hp: [h.p[0], h.p[1]], releasing: false };
        } else if (!closed && gr) gr.releasing = true;
      } else if (gr) gr.releasing = true;
      if (!gr) continue;
      if (h && !gr.releasing) {
        gr.hp[0] += (h.p[0] - gr.hp[0]) * 0.55;
        gr.hp[1] += (h.p[1] - gr.hp[1]) * 0.55;
      }
      gr.str += ((gr.releasing ? 0 : 1) - gr.str) * Math.min(1, dt * (gr.releasing ? 9 : 14));
      if (gr.releasing && gr.str < 0.02) {
        this.grab[side] = null;
        continue;
      }
      const best = gr.idx;
      const cx = this.tgt.mid[best * 3];
      const cy = this.tgt.mid[best * 3 + 1];
      const cz = this.tgt.mid[best * 3 + 2];
      let hx = gr.hp[0] - this.tgt.front[best * 3];
      let hy = gr.hp[1] - this.tgt.front[best * 3 + 1];
      const hl = Math.hypot(hx, hy);
      if (hl > maxPull) {
        hx *= maxPull / hl;
        hy *= maxPull / hl;
      }
      const Rg = R * 1.9;
      for (let i = 0; i < n; i++) {
        const dist = Math.hypot(this.tgt.mid[i * 3] - cx, this.tgt.mid[i * 3 + 1] - cy, this.tgt.mid[i * 3 + 2] - cz);
        if (dist > Rg) continue;
        const w = Math.pow(1 - dist / Rg, 2) * gr.str;
        tm[i * 3] += hx * w + f[0] * lift * w;
        tm[i * 3 + 1] += hy * w + f[1] * lift * w;
        tm[i * 3 + 2] += f[2] * lift * w;
        this.pullAmt[i] = Math.max(this.pullAmt[i], w);
      }
      this.pulling = true;
    }
  }
}
