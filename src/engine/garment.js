// Garment preparation: background removal, boundary detection and measurement.
// Pure functions over RGBA byte arrays (no DOM) so they can be unit-tested in Node.
//
// This is classic image processing, not ML. It works well for a garment photographed
// flat/front-on on a plain background, and is intentionally simple.

const ALPHA_SOLID = 128; // alpha >= this counts as "garment"

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function median(arr) {
  if (!arr.length) return NaN;
  const a = Array.from(arr).sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/** True if the image already has a transparent background (>= 2% of pixels almost fully transparent). */
export function hasTransparentBackground(rgba, w, h) {
  let n = 0;
  for (let i = 3; i < rgba.length; i += 4) if (rgba[i] < 32) n++;
  return n / (w * h) >= 0.02;
}

/**
 * Remove a plain background from an opaque image (typically a JPG).
 * Flood-fills inward from the image border over pixels close to the border's
 * median colour, so colours that also appear INSIDE the garment (a white logo on
 * a white-background photo) are left alone unless connected to the outside.
 * Mutates `rgba` (alpha channel only).
 */
export function removeBackground(rgba, w, h, opts = {}) {
  const border = 2;
  const rs = [];
  const gs = [];
  const bs = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x < border || y < border || x >= w - border || y >= h - border) {
        const i = (y * w + x) * 4;
        rs.push(rgba[i]);
        gs.push(rgba[i + 1]);
        bs.push(rgba[i + 2]);
      }
    }
  }
  const bg = [median(rs), median(gs), median(bs)];
  let devSum = 0;
  for (let k = 0; k < rs.length; k++) devSum += Math.hypot(rs[k] - bg[0], gs[k] - bg[1], bs[k] - bg[2]);
  const meanDev = devSum / rs.length;
  const tolerance = opts.tolerance ?? clamp(2.5 * meanDev + 24, 28, 64);

  const dist = (i) => Math.hypot(rgba[i] - bg[0], rgba[i + 1] - bg[1], rgba[i + 2] - bg[2]);
  const visited = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  let qh = 0;
  let qt = 0;
  const push = (p) => {
    if (!visited[p] && dist(p * 4) < tolerance) {
      visited[p] = 1;
      queue[qt++] = p;
    }
  };
  for (let x = 0; x < w; x++) {
    push(x);
    push((h - 1) * w + x);
  }
  for (let y = 0; y < h; y++) {
    push(y * w);
    push(y * w + (w - 1));
  }
  while (qh < qt) {
    const p = queue[qh++];
    const x = p % w;
    const y = (p / w) | 0;
    if (x > 0) push(p - 1);
    if (x < w - 1) push(p + 1);
    if (y > 0) push(p - w);
    if (y < h - 1) push(p + w);
  }

  // Background that is NOT connected to the border: the gap between a long sleeve / hanging arm and the body,
  // or between two arms. The border flood fill cannot reach it, so remove big background-coloured pockets too
  // (small ones stay: a white logo or button on a white-ish shirt is not background).
  let preRemoved = 0;
  for (let p = 0; p < w * h; p++) if (visited[p]) preRemoved++;
  const minHole = Math.max(40, Math.round(0.004 * w * h));
  const maxHole = 0.35 * (w * h - preRemoved);
  // a pocket sits beside the body (under an arm); a logo/print the colour of the backdrop sits in the middle
  let gx0 = w, gx1 = -1;
  for (let p = 0; p < w * h; p++) {
    if (visited[p]) continue;
    const x = p % w;
    if (x < gx0) gx0 = x;
    if (x > gx1) gx1 = x;
  }
  const gcx = (gx0 + gx1) / 2;
  const gw = Math.max(1, gx1 - gx0);
  const seen = new Uint8Array(w * h);
  const comp = new Int32Array(w * h);
  for (let s0 = 0; s0 < w * h; s0++) {
    if (visited[s0] || seen[s0] || dist(s0 * 4) >= tolerance) continue;
    let ch = 0;
    let ct = 0;
    comp[ct++] = s0;
    seen[s0] = 1;
    while (ch < ct) {
      const p = comp[ch++];
      const x = p % w;
      const y = (p / w) | 0;
      const nb = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1];
      for (const q of nb) {
        if (q >= 0 && !visited[q] && !seen[q] && dist(q * 4) < tolerance) {
          seen[q] = 1;
          comp[ct++] = q;
        }
      }
    }
    if (ct >= minHole && ct <= maxHole) {
      let sx = 0;
      for (let k = 0; k < ct; k++) sx += comp[k] % w;
      if (Math.abs(sx / ct - gcx) > 0.22 * gw) for (let k = 0; k < ct; k++) visited[comp[k]] = 1;
    }
  }

  const originalAlpha = new Uint8ClampedArray(w * h);
  for (let p = 0; p < w * h; p++) originalAlpha[p] = rgba[p * 4 + 3];

  let removed = 0;
  for (let p = 0; p < w * h; p++) {
    if (visited[p]) {
      rgba[p * 4 + 3] = 0;
      removed++;
    }
  }
  // Soften the 1px edge ring: boundary pixels whose colour is close to the
  // background get partial alpha (anti-aliased edge instead of a hard halo).
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (visited[p]) continue;
      const touches =
        (x > 0 && visited[p - 1]) || (x < w - 1 && visited[p + 1]) || (y > 0 && visited[p - w]) || (y < h - 1 && visited[p + w]);
      if (!touches) continue;
      const a = clamp((dist(p * 4) - tolerance) / (tolerance * 0.6), 0, 1);
      rgba[p * 4 + 3] = Math.round(a * rgba[p * 4 + 3]);
    }
  }

  const removedFraction = removed / (w * h);
  // If nearly everything was "background", the border was garment-coloured and the
  // fill ate the garment. Undo it rather than return an empty image.
  let reverted = false;
  if (removedFraction > 0.9) {
    for (let p = 0; p < w * h; p++) rgba[p * 4 + 3] = originalAlpha[p];
    reverted = true;
  }
  return { bgColor: bg.map(Math.round), meanDev, tolerance, removedFraction, reverted, uniform: meanDev < 14 };
}

