// Pure helpers for working with the segmentation mask and body zones (no DOM => unit-testable).

export const CLASS = Object.freeze({ BACKGROUND: 0, HAIR: 1, BODY_SKIN: 2, FACE_SKIN: 3, CLOTHES: 4, OTHERS: 5 });

/** Nearest-neighbour resample of a category mask to a small working size. */
export function downsampleCategories(src, sw, sh, dw, dh) {
  const out = new Uint8Array(dw * dh);
  for (let y = 0; y < dh; y++) {
    const sy = Math.min(sh - 1, Math.floor(((y + 0.5) * sh) / dh));
    for (let x = 0; x < dw; x++) {
      const sx = Math.min(sw - 1, Math.floor(((x + 0.5) * sw) / dw));
      out[y * dw + x] = src[sy * sw + sx];
    }
  }
  return out;
}

/** 255 where the category is in `classes`, else 0. */
export function classAlpha(cat, classes) {
  const set = new Uint8Array(256);
  for (const c of classes) set[c] = 1;
  const out = new Uint8Array(cat.length);
  for (let i = 0; i < cat.length; i++) if (set[cat[i]]) out[i] = 255;
  return out;
}

/** Box dilation by radius r (separable, O(n)). */
export function dilate(mask, w, h, r) {
  if (r <= 0) return Uint8Array.from(mask);
  const tmp = new Uint8Array(w * h);
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    let last = -1e9;
    // forward pass: distance to the previous set pixel
    const row = y * w;
    const dist = new Int32Array(w).fill(1e9);
    for (let x = 0; x < w; x++) {
      if (mask[row + x]) last = x;
      dist[x] = x - last;
    }
    last = 1e9;
    for (let x = w - 1; x >= 0; x--) {
      if (mask[row + x]) last = x;
      dist[x] = Math.min(dist[x], last - x);
      tmp[row + x] = dist[x] <= r ? 255 : 0;
    }
  }
  for (let x = 0; x < w; x++) {
    let last = -1e9;
    const dist = new Int32Array(h).fill(1e9);
    for (let y = 0; y < h; y++) {
      if (tmp[y * w + x]) last = y;
      dist[y] = y - last;
    }
    last = 1e9;
    for (let y = h - 1; y >= 0; y--) {
      if (tmp[y * w + x]) last = y;
      dist[y] = Math.min(dist[y], last - y);
      out[y * w + x] = dist[y] <= r ? 255 : 0;
    }
  }
  return out;
}

/** Box erosion by radius r. */
/**
 * 3x3 box blur of a 0/255 class mask. The segmenter's mask is binary on a coarse grid, so stretching it up
 * gives square stair-steps; softening it first makes the contour a smooth diagonal that the steep alpha curve
 * (#crispAlpha) can then cut cleanly. Thin parts (fingers, >= 2 cells wide) keep a peak above 0.5.
 */
export function smoothMask(mask, w, h) {
  const tmp = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      tmp[i] = (mask[x > 0 ? i - 1 : i] + mask[i] + mask[x < w - 1 ? i + 1 : i]) / 3;
    }
  }
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      out[i] = Math.round((tmp[y > 0 ? i - w : i] + tmp[i] + tmp[y < h - 1 ? i + w : i]) / 3);
    }
  }
  return out;
}

export function erode(mask, w, h, r) {
  const inv = new Uint8Array(mask.length);
  for (let i = 0; i < mask.length; i++) inv[i] = mask[i] ? 0 : 255;
  const grown = dilate(inv, w, h, r);
  const out = new Uint8Array(mask.length);
  for (let i = 0; i < mask.length; i++) out[i] = grown[i] ? 0 : 255;
  return out;
}

/** Bounding box {x0,y0,x1,y1} (x1/y1 exclusive) of non-zero pixels, or null if empty. */
export function maskBounds(mask, w, h) {
  let x0 = w;
  let y0 = h;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!mask[y * w + x]) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  return x1 < 0 ? null : { x0, y0, x1: x1 + 1, y1: y1 + 1 };
}

