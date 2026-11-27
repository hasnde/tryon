// Garment -> deformable triangle mesh with a simple 2D skeleton ("rig").
// Pure functions (no DOM) so they can be unit-tested in Node.
//
// Bones: 0 torso, 1 left upper arm, 2 left lower arm, 3 right upper arm, 4 right lower arm.
// "Left" means the WEARER's left, which is the +x side of a front-view garment image
// (same convention as fit.js / MediaPipe).
//
// The rig is derived from the garment's silhouette only:
//  * columns outside the garment body edge are sleeve;
//  * the sleeve axis runs from the shoulder joint to the centre of the far end (cuff);
//  * a short sleeve gets one bone (follows the upper arm); a long sleeve gets two
//    (upper arm + forearm, so it can bend at the elbow).

export const BONE = Object.freeze({ TORSO: 0, L_UP: 1, L_LO: 2, R_UP: 3, R_LO: 4 });
export const NBONES = 5;
const ALPHA = 128;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const smoothstep = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

/**
 * Find sleeves from the alpha channel.
 * @returns {{L:object|null,R:object|null}} each side: {J, tip, axis(unit), length, bottomY, long}
 */
export function detectSleeves(rgba, w, h, info, fitFactor = 1.2, opts = {}) {
  const longRatio = opts.longRatio ?? 0.85; // sleeve length / body width above which a sleeve is "long"
  const out = { L: null, R: null };
  for (const side of [+1, -1]) {
    const edge = info.bodyMidX + (side * info.bodyWidth) / 2;
    const eps = 0.03 * info.bodyWidth;
    const J = { x: info.bodyMidX + (side * info.bodyWidth) / (2 * fitFactor), y: info.shoulderY };

    const pts = [];
    let bottomY = -1;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (rgba[(y * w + x) * 4 + 3] < ALPHA) continue;
        if ((x - edge) * side > eps) {
          pts.push(x, y);
          if (y > bottomY) bottomY = y;
        }
      }
    }
    if (pts.length < 40) continue; // sleeveless / nothing sticks out

    let maxD = 0;
    for (let i = 0; i < pts.length; i += 2) maxD = Math.max(maxD, Math.hypot(pts[i] - J.x, pts[i + 1] - J.y));
    // cuff centre = mean of the far 8% of the sleeve (more stable than the single farthest pixel)
    let sx = 0;
    let sy = 0;
    let n = 0;
    for (let i = 0; i < pts.length; i += 2) {
      if (Math.hypot(pts[i] - J.x, pts[i + 1] - J.y) >= 0.92 * maxD) {
        sx += pts[i];
        sy += pts[i + 1];
        n++;
      }
    }
    const tip = { x: sx / n, y: sy / n };
    const length = Math.hypot(tip.x - J.x, tip.y - J.y);
    if (length < 0.15 * info.bodyWidth) continue;
    const axis = { x: (tip.x - J.x) / length, y: (tip.y - J.y) / length };
    out[side > 0 ? 'L' : 'R'] = {
      side,
      J,
      tip,
      axis,
      length,
      bottomY,
      edge,
      long: length / info.bodyWidth >= longRatio,
      elbow: { x: J.x + (tip.x - J.x) * 0.5, y: J.y + (tip.y - J.y) * 0.5 },
    };
  }
  return out;
}

/**
 * Build the mesh.
 * @param {Uint8ClampedArray} rgba prepared (cropped) garment pixels
 * @param {object} info from analyzeGarment()
 * @param {{cells?:number, fitFactor?:number, longRatio?:number}} opts
 */