/**
 * Remove dark/light fringes: semi-transparent edge pixels often carry the colour of whatever was
 * transparent/background next to them (black from a resize, white from a JPG backdrop). Replace their
 * RGB with the average of nearby solid garment pixels (alpha is left unchanged). Mutates rgba.
 */
export function defringe(rgba, w, h, radius = 2) {
  const src = new Uint8ClampedArray(rgba); // read from an unmodified copy
  let fixed = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const a = src[i + 3];
      if (a === 0 || a >= 250) continue;
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (let dy = -radius; dy <= radius; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -radius; dx <= radius; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const j = (yy * w + xx) * 4;
          if (src[j + 3] >= 250) {
            r += src[j];
            g += src[j + 1];
            b += src[j + 2];
            n++;
          }
        }
      }
      if (n) {
        rgba[i] = r / n;
        rgba[i + 1] = g / n;
        rgba[i + 2] = b / n;
        fixed++;
      }
    }
  }
  return fixed;
}

/** Drop tiny disconnected blobs (dust, shadow islands). Keeps big parts (e.g. detached sleeves). */
export function removeSmallComponents(rgba, w, h, minRatio = 0.01) {
  const labels = new Int32Array(w * h);
  const sizes = [0];
  const queue = new Int32Array(w * h);
  let next = 1;
  for (let start = 0; start < w * h; start++) {
    if (labels[start] || rgba[start * 4 + 3] < ALPHA_SOLID) continue;
    let qh = 0;
    let qt = 0;
    labels[start] = next;
    queue[qt++] = start;
    while (qh < qt) {
      const p = queue[qh++];
      const x = p % w;
      const y = (p / w) | 0;
      const tryPush = (q) => {
        if (!labels[q] && rgba[q * 4 + 3] >= ALPHA_SOLID) {
          labels[q] = next;
          queue[qt++] = q;
        }
      };
      if (x > 0) tryPush(p - 1);
      if (x < w - 1) tryPush(p + 1);
      if (y > 0) tryPush(p - w);
      if (y < h - 1) tryPush(p + w);
    }
    sizes[next] = qt;
    next++;
  }
  const largest = Math.max(0, ...sizes);
  let removed = 0;
  for (let p = 0; p < w * h; p++) {
    const l = labels[p];
    if (l && sizes[l] < minRatio * largest) {
      rgba[p * 4 + 3] = 0;
      removed++;
    }
  }
  return { components: next - 1, removedPixels: removed };
}