export const invert = (mask) => {
  const out = new Uint8Array(mask.length);
  for (let i = 0; i < mask.length; i++) out[i] = mask[i] ? 0 : 255;
  return out;
};

/** Pixels that are certainly background: not person, and not within `margin` px of the person. */
export function safeBackground(cat, w, h, margin = 3) {
  const person = classAlpha(cat, [1, 2, 3, 4, 5]);
  return invert(dilate(person, w, h, margin));
}

/** Per-channel median colour (RGB) of RGBA pixels where mask != 0, sampled with a stride. Null if too few. */
export function medianColor(rgba, mask, minCount = 12, stride = 1) {
  const rs = [];
  const gs = [];
  const bs = [];
  for (let i = 0; i < mask.length; i += stride) {
    if (!mask[i]) continue;
    rs.push(rgba[i * 4]);
    gs.push(rgba[i * 4 + 1]);
    bs.push(rgba[i * 4 + 2]);
  }
  if (rs.length < minCount) return null;
  const med = (a) => {
    a.sort((x, y) => x - y);
    return a[a.length >> 1];
  };
  return [med(rs), med(gs), med(bs)];
}

/** Mean luma (0..1) of RGBA pixels where mask != 0; null if none. */
export function meanLuma(rgba, mask) {
  let sum = 0;
  let n = 0;
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    sum += (0.2126 * rgba[i * 4] + 0.7152 * rgba[i * 4 + 1] + 0.0722 * rgba[i * 4 + 2]) / 255;
    n++;
  }
  return n ? sum / n : null;
}

/**
 * Fill unknown pixels (known[i] == 0) by repeatedly averaging known 4-neighbours. Cheap "push"
 * inpainting for the low-res background fallback. Mutates rgba (RGB only). Returns the number of
 * pixels that remain unknown (non-zero only if there were no known pixels at all).
 */
export function inpaintDiffuse(rgba, known, w, h, maxPasses = 64) {
  const k = Uint8Array.from(known);
  let remaining = 0;
  for (let i = 0; i < k.length; i++) if (!k[i]) remaining++;
  if (remaining === k.length) return remaining;
  for (let pass = 0; pass < maxPasses && remaining > 0; pass++) {
    const fillIdx = [];
    const fillRGB = [];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = y * w + x;
        if (k[p]) continue;
        let r = 0;
        let g = 0;
        let b = 0;
        let c = 0;
        const add = (q) => {
          if (k[q]) {
            r += rgba[q * 4];
            g += rgba[q * 4 + 1];
            b += rgba[q * 4 + 2];
            c++;
          }
        };
        if (x > 0) add(p - 1);
        if (x < w - 1) add(p + 1);
        if (y > 0) add(p - w);
        if (y < h - 1) add(p + w);
        if (c) {
          fillIdx.push(p);
          fillRGB.push(r / c, g / c, b / c);
        }
      }
    }
    for (let j = 0; j < fillIdx.length; j++) {
      const p = fillIdx[j];
      rgba[p * 4] = fillRGB[j * 3];
      rgba[p * 4 + 1] = fillRGB[j * 3 + 1];
      rgba[p * 4 + 2] = fillRGB[j * 3 + 2];
      k[p] = 1;
      remaining--;
    }
  }
  return remaining;
}

/**
 * Body zones in frame pixels, from measureBody(). Used to decide what replaces the user's own
 * clothing (skin vs background) and what must be drawn in front of the virtual garment.
 *
 *  armCapsules  shoulder->elbow->wrist capsules: own sleeves here are replaced by SKIN.
 *  chest        polygon around the neck/upper chest: own clothing here is replaced by SKIN.
 *  handZones    circles just past the wrists: hands are kept in front of the garment.
 *  forearmZones capsules elbow->wrist, only for sleeves that end above the elbow (bare forearm):
 *               the forearm is kept in front of the garment when the arm crosses the chest.
 *
 * @param shortSleeve [leftArm, rightArm] booleans: the garment's sleeve ends before the elbow.
 */
