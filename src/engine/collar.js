// Collar depth: makes the neckline look like a real collar instead of a hole in a flat image.
// Pure functions over RGBA arrays (no DOM) so they can be unit-tested in Node.
//
// A worn shirt shows, through the front neckline, the INSIDE BACK of the collar (the back neckband)
// behind the neck. A flat product photo has nothing there (transparent), so we synthesise it:
//
//   front  the garment with a shaded rim along the neckline edge (reads as a rolled rib band with
//          thickness: dark on the edge, a thin highlight just outside it)
//   back   a darker, vertically-shaded copy of the garment colour that fills the neck opening
//   union  front + back, used to build the cloth mesh so the mesh covers the opening too
//
// At draw time (see render.js / composite.js) the order is: back -> the person's neck/skin ->
// front, so the neck sits in front of the inside back but behind the front collar.
//
// This only works when the neck opening is transparent in the garment image (the usual case for a
// cut-out PNG or a JPG with its background removed). If the neckline is closed (hood, polo, crew
// neck photographed with the inside already visible) nothing is changed and null is returned.

const SOLID = 128;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * Find the neck opening: transparent pixels, around the garment's centre line near the top, that
 * lie above the front collar edge and between the shoulders.
 *
 * @returns {null | {mask:Uint8Array, count:number, top:number, bottom:number, left:number, right:number}}
 */
export function detectNeckOpening(rgba, w, h, info) {
  const midX = Math.round(info.bodyMidX);
  const bw = info.bodyWidth;
  const top = info.bbox.y;
  const limit = Math.min(h - 1, Math.round(top + 0.45 * info.bbox.h));
  const maxHalf = Math.round(0.4 * bw);
  const solid = (x, y) => rgba[(y * w + x) * 4 + 3] >= SOLID;

  // first solid pixel scanning down from the top of the garment, per column (limit+1 if none)
  const firstSolid = (x) => {
    for (let y = top; y <= limit; y++) if (solid(x, y)) return y;
    return limit + 1;
  };
  const margin = 2;
  const mid = firstSolid(midX);
  if (mid <= top + margin) return null; // centre column is solid at the very top: closed neckline

  // grow outward from the centre while columns still start below the shoulder tops
  const cols = new Map();
  let left = midX;
  let right = midX;
  cols.set(midX, mid);
  for (let x = midX - 1; x >= Math.max(0, midX - maxHalf); x--) {
    const f = firstSolid(x);
    if (f <= top + margin) break;
    cols.set(x, f);
    left = x;
  }
  for (let x = midX + 1; x <= Math.min(w - 1, midX + maxHalf); x++) {
    const f = firstSolid(x);
    if (f <= top + margin) break;
    cols.set(x, f);
    right = x;
  }
  // must be bounded by shoulders on both sides (otherwise it is just the garment's silhouette)
  if (left === Math.max(0, midX - maxHalf) || right === Math.min(w - 1, midX + maxHalf)) return null;
  const width = right - left + 1;
  if (width < 0.12 * bw || width > 0.8 * bw) return null;

  const mask = new Uint8Array(w * h);
  let count = 0;
  let bottom = top;
  for (const [x, f] of cols) {
    // the opening is only the part above the collar edge that is NOT already outside the garment above
    // the shoulders: columns here start at `top`, so fill from `top` down to the collar edge
    for (let y = top; y < f; y++) {
      mask[y * w + x] = 1;
      count++;
    }
    bottom = Math.max(bottom, f - 1);
  }
  if (count < 0.01 * bw * bw) return null;
  return { mask, count, top, bottom, left, right };
}

/** 4-neighbour distance (in steps, up to `max`) from the mask into solid pixels. 0 = not near. */
function distanceFromMask(rgba, w, h, mask, max) {
  const dist = new Uint8Array(w * h);
  let frontier = [];
  for (let p = 0; p < mask.length; p++) if (mask[p]) frontier.push(p);
  for (let d = 1; d <= max; d++) {
    const next = [];
    for (const p of frontier) {
      const x = p % w;
      const y = (p / w) | 0;
      const nb = [];
      if (x > 0) nb.push(p - 1);
      if (x < w - 1) nb.push(p + 1);
      if (y > 0) nb.push(p - w);
      if (y < h - 1) nb.push(p + w);
      for (const q of nb) {
        if (mask[q] || dist[q] || rgba[q * 4 + 3] < SOLID) continue;
        dist[q] = d;
        next.push(q);
      }
    }
    frontier = next;
  }
  return dist;
}

/**
 * Build front/back/union textures for a garment with a transparent neck opening.
 * @returns {null | {front:Uint8ClampedArray, back:Uint8ClampedArray, union:Uint8ClampedArray, neck:object}}
 */