export function alphaBounds(rgba, w, h) {
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (rgba[(y * w + x) * 4 + 3] >= ALPHA_SOLID) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  return maxX < 0 ? null : { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

/**
 * Measure a (cropped) garment from its alpha channel.
 *
 *  bodyWidth  median silhouette width over the lower body zone (60–85% of the height).
 *             Sleeves on a T-shirt end above this zone, so this is the torso part only.
 *  shoulderY  first row (from the top) whose width reaches 90% of bodyWidth: roughly
 *             where the shoulders/sleeve tops start, below the collar/hood.
 *  bodyMidX   horizontal centre line of the body.
 *  category   'tshirt' | 'hoodie' — a rough guess from silhouette proportions. It only
 *             picks the default fit looseness; the user can override with the Scale slider.
 */
export function analyzeGarment(rgba, w, h) {
  const minX = new Int32Array(h).fill(-1);
  const maxX = new Int32Array(h).fill(-1);
  let top = -1;
  let bottom = -1;
  let left = w;
  let right = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (rgba[(y * w + x) * 4 + 3] >= ALPHA_SOLID) {
        if (minX[y] < 0) minX[y] = x;
        maxX[y] = x;
      }
    }
    if (minX[y] >= 0) {
      if (top < 0) top = y;
      bottom = y;
      left = Math.min(left, minX[y]);
      right = Math.max(right, maxX[y]);
    }
  }
  if (top < 0) throw new Error('No garment pixels found (image is empty or fully transparent).');

  const H = bottom - top + 1;
  const extent = (y) => maxX[y] - minX[y] + 1;
  const rowsIn = (a, b) => {
    const out = [];
    for (let y = top + Math.floor(a * H); y <= top + Math.floor(b * H) && y <= bottom; y++) if (minX[y] >= 0) out.push(y);
    return out;
  };

  const lowerRows = rowsIn(0.6, 0.85);
  const bodyWidth = median(lowerRows.map(extent));
  const bodyMidX = median(rowsIn(0.25, 0.85).map((y) => (minX[y] + maxX[y] + 1) / 2));

  let shoulderY = -1;
  for (let y = top; y <= bottom; y++) {
    if (minX[y] >= 0 && extent(y) >= 0.9 * bodyWidth) {
      shoulderY = y;
      break;
    }
  }
  if (shoulderY < 0) shoulderY = top + Math.round(0.12 * H);
  shoulderY = Math.min(shoulderY, top + Math.round(0.35 * H));

  const fullWidth = right - left + 1;
  const topRows = rowsIn(0.03, 0.09);
  const topExtentRatio = topRows.length ? median(topRows.map(extent)) / bodyWidth : 1;
  const shoulderDepth = (shoulderY - top) / H;
  const aspect = H / bodyWidth;
  const hoodScore = (topExtentRatio < 0.75 ? 1 : 0) + (shoulderDepth > 0.14 ? 1 : 0) + (aspect > 1.15 ? 1 : 0);
  const category = hoodScore >= 2 ? 'hoodie' : 'tshirt';

  return {
    width: w,
    height: h,
    bbox: { x: left, y: top, w: fullWidth, h: H },
    bodyWidth,
    bodyMidX,
    shoulderY,
    hemY: bottom,
    sleeveRatio: fullWidth / bodyWidth,
    topExtentRatio,
    shoulderDepth,
    aspect,
    category, // heuristic guess
    categoryIsGuess: true,
    defaultFitFactor: category === 'hoodie' ? 1.3 : 1.2,
  };
}