export function bodyZones(body, shortSleeve = [true, true], reach = null) {
  const sw = body.shoulderWidth;
  const armCapsules = [];
  const handZones = [];
  const forearmZones = [];
  const skinArm = []; // the part of each arm BEYOND the garment sleeve: your own sleeve there becomes skin
  const sides = [
    ['left', body.leftShoulder, 0],
    ['right', body.rightShoulder, 1],
  ];
  for (const [name, sh, idx] of sides) {
    const a = body.arms?.[name];
    if (!a) continue;
    const elbowOk = a.elbow.v >= 0.5 && Number.isFinite(a.elbow.x);
    const wristOk = elbowOk && a.wrist.v >= 0.5 && Number.isFinite(a.wrist.x);
    if (elbowOk) {
      // start a little below the shoulder joint: the shoulder cap is background, not bare skin
      const k = 0.3;
      armCapsules.push({ a: { x: sh.x + (a.elbow.x - sh.x) * k, y: sh.y + (a.elbow.y - sh.y) * k }, b: a.elbow, r: 0.21 * sw, flat: true, idx });
    }
    // fingers + wrist: your real hand is drawn over the garment wherever it is (also on the chest)
    const hp = body.handPts?.[name];
    if (hp && hp.front && hp.pts.length) {
      for (const p of hp.pts) handZones.push({ c: p, r: 0.17 * sw });
      const cx = hp.pts.reduce((t, p) => t + p.x, 0) / hp.pts.length;
      const cy = hp.pts.reduce((t, p) => t + p.y, 0) / hp.pts.length;
      handZones.push({ c: { x: cx, y: cy }, r: 0.27 * sw });
    }
    if (elbowOk && reach && Number.isFinite(reach[idx])) {
      // skin starts where the garment sleeve ends (measured along shoulder -> elbow -> wrist)
      const lerpP = (p, q, t) => ({ x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t });
      const Lup = Math.hypot(a.elbow.x - sh.x, a.elbow.y - sh.y) || 1;
      // the sleeve-end estimate is only approximate: never start the skin lower than just above the elbow, so there is
      // no strip of your old sleeve left between the garment's sleeve and the bare forearm
      const rch = Math.min(reach[idx], 0.8 * Lup);
      skinArm.push({ a: lerpP(sh, a.elbow, Math.max(0, rch) / Lup), b: a.elbow, r: 0.21 * sw, flat: true, idx });
      if (wristOk) {
        const Lfo = Math.hypot(a.wrist.x - a.elbow.x, a.wrist.y - a.elbow.y) || 1;
        skinArm.push({ a: a.elbow, b: a.wrist, r: 0.2 * sw, flat: true, idx });
      }
    }
    if (wristOk) {
      armCapsules.push({ a: a.elbow, b: a.wrist, r: 0.2 * sw, idx });
      const dx = a.wrist.x - a.elbow.x;
      const dy = a.wrist.y - a.elbow.y;
      const len = Math.hypot(dx, dy) || 1;
      const r = shortSleeve[idx] ? 0.28 * sw : 0.24 * sw;
      if (body.handPts?.[name]?.front !== false) handZones.push({ c: { x: a.wrist.x + (dx / len) * 0.12 * sw, y: a.wrist.y + (dy / len) * 0.12 * sw }, r });
      if (shortSleeve[idx]) forearmZones.push({ a: a.elbow, b: a.wrist, r: 0.17 * sw });
    }
  }
  // chest/neck polygon (clockwise): collar line left, right, then down to a narrower chest line
  const m = body.shoulderMid;
  const L = body.torsoLength;
  const P = (s, d) => ({
    x: m.x + body.u.x * s * sw + body.downDir.x * d * L,
    y: m.y + body.u.y * s * sw + body.downDir.y * d * L,
  });
  // narrow at the top (just the neck), so the shoulder caps beside it are never painted as skin
  const chest = [P(-0.13, -0.12), P(0.13, -0.12), P(0.4, 0.02), P(0.32, 0.4), P(-0.32, 0.4), P(-0.4, 0.02)];
  return { armCapsules, handZones, forearmZones, chest, skinArm };
}