export function buildMesh(rgba, w, h, info, opts = {}) {
  const fitFactor = opts.fitFactor ?? info.defaultFitFactor ?? 1.2;
  const cells = opts.cells ?? 44; // grid cells along the longer image side
  const cell = Math.max(6, Math.ceil(Math.max(w, h) / cells));
  const nx = Math.ceil(w / cell);
  const ny = Math.ceil(h / cell);

  // 1. which grid cells touch the garment (alpha >= 16), dilated by one cell
  const used = new Uint8Array(nx * ny);
  for (let cy = 0; cy < ny; cy++) {
    for (let cx = 0; cx < nx; cx++) {
      let hit = false;
      const x1 = Math.min(w, (cx + 1) * cell);
      const y1 = Math.min(h, (cy + 1) * cell);
      for (let y = cy * cell; y < y1 && !hit; y += 2) {
        for (let x = cx * cell; x < x1; x += 2) {
          if (rgba[(y * w + x) * 4 + 3] >= 16) {
            hit = true;
            break;
          }
        }
      }
      if (hit) used[cy * nx + cx] = 1;
    }
  }
  const dil = new Uint8Array(nx * ny);
  for (let cy = 0; cy < ny; cy++) {
    for (let cx = 0; cx < nx; cx++) {
      if (!used[cy * nx + cx]) continue;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const X = cx + dx;
          const Y = cy + dy;
          if (X >= 0 && Y >= 0 && X < nx && Y < ny) dil[Y * nx + X] = 1;
        }
      }
    }
  }

  // 2. vertices + triangles
  const gw = nx + 1;
  const remap = new Int32Array(gw * (ny + 1)).fill(-1);
  const xs = [];
  const ys = [];
  const vid = (i, j) => {
    const k = j * gw + i;
    if (remap[k] < 0) {
      remap[k] = xs.length;
      xs.push(Math.min(w, i * cell));
      ys.push(Math.min(h, j * cell));
    }
    return remap[k];
  };
  const tri = [];
  for (let cy = 0; cy < ny; cy++) {
    for (let cx = 0; cx < nx; cx++) {
      if (!dil[cy * nx + cx]) continue;
      const a = vid(cx, cy);
      const b = vid(cx + 1, cy);
      const c = vid(cx, cy + 1);
      const d = vid(cx + 1, cy + 1);
      tri.push(a, b, c, b, d, c);
    }
  }
  const n = xs.length;
  const restX = Float32Array.from(xs);
  const restY = Float32Array.from(ys);
  const uv = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) {
    uv[2 * i] = restX[i] / w;
    uv[2 * i + 1] = restY[i] / h;
  }

  // 3. unique edges + adjacency (CSR)
  const edgeSet = new Set();
  const edges = [];
  const addEdge = (a, b) => {
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    const key = lo * n + hi;
    if (!edgeSet.has(key)) {
      edgeSet.add(key);
      edges.push(lo, hi);
    }
  };
  for (let t = 0; t < tri.length; t += 3) {
    addEdge(tri[t], tri[t + 1]);
    addEdge(tri[t + 1], tri[t + 2]);
    addEdge(tri[t + 2], tri[t]);
  }
  const deg = new Int32Array(n);
  for (let e = 0; e < edges.length; e += 2) {
    deg[edges[e]]++;
    deg[edges[e + 1]]++;
  }
  const adjStart = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) adjStart[i + 1] = adjStart[i] + deg[i];
  const fill = adjStart.slice(0, n);
  const adjList = new Int32Array(adjStart[n]);
  for (let e = 0; e < edges.length; e += 2) {
    adjList[fill[edges[e]]++] = edges[e + 1];
    adjList[fill[edges[e + 1]]++] = edges[e];
  }

  const restArea = new Float32Array(tri.length / 3);
  for (let t = 0, k = 0; t < tri.length; t += 3, k++) {
    const [a, b, c] = [tri[t], tri[t + 1], tri[t + 2]];
    restArea[k] = 0.5 * Math.abs((restX[b] - restX[a]) * (restY[c] - restY[a]) - (restX[c] - restX[a]) * (restY[b] - restY[a]));
  }

  // 4. rig: sleeves, bone weights, physics looseness
  const sleeves = detectSleeves(rgba, w, h, info, fitFactor, opts);
  const weights = new Float32Array(n * NBONES);
  const freq = new Float32Array(n); // spring natural frequency in Hz (lower = looser)
  const pinned = new Uint8Array(n);
  const H = Math.max(1, info.hemY - info.shoulderY);
  const margin = 0.04 * info.bodyWidth;

  for (let i = 0; i < n; i++) {
    const x = restX[i];
    const y = restY[i];
    let wUp = [0, 0]; // [left, right]
    let wLo = [0, 0];
    let armW = 0;
    let looseArm = 0;
    for (const sl of [sleeves.L, sleeves.R]) {
      if (!sl) continue;
      const outside = (x - info.bodyMidX) * sl.side - info.bodyWidth / 2; // >0 beyond the body edge
      if (outside < -margin || y > sl.bottomY + cell) continue;
      const t = clamp(((x - sl.J.x) * sl.axis.x + (y - sl.J.y) * sl.axis.y) / sl.length, 0, 1.2);
      const aw = smoothstep(0, 0.3, t) * smoothstep(-margin, 0.08 * info.bodyWidth, outside);
      if (aw <= 0) continue;
      const l = sl.long ? smoothstep(0.38, 0.62, t) : 0;
      const idx = sl.side > 0 ? 0 : 1;
      wUp[idx] = aw * (1 - l);
      wLo[idx] = aw * l;
      armW += aw;
      looseArm = Math.max(looseArm, aw * (0.3 + 0.7 * Math.min(1, t)));
    }
    armW = Math.min(1, armW);
    const o = i * NBONES;
    weights[o + BONE.TORSO] = 1 - armW;
    weights[o + BONE.L_UP] = wUp[0];
    weights[o + BONE.L_LO] = wLo[0];
    weights[o + BONE.R_UP] = wUp[1];
    weights[o + BONE.R_LO] = wLo[1];

    // Looseness: rigid near the shoulders, floppier toward hem and cuffs.
    const lam = Math.max(Math.pow(smoothstep(info.shoulderY + 0.05 * H, info.hemY, y), 1.2) * (1 - armW), looseArm);
    freq[i] = 9 - (9 - 2.8) * lam;
    pinned[i] = y < info.shoulderY + 0.06 * H && armW < 0.05 ? 1 : 0; // collar/shoulder line stays exactly on the body
  }

  return {
    n,
    width: w,
    height: h,
    cell,
    restX,
    restY,
    uv,
    tri: Uint32Array.from(tri),
    edges: Uint32Array.from(edges),
    adjStart,
    adjList,
    restArea,
    weights,
    freq,
    pinned,
    sleeves,
    fitFactor,
  };
}