/**
 * Full pipeline: copy -> (background removal if opaque) -> clean specks -> crop -> analyze.
 * @returns {{rgba:Uint8ClampedArray,width:number,height:number,info:object,report:object}}
 */
/**
 * Smooth a cut-out edge: blur the alpha channel and push it back through a steep curve. Pixel-level jaggies, spiky
 * 1-2px protrusions and frayed light fringes vanish and the outline becomes a clean curve. It never grows the
 * garment (a pixel that was transparent stays transparent), so no background colour leaks in.
 */
export function smoothAlpha(rgba, w, h, radius = 2) {
  const n = w * h;
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = rgba[i * 4 + 3] / 255;
  const tmp = new Float32Array(n);
  const win = 2 * radius + 1;
  for (let y = 0; y < h; y++) {
    let acc = 0;
    for (let x = -radius; x <= radius; x++) acc += a[y * w + Math.min(w - 1, Math.max(0, x))];
    for (let x = 0; x < w; x++) {
      tmp[y * w + x] = acc / win;
      acc += a[y * w + Math.min(w - 1, x + radius + 1)] - a[y * w + Math.max(0, x - radius)];
    }
  }
  const out = new Float32Array(n);
  for (let x = 0; x < w; x++) {
    let acc = 0;
    for (let y = -radius; y <= radius; y++) acc += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
    for (let y = 0; y < h; y++) {
      out[y * w + x] = acc / win;
      acc += tmp[Math.min(h - 1, y + radius + 1) * w + x] - tmp[Math.max(0, y - radius) * w + x];
    }
  }
  const ss = (v) => {
    const t = Math.min(1, Math.max(0, (v - 0.3) / 0.4));
    return t * t * (3 - 2 * t);
  };
  for (let i = 0; i < n; i++) rgba[i * 4 + 3] = rgba[i * 4 + 3] === 0 ? 0 : Math.round(255 * Math.min(rgba[i * 4 + 3] / 255, ss(out[i])));
  return rgba;
}