/**
 * Fill unknown pixels row by row: between two known pixels interpolate, at an edge copy the nearest known
 * one; rows with nothing known copy the nearest row that has something. Unlike a diffusion fill this keeps the
 * horizontal structure of a room (shelf edges, window blinds, wall seams) instead of smearing it into a blur.
 * Works in place on RGBA; `known` is 1 where the pixel is real. Returns the number of filled pixels.
 */
export function inpaintRows(rgba, known, w, h) {
  const rowHas = new Uint8Array(h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (known[y * w + x]) { rowHas[y] = 1; break; }
  let filled = 0;
  for (let y = 0; y < h; y++) {
    if (!rowHas[y]) continue;
    let x = 0;
    while (x < w) {
      if (known[y * w + x]) { x++; continue; }
      let x1 = x;
      while (x1 < w && !known[y * w + x1]) x1++;
      const L = x > 0 ? x - 1 : -1;
      const R = x1 < w ? x1 : -1;
      for (let xx = x; xx < x1; xx++) {
        const p = (y * w + xx) * 4;
        for (let c = 0; c < 3; c++) {
          const lv = L >= 0 ? rgba[(y * w + L) * 4 + c] : null;
          const rv = R >= 0 ? rgba[(y * w + R) * 4 + c] : null;
          rgba[p + c] = lv == null ? rv : rv == null ? lv : lv + ((rv - lv) * (xx - L)) / (R - L);
        }
        rgba[p + 3] = 255;
        filled++;
      }
      x = x1;
    }
  }
  // rows with no known pixel at all: copy from the nearest filled row
  for (let y = 0; y < h; y++) {
    if (rowHas[y]) continue;
    let best = -1;
    for (let d = 1; d < h && best < 0; d++) {
      if (y - d >= 0 && rowHas[y - d]) best = y - d;
      else if (y + d < h && rowHas[y + d]) best = y + d;
    }
    if (best < 0) continue;
    rgba.copyWithin(y * w * 4, best * w * 4, (best + 1) * w * 4);
    filled += w;
  }
  // light vertical smoothing of the FILLED pixels only (removes row-to-row banding, keeps the real pixels crisp)
  const tmp = new Uint8ClampedArray(rgba);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 0; x < w; x++) {
      if (known[y * w + x]) continue;
      const p = (y * w + x) * 4;
      for (let c = 0; c < 3; c++) rgba[p + c] = 0.25 * tmp[p - w * 4 + c] + 0.5 * tmp[p + c] + 0.25 * tmp[p + w * 4 + c];
    }
  }
  return filled;
}


/**
 * Keep only the large connected blobs of a 0/255 mask: components smaller than `frac` of the biggest one are
 * dropped. Isolated specks next to the fingers or head (segmenter noise) never become garment fill or restore patches.
 */
export function keepLargestBlobs(mask, w, h, frac = 0.15) {
  const label = new Int32Array(w * h);
  const sizes = [0];
  const stack = [];
  let n = 0;
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || label[i]) continue;
    n++;
    let size = 0;
    stack.push(i);
    label[i] = n;
    while (stack.length) {
      const p = stack.pop();
      size++;
      const x = p % w;
      const y = (p - x) / w;
      if (x > 0 && mask[p - 1] && !label[p - 1]) { label[p - 1] = n; stack.push(p - 1); }
      if (x < w - 1 && mask[p + 1] && !label[p + 1]) { label[p + 1] = n; stack.push(p + 1); }
      if (y > 0 && mask[p - w] && !label[p - w]) { label[p - w] = n; stack.push(p - w); }
      if (y < h - 1 && mask[p + w] && !label[p + w]) { label[p + w] = n; stack.push(p + w); }
    }
    sizes.push(size);
  }
  const big = Math.max(0, ...sizes);
  const out = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) if (label[i] && sizes[label[i]] >= frac * big) out[i] = mask[i];
  return out;
}

/** Morphological closing (dilate then erode): fills thin slits and pinholes in a mask. */
export function closeMask(mask, w, h, r = 1) {
  return erode(dilate(mask, w, h, r), w, h, r);
}