export function buildCollar(rgbaIn, wIn, hIn, infoIn) {
  // Pad the top so the back neckband can RISE above the shoulder line behind the neck.
  const M = Math.max(4, Math.round(0.07 * infoIn.bodyWidth));
  const w = wIn;
  const h = hIn + M;
  const rgba = new Uint8ClampedArray(w * h * 4);
  rgba.set(rgbaIn, M * w * 4);
  const info = {
    ...infoIn,
    height: h,
    bbox: { ...infoIn.bbox, y: infoIn.bbox.y + M },
    shoulderY: infoIn.shoulderY + M,
    hemY: (infoIn.hemY ?? hIn - 1) + M,
    padTop: M,
  };
  const neck = detectNeckOpening(rgba, w, h, info);
  if (!neck) return null;
  const { mask, top, bottom } = neck;

  // garment colour: mean of solid pixels in the upper 35% outside the opening
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  const yEnd = Math.min(h, Math.round(top + 0.35 * info.bbox.h));
  for (let y = top; y < yEnd; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (mask[p] || rgba[p * 4 + 3] < SOLID) continue;
      r += rgba[p * 4];
      g += rgba[p * 4 + 1];
      b += rgba[p * 4 + 2];
      n++;
    }
  }
  if (!n) return null;
  r /= n;
  g /= n;
  b /= n;

  const front = new Uint8ClampedArray(rgba);
  const back = new Uint8ClampedArray(w * h * 4);
  const union = new Uint8ClampedArray(rgba);

  // inside-back panel: darker than the outside, darkest near the front collar edge and at the sides
  const span = Math.max(1, bottom - top);
  const cx = (neck.left + neck.right) / 2;
  const half = Math.max(1, (neck.right - neck.left) / 2);
  for (let y = top; y <= bottom; y++) {
    for (let x = neck.left; x <= neck.right; x++) {
      const p = y * w + x;
      if (!mask[p]) continue;
      const v = (y - top) / span; // 0 at the top, 1 at the collar edge
      const side = Math.abs(x - cx) / half; // 0 centre .. 1 sides
      const f = clamp(0.66 - 0.2 * v - 0.1 * side * side, 0.3, 0.8);
      const tint = [r * f, g * f, b * f];
      for (let c = 0; c < 3; c++) {
        back[p * 4 + c] = tint[c];
        union[p * 4 + c] = tint[c];
      }
      back[p * 4 + 3] = 255;
      union[p * 4 + 3] = 255;
    }
  }

  // The back neckband rises above the shoulder line behind the neck: a curved band with a lighter top edge.
  for (let x = neck.left; x <= neck.right; x++) {
    const u = (x - cx) / half;
    const rise = Math.round(M * Math.sqrt(Math.max(0, 1 - u * u * u * u)));
    for (let k = 1; k <= rise; k++) {
      const y = top - k;
      if (y < 0) break;
      const p = y * w + x;
      const edge = k > rise - 2 ? 1.28 : 1; // light catches the top edge of the band
      const f = clamp(0.7 * edge, 0.3, 1);
      back[p * 4] = clamp(r * f, 0, 255);
      back[p * 4 + 1] = clamp(g * f, 0, 255);
      back[p * 4 + 2] = clamp(b * f, 0, 255);
      back[p * 4 + 3] = 255;
      union[p * 4] = back[p * 4];
      union[p * 4 + 1] = back[p * 4 + 1];
      union[p * 4 + 2] = back[p * 4 + 2];
      union[p * 4 + 3] = 255;
    }
  }

  // collar rim on the front texture: dark edge, then a thin highlight (a rolled rib band)
  const rim = Math.max(2, Math.round(info.bodyWidth * 0.013));
  const dist = distanceFromMask(rgba, w, h, mask, rim + 2);
  for (let p = 0; p < dist.length; p++) {
    const d = dist[p];
    if (!d) continue;
    let k;
    if (d <= rim) k = 0.74 + 0.2 * ((d - 1) / rim); // 0.74 at the edge -> ~0.94
    else k = 1.07; // highlight just outside the band
    for (let c = 0; c < 3; c++) front[p * 4 + c] = clamp(front[p * 4 + c] * k, 0, 255);
  }

  return {
    front,
    back,
    union,
    width: w,
    height: h,
    padTop: M,
    info, // same as the input info but shifted down by padTop (the textures have extra rows on top)
    neck: { count: neck.count, top, bottom, left: neck.left, right: neck.right },
  };
}

/**
 * Closed-neckline photos (a crew neck photographed flat) have the collar ring PRINTED on a solid sheet, so
 * on a body it looks like a flat drawing of a neckline. Cut a real opening instead: a U-shape from the very top
 * of the collar down to the front dip, so the wearer's neck comes out of the shirt and the inside back band
 * (see buildCollar) shows behind it. Mutates `rgba`'s alpha and returns the cut region, or null when the
 * garment already has an opening, is a hood, or has no neckline-like top edge.
 */
export function cutNeckOpening(rgba, w, h, info, opts = {}) {
  if (info.category === 'hoodie' || info.topExtentRatio < 0.7) return null;
  if (detectNeckOpening(rgba, w, h, info)) return null; // already open
  const bw = info.bodyWidth;
  const cx = info.bodyMidX;
  const top = info.bbox.y;
  const halfW = ((opts.widthK ?? 0.3) * bw) / 2; // opening width at the top, as a share of the torso width
  const depth = (opts.depthK ?? 0.19) * bw; // how far the front dips below the collar top
  const rim = 0.012 * bw; // keep a hair of the collar's rib at the very top corners
  let cut = 0;
  const y1 = Math.min(h - 1, Math.round(top + depth));
  for (let y = top; y <= y1; y++) {
    const t = (y - top) / depth; // 0 at the top .. 1 at the bottom of the dip
    const hw = halfW * Math.sqrt(Math.max(0, 1 - t * t)); // quarter-ellipse sides
    const x0 = Math.max(0, Math.round(cx - hw + (y === top ? rim : 0)));
    const x1 = Math.min(w - 1, Math.round(cx + hw - (y === top ? rim : 0)));
    for (let x = x0; x <= x1; x++) {
      const i = (y * w + x) * 4 + 3;
      if (rgba[i] >= SOLID) cut++;
      rgba[i] = 0;
    }
  }
  return cut > 0 ? { cx, top, depth, halfW, cut } : null;
}