export function prepareGarment(rgbaIn, w, h, opts = {}) {
  const rgba = new Uint8ClampedArray(rgbaIn);
  const report = { source: 'alpha', warnings: [] };

  if (!hasTransparentBackground(rgba, w, h)) {
    report.source = 'opaque';
    const bg = removeBackground(rgba, w, h, opts);
    report.background = bg;
    if (bg.reverted) {
      report.warnings.push(
        'Could not separate the garment from the background (the border is garment-coloured). Using the whole image. Use a PNG with a transparent background, or a plain contrasting backdrop.',
      );
    } else {
      if (!bg.uniform) report.warnings.push('Background is not a uniform colour; the cut-out may be rough. A transparent PNG works best.');
      if (bg.removedFraction < 0.02) report.warnings.push('Almost no background was found to remove.');
    }
  }

  const solidShare = () => {
    let n = 0;
    for (let i = 3; i < rgba.length; i += 4) if (rgba[i] >= ALPHA_SOLID) n++;
    return n / (w * h);
  };
  // the cut-out ate (nearly) the whole garment, e.g. a light shirt on a light backdrop: retry with a stricter
  // tolerance, and as a last resort keep the whole picture instead of failing
  if (report.source === 'opaque' && solidShare() < 0.04) {
    for (const tol of [20, 12]) {
      for (let i = 3; i < rgba.length; i += 4) rgba[i] = rgbaIn[i];
      report.background = removeBackground(rgba, w, h, { ...opts, tolerance: tol });
      if (solidShare() >= 0.04) {
        report.warnings.push('The first cut-out removed too much; used a stricter background threshold.');
        break;
      }
    }
    if (solidShare() < 0.04) {
      for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
      report.warnings.push('Could not separate the garment from the background; using the whole image.');
    }
  }
  report.specks = removeSmallComponents(rgba, w, h, 0.01);
  report.defringed = defringe(rgba, w, h);
  if (report.source === 'opaque') {
    // two passes: a shallow shoulder line is a staircase of long steps that one narrow blur cannot remove
    const r = Math.max(2, Math.round(Math.max(w, h) / 450));
    smoothAlpha(rgba, w, h, r);
    smoothAlpha(rgba, w, h, r);
  }

  let box = alphaBounds(rgba, w, h);
  if (!box && report.source === 'opaque') {
    // never fail on a usable photo: fall back to the whole image
    for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
    report.warnings.push('Could not separate the garment from the background; using the whole image.');
    box = alphaBounds(rgba, w, h);
  }
  if (!box) throw new Error('No garment found: the image is fully transparent or background removal removed everything.');

  const pad = 1;
  const x0 = Math.max(0, box.x - pad);
  const y0 = Math.max(0, box.y - pad);
  const x1 = Math.min(w, box.x + box.w + pad);
  const y1 = Math.min(h, box.y + box.h + pad);
  const cw = x1 - x0;
  const ch = y1 - y0;
  const out = new Uint8ClampedArray(cw * ch * 4);
  for (let y = 0; y < ch; y++) {
    const src = ((y0 + y) * w + x0) * 4;
    out.set(rgba.subarray(src, src + cw * 4), y * cw * 4);
  }

  const info = analyzeGarment(out, cw, ch);
  info.cropOffset = { x: x0, y: y0 };
  return { rgba: out, width: cw, height: ch, info, report };
}

/**
 * Find separate garments in one image (a product sheet with the FRONT and the BACK next to each other).
 * Works on an RGBA array whose background is already transparent. Returns bounding boxes of the garments,
 * ordered top-to-bottom (stacked layout) or left-to-right (side by side); empty/one entry means a single garment.
 * A component counts as a garment when it is at least `minRatio` of the biggest one, so the sleeve tag, a
 * floating logo or dust never becomes a "view".
 */
export function findViews(rgba, w, h, minRatio = 0.25) {
  const labels = new Int32Array(w * h);
  const queue = new Int32Array(w * h);
  const comps = [];
  let next = 1;
  for (let start = 0; start < w * h; start++) {
    if (labels[start] || rgba[start * 4 + 3] < ALPHA_SOLID) continue;
    let qh = 0;
    let qt = 0;
    labels[start] = next;
    queue[qt++] = start;
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    while (qh < qt) {
      const p = queue[qh++];
      const x = p % w;
      const y = (p / w) | 0;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      const tryPush = (q) => {
        if (!labels[q] && rgba[q * 4 + 3] >= ALPHA_SOLID) {
          labels[q] = next;
          queue[qt++] = q;
        }
      };
      if (x > 0) tryPush(p - 1);
      if (x < w - 1) tryPush(p + 1);
      if (y > 0) tryPush(p - w);
      if (y < h - 1) tryPush(p + w);
    }
    comps.push({ x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1, area: qt });
    next++;
  }
  if (!comps.length) return [];
  const biggest = Math.max(...comps.map((c) => c.area));
  const keep = comps.filter((c) => c.area >= minRatio * biggest).sort((a, b) => b.area - a.area).slice(0, 2);
  if (keep.length < 2) return keep;
  const [a, b] = keep;
  const dy = Math.abs(a.y + a.h / 2 - (b.y + b.h / 2));
  const dx = Math.abs(a.x + a.w / 2 - (b.x + b.w / 2));
  return keep.sort((p, q) => (dy >= dx ? p.y - q.y : p.x - q.x));
}

/**
 * Register the BACK photo onto the FRONT garment's texture space: same body width, shoulder line and centre
 * line, and mirrored left-right (the back sheet is seen from behind, so its texture runs the other way).
 * Returns the affine transform [a, b, c, d, e, f] for canvas setTransform: x' = a*x + c*y + e, y' = b*x + d*y + f.
 */
export function registerBackTransform(frontInfo, backInfo) {
  const s = frontInfo.bodyWidth / backInfo.bodyWidth;
  return [-s, 0, 0, s, frontInfo.bodyMidX + backInfo.bodyMidX * s, frontInfo.shoulderY - backInfo.shoulderY * s];
}

// ---------------------------------------------------------------------------------------------
// two-view product photos (front on top, back below / side by side) and closed necklines
// ---------------------------------------------------------------------------------------------

/**
 * A product image often shows the FRONT and the BACK of the garment in one picture. After the background
 * is removed (alpha), look for two big, separate garment blobs. Returns each cropped to its own RGBA image.
 *
 * @param rgba  image whose alpha is already the garment cut-out
 * @returns {null | {layout:'stacked'|'side', views:Array<{rgba:Uint8ClampedArray,width:number,height:number,box:object}>}}
 *          views are ordered top→bottom (stacked) or left→right (side); null when there is only one garment
 */
export function splitViews(rgba, w, h) {
  const labels = new Int32Array(w * h);
  const comps = [];
  const queue = new Int32Array(w * h);
  for (let start = 0; start < w * h; start++) {
    if (labels[start] || rgba[start * 4 + 3] < ALPHA_SOLID) continue;
    const id = comps.length + 1;
    let qh = 0;
    let qt = 0;
    labels[start] = id;
    queue[qt++] = start;
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    while (qh < qt) {
      const p = queue[qh++];
      const x = p % w;
      const y = (p / w) | 0;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      const tryPush = (q) => {
        if (!labels[q] && rgba[q * 4 + 3] >= ALPHA_SOLID) {
          labels[q] = id;
          queue[qt++] = q;
        }
      };
      if (x > 0) tryPush(p - 1);
      if (x < w - 1) tryPush(p + 1);
      if (y > 0) tryPush(p - w);
      if (y < h - 1) tryPush(p + w);
    }
    comps.push({ id, size: qt, x0, y0, x1, y1 });
  }
  if (comps.length < 2) return null;
  comps.sort((a, b) => b.size - a.size);
  const [a, b] = comps;
  if (b.size < 0.25 * a.size) return null; // a logo or a tag, not a second garment
  const overlap = (a0, a1, b0, b1) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0) + 1);
  const hA = a.y1 - a.y0 + 1, hB = b.y1 - b.y0 + 1, wA = a.x1 - a.x0 + 1, wB = b.x1 - b.x0 + 1;
  const stacked = overlap(a.y0, a.y1, b.y0, b.y1) < 0.15 * Math.min(hA, hB);
  const side = overlap(a.x0, a.x1, b.x0, b.x1) < 0.15 * Math.min(wA, wB);
  if (!stacked && !side) return null;
  const layout = stacked ? 'stacked' : 'side';
  const pair = layout === 'stacked' ? [a, b].sort((p, q) => p.y0 - q.y0) : [a, b].sort((p, q) => p.x0 - q.x0);
  const views = pair.map((c) => {
    const vw = c.x1 - c.x0 + 1;
    const vh = c.y1 - c.y0 + 1;
    const out = new Uint8ClampedArray(vw * vh * 4);
    for (let y = 0; y < vh; y++) {
      for (let x = 0; x < vw; x++) {
        const sp = (c.y0 + y) * w + (c.x0 + x);
        const dp = (y * vw + x) * 4;
        if (labels[sp] === c.id) {
          out[dp] = rgba[sp * 4];
          out[dp + 1] = rgba[sp * 4 + 1];
          out[dp + 2] = rgba[sp * 4 + 2];
          out[dp + 3] = rgba[sp * 4 + 3];
        }
      }
    }
    return { rgba: out, width: vw, height: vh, box: { x: c.x0, y: c.y0, w: vw, h: vh } };
  });
  return { layout, views };
}

/**
 * A crew-neck product photo is CLOSED: the collar ring and the inside back are printed on the same flat
 * fabric, so worn it looks like a neckline drawn on the chest. Cut a real opening (a U: an ellipse plus
 * the strip above it up to the top edge) so the wearer's neck comes out of the garment. The collar code
 * then adds the inside-back panel and the rolled rim.
 *
 * @param opts {width, depth}  as fractions of the garment body width (defaults: 0.27 wide, 0.16 deep)
 * @returns {boolean} true if an opening was cut
 */
export function cutNeckOpening(rgba, w, h, info, opts = {}) {
  const bw = info.bodyWidth;
  const top = info.bbox.y;
  const mx = info.bodyMidX;
  const a = 0.5 * (opts.width ?? 0.27) * bw; // half width
  const d = (opts.depth ?? 0.16) * bw; // depth below the top edge
  let cut = 0;
  for (let y = Math.max(0, Math.floor(top)); y <= Math.min(h - 1, Math.ceil(top + d)); y++) {
    // below the ellipse centre the opening narrows (U shape); above it, it is the full width
    const t = (y - top) / d; // 0 top .. 1 bottom
    const halfW = t < 0.45 ? a : a * Math.sqrt(Math.max(0, 1 - Math.pow((t - 0.45) / 0.55, 2)));
    for (let x = Math.max(0, Math.floor(mx - halfW)); x <= Math.min(w - 1, Math.ceil(mx + halfW)); x++) {
      const p = (y * w + x) * 4 + 3;
      if (rgba[p] >= ALPHA_SOLID) {
        rgba[p] = 0;
        cut++;
      }
    }
  }
  return cut > 0.01 * bw * bw;
}

/**
 * Close the armpit notch of a T-shirt/hoodie photo. In a flat photo the sleeve hangs away from the body and leaves a
 * V-shaped hole under each arm. When the arm is raised the sleeve rotates up and that hole opens into a wedge of
 * background between the sleeve and the torso side. Real shirts have fabric (the underarm gusset) there, so we fill
 * the notch with cloth taken from the sleeve underside; the mesh then covers it and it stretches with the arm.
 * Edits rgba in place and returns the number of pixels added.
 */
export function fillArmpits(rgba, w, h, info) {
  const mx = info.bodyMidX;
  const half = info.bodyWidth / 2;
  const reach = 0.36 * info.bodyWidth; // how far from the torso side the web extends
  const depth = 0.17 * info.bodyWidth; // how far down it hangs at the torso side
  let added = 0;
  for (const side of [1, -1]) {
    const xe = Math.round(mx + side * half);
    for (let o = 1; o <= reach; o++) {
      const x = xe + side * o;
      if (x < 0 || x >= w) break;
      // the sleeve run in this column: from the first solid pixel at/below the shoulder to where it ends
      let y = Math.max(0, info.shoulderY - 2);
      while (y < h && rgba[(y * w + x) * 4 + 3] < ALPHA_SOLID) y++;
      if (y >= h) break;
      let yb = y;
      while (yb + 1 < h && rgba[((yb + 1) * w + x) * 4 + 3] >= ALPHA_SOLID) yb++;
      if (yb >= info.hemY - 2) continue; // column belongs to the torso (no notch here)
      const t = 1 - o / reach;
      const F = Math.round(depth * t * t * (3 - 2 * t));
      const i0 = (yb * w + x) * 4;
      for (let k = 1; k <= F && yb + k < h; k++) {
        const i = ((yb + k) * w + x) * 4;
        if (rgba[i + 3] >= ALPHA_SOLID) break;
        rgba[i] = rgba[i0] * 0.88;
        rgba[i + 1] = rgba[i0 + 1] * 0.88;
        rgba[i + 2] = rgba[i0 + 2] * 0.88;
        rgba[i + 3] = 255;
        added++;
      }
    }
  }
  return added;
}
