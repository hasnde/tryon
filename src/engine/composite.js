// Canvas compositor: hides the user's own clothing and keeps head/hands in front of the garment.
//
// Per frame (raw, un-mirrored camera coordinates, same as the rest of the app):
//   1. scene already holds the camera frame
//   2. replaceOwnClothes(): where the segmenter says "clothes" (your own shirt), paint
//        - SKIN colour on arms and the neck/upper chest (sampled from your visible skin), or
//        - the BACKGROUND PLATE elsewhere
//      The plate is learned automatically: every few frames, pixels that are certainly background
//      (not near the person) are copied into a full-resolution plate, so after you move a little
//      the app knows what is behind you. Never-seen pixels fall back to a blurry fill from nearby
//      known background.
//   3. (caller draws the cloth mesh)
//   4. restoreFront(): redraw face, hair, hands (and a bare forearm) from the camera frame on top
//      of the garment.
//
// Honest limits: skin fill is a flat colour (no shading), the plate goes stale if the camera moves
// or the lighting changes in hidden areas, and anything the segmenter mislabels leaks through.

import {
  CLASS,
  downsampleCategories,
  classAlpha,
  dilate,
  erode,
  smoothMask,
  keepLargestBlobs,
  closeMask,
  maskBounds,
  safeBackground,
  medianColor,
  meanLuma,
  inpaintDiffuse,
  inpaintRows,
  bodyZones,
} from './maskops.js';

const WORK_W = 400; // masks at ~3 px per cell on a 1280 frame: a thin halo, not a smear

function mk(w, h, readback = false) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', readback ? { willReadFrequently: true } : undefined);
  return { c, ctx };
}

export class Compositor {
  constructor() {
    this.W = 0;
    this.H = 0;
    this.skin = [224, 172, 140];
    this.bgLuma = 0.45;
    this.light = { tint: [1, 1, 1], dirX: 0, dirY: 0.25, blackFloor: 0.03 };
    this.segVersion = -1;
    this.updates = 0;
    this.ready = false; // true once we have a segmentation mask
    this.cat = null;
    this.repaint = false; // false = clean mode (default): the garment is drawn over the video, own clothes are not repainted
    this.clothesBox = null; // full-res px boxes limiting the expensive canvas work
    this.frontBox = null;
    this.stats = { clothesPct: 0, plateKnownPct: 0 };
  }

  resize(W, H) {
    if (W === this.W && H === this.H) return;
    this.W = W;
    this.H = H;
    this.aw = WORK_W;
    this.ah = Math.max(16, Math.round((WORK_W * H) / W));
    const { aw, ah } = this;
    this.low = mk(aw, ah, true); // camera frame at working size (for colour sampling)
    this.mClothes = mk(aw, ah);
    this.mFaceHair = mk(aw, ah);
    this.mSkin = mk(aw, ah);
    this.mSkinRaw = mk(aw, ah);
    this.zHand = mk(aw, ah);
    this.mSafe = mk(aw, ah);
    this.zSkin = mk(aw, ah); // zones where own clothing becomes skin
    this.zFront = mk(aw, ah); // zones drawn in front of the garment
    this.mColorSkin = mk(aw, ah); // skin-coloured pixels (any segmenter class): catches fingers the segmenter calls 'shirt'
    this.mNeckSrc = mk(aw, ah);
    this.mNeck = mk(aw, ah); // skin / face / hair / skin-filled chest: what may sit in front of the inside-back collar
    this.tmpA = mk(aw, ah);
    this.tmpB = mk(aw, ah);
    this.plate = mk(W, H); // learned background, transparent where unknown
    this.plateTmp = mk(W, H);
    this.plateLow = mk(aw, ah, true);
    this.fallback = mk(aw, ah);
    this.layer = mk(W, H);
    this.grain = this._makeGrain();
    this.crisp = typeof document !== 'undefined' && !!document.getElementById('crispAlpha') && 'filter' in this.layer.ctx;
    this.reset();
  }

  /** Tileable grey noise: gives repainted areas the same sensor grain as the camera, so they do not read as smooth paint. */
  _makeGrain() {
    const g = mk(128, 128, true);
    const img = g.ctx.createImageData(128, 128);
    for (let i = 0; i < 128 * 128; i++) {
      const v = 128 + (Math.random() + Math.random() + Math.random() - 1.5) * 60;
      img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = v;
      img.data[i * 4 + 3] = 255;
    }
    g.ctx.putImageData(img, 0, 0);
    return g;
  }

  _applyGrain(ctx, bx, alpha) {
    ctx.save();
    ctx.globalCompositeOperation = 'soft-light';
    ctx.globalAlpha = alpha;
    ctx.fillStyle = ctx.createPattern(this.grain.c, 'repeat');
    ctx.fillRect(bx.x, bx.y, bx.w, bx.h);
    ctx.restore();
  }

  /** Forget the learned background and masks (camera moved, tracking reset). */
  reset() {
    if (!this.W) return;
    this.plate.ctx.clearRect(0, 0, this.W, this.H);
    this.fallback.ctx.fillStyle = '#6b6b6b';
    this.fallback.ctx.fillRect(0, 0, this.aw, this.ah);
    this.ready = false;
    this.cat = null;
    this.segVersion = -1;
    this.updates = 0;
  }

  /** working-res bounds -> padded, clamped full-res pixel box */
  _fullBox(b, pad = 8) {
    if (!b) return null;
    const kx = this.W / this.aw;
    const ky = this.H / this.ah;
    const x0 = Math.max(0, Math.floor(b.x0 * kx) - pad);
    const y0 = Math.max(0, Math.floor(b.y0 * ky) - pad);
    const x1 = Math.min(this.W, Math.ceil(b.x1 * kx) + pad);
    const y1 = Math.min(this.H, Math.ceil(b.y1 * ky) + pad);
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  /** drawImage of a working-res canvas into the full-res box region */
  _blitLow(ctx, low, bx) {
    const sx = (bx.x * this.aw) / this.W;
    const sy = (bx.y * this.ah) / this.H;
    const sw = (bx.w * this.aw) / this.W;
    const sh = (bx.h * this.ah) / this.H;
    ctx.drawImage(low, sx, sy, sw, sh, bx.x, bx.y, bx.w, bx.h);
  }

  /**
   * Like _blitLow but for MASKS (used with destination-in / destination-out): the low-res alpha is stretched up
   * smoothly (a clean diagonal contour, no stair-steps) and then pushed through a steep alpha curve (SVG filter
   * #crispAlpha in index.html), so the edge is ~half a pixel wide instead of a 3px soft ramp (the visible "blur
   * glow" around the person, the garment and the hands). Without filter support it degrades to the soft edge.
   */
  _blitMask(ctx, low, bx) {
    ctx.save();
    if (this.crisp) ctx.filter = 'url(#crispAlpha)';
    this._blitLow(ctx, low, bx);
    ctx.restore();
  }

  _putAlpha(target, alpha) {
    const { aw, ah } = this;
    const img = target.ctx.createImageData(aw, ah);
    const d = img.data;
    for (let i = 0; i < alpha.length; i++) {
      d[i * 4] = 255;
      d[i * 4 + 1] = 255;
      d[i * 4 + 2] = 255;
      d[i * 4 + 3] = alpha[i];
    }
    target.ctx.putImageData(img, 0, 0);
  }

  /** Feed a new segmentation result. `video` is the current camera frame (for colour sampling). */
  update(seg, video) {
    if (!seg || !this.W) return;
    if (seg.version === this.segVersion) return;
    this.segVersion = seg.version;
    const { aw, ah } = this;
    const cat = downsampleCategories(seg.cat, seg.w, seg.h, aw, ah);
    this.cat = cat;

    const clothes = keepLargestBlobs(classAlpha(cat, [CLASS.CLOTHES]), aw, ah, 0.2);
    const faceHair = classAlpha(cat, [CLASS.HAIR, CLASS.FACE_SKIN]);
    const skin = classAlpha(cat, [CLASS.BODY_SKIN]);
    const safe = safeBackground(cat, aw, ah, 5); // wide margin: only learn background well away from the person (no ghosts)
    // grow the clothes mask: mixed edge pixels (cuff/skin, collar/neck) must not leak the old colour
    // grow by ~6 real pixels whatever the frame size: the segmenter's mask edge is only accurate to a few pixels
    const clothesGrown = dilate(clothes, aw, ah, Math.max(1, Math.round((6 * aw) / this.W)));
    // every mask that is stretched up to full size is softened first: no square stair-steps along hands/sleeves
    this._putAlpha(this.mClothes, smoothMask(clothesGrown, aw, ah));
    this.clothesBox = this._fullBox(maskBounds(clothesGrown, aw, ah));
    this._putAlpha(this.mFaceHair, smoothMask(dilate(faceHair, aw, ah, 1), aw, ah));
    // eroded: skin-class pixels at a clothing boundary are colour-contaminated, so do not redraw them
    this._putAlpha(this.mSkin, smoothMask(erode(skin, aw, ah, 1), aw, ah));
    this._putAlpha(this.mSkinRaw, smoothMask(skin, aw, ah)); // hands: full mask, so fingers are not shrunk and fringed
    // neck / face / hair with thin slits closed: no gap between the neck cut-out and the collar
    const nk = new Uint8Array(aw * ah);
    for (let i = 0; i < nk.length; i++) nk[i] = skin[i] || faceHair[i] ? 255 : 0;
    this._putAlpha(this.mNeckSrc, smoothMask(closeMask(nk, aw, ah, 2), aw, ah));
    const front = new Uint8Array(aw * ah);
    for (let i = 0; i < front.length; i++) front[i] = faceHair[i] || skin[i] ? 255 : 0;
    this.frontBox = this._fullBox(maskBounds(front, aw, ah));
    // a pixel only feeds the learned background once it has stayed clear of the person for several results in a
    // row: a fast-moving arm can never leave a ghost of itself in the plate
    if (!this.safeCount || this.safeCount.length !== safe.length) this.safeCount = new Uint8Array(safe.length);
    const stable = new Uint8Array(safe.length);
    for (let i = 0; i < safe.length; i++) {
      this.safeCount[i] = safe[i] ? Math.min(255, this.safeCount[i] + 1) : 0;
      stable[i] = this.safeCount[i] >= 4 ? 255 : 0;
    }
    this._putAlpha(this.mSafe, stable);

    // sample the scene at working size: skin colour, background brightness
    this.low.ctx.drawImage(video, 0, 0, aw, ah);
    const px = this.low.ctx.getImageData(0, 0, aw, ah).data;
    const skinMask = classAlpha(cat, [CLASS.BODY_SKIN, CLASS.FACE_SKIN]);
    const sk = medianColor(px, skinMask, 25);
    if (sk) this.skin = this.skin.map((v, i) => v + (sk[i] - v) * 0.15);
    this._updateColorSkin(px);
    const bl = meanLuma(px, safe);
    if (bl != null) this.bgLuma += (bl - this.bgLuma) * 0.1;
    this._updateLight(px, safe, aw, ah);

    let nc = 0;
    for (let i = 0; i < clothes.length; i++) if (clothes[i]) nc++;
    this.stats.clothesPct = (100 * nc) / clothes.length;

    this.updates++;
    if (this.updates % 3 === 1) this._updatePlate(video);
    if (this.updates % 12 === 1) this._updateFallback();
    this.ready = true;
  }

  /**
   * Width (full-res px) of the person's OWN clothes around the chest, from the segmenter, or 0 when unknown.
   * Used to size the garment so it is never narrower than what it has to cover.
   * cx, cy: neck/shoulder-mid in frame px; sw: shoulder width in px.
   */
  ownClothesWidth(cx, cy, sw) {
    if (!this.cat || !this.W) return 0;
    const { aw, ah } = this;
    const r = aw / this.W;
    const widths = [];
    const y0 = Math.max(0, Math.floor((cy + 0.25 * sw) * r));
    const y1 = Math.min(ah - 1, Math.ceil((cy + 0.9 * sw) * r));
    const xa = Math.max(0, Math.floor((cx - 1.25 * sw) * r));
    const xb = Math.min(aw - 1, Math.ceil((cx + 1.25 * sw) * r));
    for (let y = y0; y <= y1; y++) {
      let lo = -1;
      let hi = -1;
      for (let x = xa; x <= xb; x++) {
        if (this.cat[y * aw + x] === CLASS.CLOTHES) {
          if (lo < 0) lo = x;
          hi = x;
        }
      }
      if (lo >= 0 && hi - lo > 4) widths.push((hi - lo + 1) / r);
    }
    if (widths.length < 4) return 0;
    widths.sort((p, q) => p - q);
    return widths[widths.length >> 1];
  }

  _updatePlate(video) {
    const { W, H } = this;
    const t = this.plateTmp;
    t.ctx.globalCompositeOperation = 'source-over';
    t.ctx.clearRect(0, 0, W, H);
    t.ctx.drawImage(video, 0, 0, W, H);
    t.ctx.globalCompositeOperation = 'destination-in';
    t.ctx.drawImage(this.mSafe.c, 0, 0, W, H);
    t.ctx.globalCompositeOperation = 'source-over';
    this.plate.ctx.drawImage(t.c, 0, 0);
  }

  _updateFallback() {
    const { aw, ah } = this;
    this.plateLow.ctx.clearRect(0, 0, aw, ah);
    this.plateLow.ctx.drawImage(this.plate.c, 0, 0, aw, ah);
    const img = this.plateLow.ctx.getImageData(0, 0, aw, ah);
    const known = new Uint8Array(aw * ah);
    let nk = 0;
    for (let i = 0; i < known.length; i++) {
      if (img.data[i * 4 + 3] > 200) {
        known[i] = 1;
        nk++;
      }
    }
    this.stats.plateKnownPct = (100 * nk) / known.length;
    if (nk) {
      inpaintRows(img.data, known, aw, ah);
      for (let i = 0; i < known.length; i++) img.data[i * 4 + 3] = 255;
      this.fallback.ctx.putImageData(img, 0, 0);
    }
  }

  /**
   * Skin-coloured pixels of the whole frame, by chroma distance to the person's measured skin colour (a grey/white
   * shirt has no skin chroma, so it is never matched). Used ONLY inside the hand zones, so a finger that the segmenter
   * labelled as clothes still gets restored: the whole hand shows, not a fragment.
   */
  _updateColorSkin(px) {
    const { aw, ah } = this;
    const [r0, g0, b0] = this.skin;
    const cb0 = -0.169 * r0 - 0.331 * g0 + 0.5 * b0;
    const cr0 = 0.5 * r0 - 0.419 * g0 - 0.081 * b0;
    const y0 = 0.299 * r0 + 0.587 * g0 + 0.114 * b0;
    const m = new Uint8Array(aw * ah);
    for (let i = 0; i < m.length; i++) {
      const r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2];
      const cb = -0.169 * r - 0.331 * g + 0.5 * b;
      const cr = 0.5 * r - 0.419 * g - 0.081 * b;
      const y = 0.299 * r + 0.587 * g + 0.114 * b;
      const dcb = cb - cb0, dcr = cr - cr0;
      if (dcb * dcb + dcr * dcr < 22 * 22 && y > 0.3 * y0 && y < 1.55 * y0) m[i] = 255;
    }
    this._putAlpha(this.mColorSkin, smoothMask(closeMask(m, aw, ah, 1), aw, ah));
  }

  /** Real hand pixels: segmenter skin plus skin-coloured pixels, both limited to the hand zones. Result in tmpH. */
  _handMask() {
    const h = this.tmpH || (this.tmpH = mk(this.aw, this.ah));
    h.ctx.globalCompositeOperation = 'source-over';
    h.ctx.clearRect(0, 0, this.aw, this.ah);
    h.ctx.drawImage(this.mSkinRaw.c, 0, 0);
    h.ctx.drawImage(this.mColorSkin.c, 0, 0);
    h.ctx.globalCompositeOperation = 'destination-in';
    h.ctx.drawImage(this.zHand.c, 0, 0);
    h.ctx.globalCompositeOperation = 'source-over';
    return h;
  }

  /** Colour cast, 2D light direction (left/right & top/bottom) and camera black-level floor from background pixels. */
  _updateLight(px, safe, aw, ah) {
    let r = 0, g = 0, b = 0, n = 0, lSum = 0, lN = 0, rSum = 0, rN = 0, tSum = 0, tN = 0, bSum = 0, bN = 0;
    let minLuma = 1;
    const halfX = aw >> 1;
    const halfY = ah >> 1;
    for (let y = 0; y < ah; y += 2) {
      for (let x = 0; x < aw; x += 2) {
        const i = y * aw + x;
        if (!safe[i]) continue;
        const R = px[i * 4], G = px[i * 4 + 1], B = px[i * 4 + 2];
        r += R; g += G; b += B; n++;
        const Y = 0.2126 * R + 0.7152 * G + 0.0722 * B;
        if (Y / 255 < minLuma) minLuma = Y / 255;
        if (x < halfX) { lSum += Y; lN++; } else { rSum += Y; rN++; }
        if (y < halfY) { tSum += Y; tN++; } else { bSum += Y; bN++; }
      }
    }
    if (n < 40) return;
    const mean = (r + g + b) / (3 * n) || 1;
    const tint = [r, g, b].map((c) => Math.min(1.14, Math.max(0.86, 1 + 0.65 * (c / n / mean - 1))));
    let dirX = 0;
    if (lN > 20 && rN > 20) {
      const L = lSum / lN, Rr = rSum / rN;
      dirX = Math.max(-0.65, Math.min(0.65, ((Rr - L) / ((L + Rr) / 2 + 1)) * 1.55));
    }
    let dirY = 0.25;
    if (tN > 20 && bN > 20) {
      const T = tSum / tN, Btm = bSum / bN;
      dirY = Math.max(-0.6, Math.min(0.6, ((T - Btm) / ((T + Btm) / 2 + 1)) * 1.4));
    }
    const blackFloor = Math.max(0.01, Math.min(0.16, minLuma * 0.75));
    const a = 0.08;
    this.light.tint = this.light.tint.map((v, i) => v + (tint[i] - v) * a);
    this.light.dirX += (dirX - this.light.dirX) * a;
    this.light.dirY += (dirY - this.light.dirY) * a;
    this.light.blackFloor += (blackFloor - this.light.blackFloor) * a;
  }

  /** What the shader needs to make the garment look lit and photographed like the room. */
  lightInfo() {
    // dim rooms give noisier webcam pictures
    const noise = Math.min(0.04, 0.006 + 0.034 * Math.pow(Math.max(0, 1 - this.bgLuma * 1.6), 1.5));
    return { tint: this.light.tint, dirX: this.light.dirX, dirY: this.light.dirY, blackFloor: this.light.blackFloor, noise };
  }

  /**
   * Tight contact shadow of the garment onto the visible skin (neck under the collar, arm under the sleeve hem).
   * Only skin pixels receive it, so nothing else in the picture is touched or blurred.
   */
  drawContactShadow(ctx, garmentCanvas, W, H, sw, strength = 1) {
    if (!this.ready || strength <= 0) return;
    const L = this.layer;
    const box = { x: 0, y: 0, w: W, h: H };
    const dirX = this.light.dirX;
    const passes = [
      { blur: Math.max(1, sw * 0.009), dx: -dirX * sw * 0.005, dy: sw * 0.012, alpha: Math.min(0.65, 0.42 * strength) },
      { blur: Math.max(2, sw * 0.025), dx: -dirX * sw * 0.014, dy: sw * 0.022, alpha: Math.min(0.45, 0.2 * strength) },
    ];
    for (const p of passes) {
      L.ctx.save();
      L.ctx.setTransform(1, 0, 0, 1, 0, 0);
      L.ctx.globalCompositeOperation = 'source-over';
      L.ctx.clearRect(0, 0, W, H);
      L.ctx.filter = `blur(${p.blur.toFixed(1)}px)`;
      L.ctx.drawImage(garmentCanvas, p.dx, p.dy, W, H);
      L.ctx.filter = 'none';
      L.ctx.globalCompositeOperation = 'source-in';
      L.ctx.fillStyle = `rgba(20,10,5,${p.alpha})`;
      L.ctx.fillRect(0, 0, W, H);
      L.ctx.globalCompositeOperation = 'destination-in';
      this._blitMask(L.ctx, this.mSkinRaw.c, box);
      L.ctx.restore();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(L.c, 0, 0, W, H);
    }
  }

  /**
   * Your head and hair shade the shoulders and collar: a soft shadow cast down (and away from the light) onto the
   * garment. Without it the shirt looks pasted on; with it the collar sits "under" your chin.
   */
  drawHeadShadow(ctx, garmentCanvas, W, H, sw, strength = 1) {
    if (!this.ready || strength <= 0) return;
    const L = this.layer;
    const dirX = this.light.dirX;
    const dyMul = 1 + Math.max(-0.3, Math.min(0.45, this.light.dirY * 0.6));
    const passes = [
      { blur: Math.max(2, sw * 0.05), dx: -dirX * sw * 0.022, dy: sw * 0.068 * dyMul, alpha: Math.min(0.55, 0.34 * strength) },
      { blur: Math.max(1, sw * 0.014), dx: 0, dy: sw * 0.018, alpha: Math.min(0.42, 0.22 * strength) },
    ];
    for (const p of passes) {
      L.ctx.save();
      L.ctx.setTransform(1, 0, 0, 1, 0, 0);
      L.ctx.globalCompositeOperation = 'source-over';
      L.ctx.clearRect(0, 0, W, H);
      L.ctx.filter = `blur(${p.blur.toFixed(1)}px)`;
      this._blitLow(L.ctx, this.mFaceHair.c, { x: 0, y: 0, w: W, h: H });
      L.ctx.filter = 'none';
      L.ctx.globalCompositeOperation = 'copy';
      L.ctx.drawImage(L.c, p.dx, p.dy);
      L.ctx.globalCompositeOperation = 'source-in';
      L.ctx.fillStyle = `rgba(14,10,10,${p.alpha})`;
      L.ctx.fillRect(0, 0, W, H);
      L.ctx.globalCompositeOperation = 'destination-in';
      L.ctx.drawImage(garmentCanvas, 0, 0, W, H);
      L.ctx.restore();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(L.c, 0, 0, W, H);
    }
  }

  /**
   * Your hand/forearm lies ON the cloth: a soft shadow of it falls onto the garment (tight contact shadow + a wider,
   * fainter one offset away from the light). Only garment pixels receive it; the real hand is restored on top afterwards.
   */
  drawHandShadow(ctx, garmentCanvas, W, H, sw, body, short, strength = 1) {
    if (!this.ready || !this.frontBox || strength <= 0) return;
    const zones = bodyZones(body, short);
    if (!zones.handZones.length && !zones.forearmZones.length) return;
    this._drawZones(this.zFront, zones, 'front');
    this._drawZones(this.zHand, zones, 'hand');
    const a = this.tmpA;
    a.ctx.globalCompositeOperation = 'source-over';
    a.ctx.clearRect(0, 0, this.aw, this.ah);
    a.ctx.drawImage(this.mSkin.c, 0, 0);
    a.ctx.globalCompositeOperation = 'destination-in';
    a.ctx.drawImage(this.zFront.c, 0, 0);
    a.ctx.globalCompositeOperation = 'source-over';
    a.ctx.drawImage(this._handMask().c, 0, 0);
    const L = this.layer;
    const box = { x: 0, y: 0, w: W, h: H };
    const dirX = this.light.dirX; // light from the right => shadow falls left
    const passes = [
      { blur: Math.max(1, sw * 0.008), dx: 0, dy: sw * 0.006, alpha: Math.min(0.65, 0.45 * strength) }, // contact
      { blur: Math.max(2, sw * 0.03), dx: -dirX * sw * 0.032, dy: sw * 0.035, alpha: Math.min(0.45, 0.28 * strength) }, // soft cast
    ];
    for (const p of passes) {
      L.ctx.save();
      L.ctx.setTransform(1, 0, 0, 1, 0, 0);
      L.ctx.globalCompositeOperation = 'source-over';
      L.ctx.clearRect(0, 0, W, H);
      L.ctx.filter = `blur(${p.blur.toFixed(1)}px)`;
      this._blitLow(L.ctx, a.c, box); // soft mask scaled to full size
      L.ctx.filter = 'none';
      // shift the shadow, paint it dark, then keep only where the garment is
      L.ctx.globalCompositeOperation = 'copy';
      L.ctx.drawImage(L.c, p.dx, p.dy);
      L.ctx.globalCompositeOperation = 'source-in';
      L.ctx.fillStyle = `rgba(18,12,10,${p.alpha})`;
      L.ctx.fillRect(0, 0, W, H);
      L.ctx.globalCompositeOperation = 'destination-in';
      L.ctx.drawImage(garmentCanvas, 0, 0, W, H);
      L.ctx.restore();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(L.c, 0, 0, W, H);
    }
  }

  lightGain() {
    return Math.min(1.1, Math.max(0.6, 0.55 + 0.9 * this.bgLuma));
  }

  _drawZones(target, zones, kind) {
    const { ctx } = target;
    const sx = this.aw / this.W;
    const sy = this.ah / this.H;
    ctx.save();
    ctx.setTransform(sx, 0, 0, sy, 0, 0);
    ctx.clearRect(0, 0, this.W, this.H);
    ctx.fillStyle = '#fff';
    ctx.strokeStyle = '#fff';
    ctx.lineCap = 'round';
    const capsule = (c) => {
      if (c.flat) {
        // flat (square) start perpendicular to the arm, round end at b: no cap poking above the shoulder
        const dx = c.b.x - c.a.x;
        const dy = c.b.y - c.a.y;
        const len = Math.hypot(dx, dy) || 1;
        const nx = (-dy / len) * c.r;
        const ny = (dx / len) * c.r;
        ctx.beginPath();
        ctx.moveTo(c.a.x + nx, c.a.y + ny);
        ctx.lineTo(c.b.x + nx, c.b.y + ny);
        ctx.lineTo(c.b.x - nx, c.b.y - ny);
        ctx.lineTo(c.a.x - nx, c.a.y - ny);
        ctx.closePath();
        ctx.fill();
        ctx.beginPath();
        ctx.arc(c.b.x, c.b.y, c.r, 0, Math.PI * 2);
        ctx.fill();
        return;
      }
      ctx.lineWidth = c.r * 2;
      ctx.beginPath();
      ctx.moveTo(c.a.x, c.a.y);
      ctx.lineTo(c.b.x, c.b.y);
      ctx.stroke();
    };
    if (kind === 'arm') {
      zones.armCapsules.forEach(capsule);
    } else if (kind === 'skin') {
      zones.armCapsules.forEach(capsule);
      ctx.beginPath();
      zones.chest.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
      ctx.closePath();
      ctx.fill();
    } else if (kind === 'hand') {
      for (const h of zones.handZones) {
        ctx.beginPath();
        ctx.arc(h.c.x, h.c.y, h.r, 0, Math.PI * 2);
        ctx.fill();
      }
    } else {
      zones.forearmZones.forEach(capsule);
      for (const h of zones.handZones) {
        ctx.beginPath();
        ctx.arc(h.c.x, h.c.y, h.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();
  }

  /** Load the real human skin photo (public/textures/skin.jpg): its fine detail is what the painted arm skin is made of. */
  loadSkinTexture(url) {
    if (typeof Image === 'undefined') return;
    const img = new Image();
    img.onload = () => {
      try {
        this._buildSkinTile(img);
      } catch {}
    };
    img.src = url;
  }

  /**
   * High-pass the photo (keep pores, fine lines and tiny highlights, drop its colour and lighting), amplify, and mirror it
   * 2x2 so that tiling has no visible seams. It is later laid over the person's OWN skin colour with soft-light, so the
   * arm keeps the person's tone and gets real human texture.
   */
  _buildSkinTile(img) {
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    const g = mk(w, h, true);
    g.ctx.drawImage(img, 0, 0);
    const src = g.ctx.getImageData(0, 0, w, h);
    const blurC = mk(w, h, true);
    blurC.ctx.filter = 'blur(9px)';
    blurC.ctx.drawImage(g.c, 0, 0);
    blurC.ctx.filter = 'none';
    const bl = blurC.ctx.getImageData(0, 0, w, h).data;
    const out = g.ctx.createImageData(w, h);
    for (let i = 0; i < w * h; i++) {
      const y = 0.299 * src.data[i * 4] + 0.587 * src.data[i * 4 + 1] + 0.114 * src.data[i * 4 + 2];
      const b = 0.299 * bl[i * 4] + 0.587 * bl[i * 4 + 1] + 0.114 * bl[i * 4 + 2];
      const v = Math.max(0, Math.min(255, 128 + (y - b) * 3.2));
      out.data[i * 4] = out.data[i * 4 + 1] = out.data[i * 4 + 2] = v;
      out.data[i * 4 + 3] = 255;
    }
    const d = mk(w, h);
    d.ctx.putImageData(out, 0, 0);
    const tile = mk(2 * w, 2 * h);
    for (const [fx, fy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      tile.ctx.save();
      tile.ctx.translate(fx ? 2 * w : 0, fy ? 2 * h : 0);
      tile.ctx.scale(fx ? -1 : 1, fy ? -1 : 1);
      tile.ctx.drawImage(d.c, 0, 0);
      tile.ctx.restore();
    }
    this.skinTile = tile;
  }

  /**
   * Paint real-looking skin where `maskLow` (working-size alpha) is set: the person's own skin colour, a soft round
   * shading toward the limb edges, real skin texture, and the camera's grain. `anchor` pins the texture to the body.
   */
  _paintSkin(ctx, maskLow, bx, sw, anchor) {
    const L = this.layer;
    L.ctx.setTransform(1, 0, 0, 1, 0, 0);
    L.ctx.globalCompositeOperation = 'source-over';
    L.ctx.globalAlpha = 1;
    L.ctx.clearRect(bx.x, bx.y, bx.w, bx.h);
    const tinted = this.skin.map((v, i) => Math.max(0, Math.min(255, Math.round(v * (0.4 + 0.6 * (this.light.tint[i] ?? 1))))));
    L.ctx.fillStyle = `rgb(${tinted.join(',')})`;
    L.ctx.fillRect(bx.x, bx.y, bx.w, bx.h);
    // subtle directional room light gradient across the painted skin so arms/chest match room lighting
    const dirX = this.light.dirX || 0;
    if (Math.abs(dirX) > 0.04) {
      const grad = L.ctx.createLinearGradient(bx.x, bx.y, bx.x + bx.w, bx.y);
      const hi = `rgba(255,245,235,${Math.min(0.14, Math.abs(dirX) * 0.2)})`;
      const lo = `rgba(25,15,10,${Math.min(0.14, Math.abs(dirX) * 0.2)})`;
      grad.addColorStop(0, dirX > 0 ? lo : hi);
      grad.addColorStop(1, dirX > 0 ? hi : lo);
      L.ctx.fillStyle = grad;
      L.ctx.fillRect(bx.x, bx.y, bx.w, bx.h);
    }
    this._shadeRound(L.ctx, maskLow, bx);
    if (this.skinTile) {
      const pat = L.ctx.createPattern(this.skinTile.c, 'repeat');
      const k = (1.1 * sw) / (this.skinTile.c.width / 2); // one photo spans about a shoulder width
      if (pat && pat.setTransform) pat.setTransform(new DOMMatrix().translate(anchor?.x || 0, anchor?.y || 0).scale(k));
      L.ctx.save();
      L.ctx.globalCompositeOperation = 'soft-light';
      L.ctx.globalAlpha = 0.9;
      L.ctx.fillStyle = pat;
      L.ctx.fillRect(bx.x, bx.y, bx.w, bx.h);
      L.ctx.restore();
      this._applyGrain(L.ctx, bx, 0.12);
    } else {
      this._applyGrain(L.ctx, bx, 0.22);
    }
    L.ctx.globalCompositeOperation = 'destination-in';
    this._blitMask(L.ctx, maskLow.c, bx);
    L.ctx.globalCompositeOperation = 'source-over';
    ctx.drawImage(L.c, bx.x, bx.y, bx.w, bx.h, bx.x, bx.y, bx.w, bx.h);
  }

  /** Step 2: hide the user's own clothing. `ctx` is the scene (already holding the camera frame). */
  replaceOwnClothes(ctx, body, short, reach = null) {
    const bx = this.clothesBox;
    if (!this.ready || !bx) return;
    const zones = bodyZones(body, short, reach);

    // ARMS: with a short-sleeved garment, your own sleeve on the arm is replaced by real-looking skin (own skin
    // colour + real skin texture) along the WHOLE arm, shoulder to wrist; the garment sleeve is drawn over its top part.
    // with a known sleeve reach: skin along the part of the arm BEYOND the garment sleeve, even if the sleeve is not short
    const armZones = { ...zones, armCapsules: reach ? zones.skinArm : zones.armCapsules.filter((c) => short[c.idx]) };
    if (armZones.armCapsules.length) {
      this._drawZones(this.zSkin, armZones, 'arm');
      const a = this.tmpA;
      a.ctx.globalCompositeOperation = 'source-over';
      a.ctx.clearRect(0, 0, this.aw, this.ah);
      a.ctx.drawImage(this.mClothes.c, 0, 0);
      a.ctx.globalCompositeOperation = 'destination-in';
      a.ctx.drawImage(this.zSkin.c, 0, 0);
      a.ctx.globalCompositeOperation = 'source-over';
      this._paintSkin(ctx, a, bx, body.shoulderWidth, body.shoulderMid);
    }
    if (!this.repaint) return; // clean mode: nothing else is repainted, so nothing can blur

    // 'hide old clothes' mode: own clothing outside the body zones becomes background (learned plate)
    this._drawZones(this.zSkin, zones, 'skin');
    const b = this.tmpB; // background part
    b.ctx.globalCompositeOperation = 'source-over';
    b.ctx.clearRect(0, 0, this.aw, this.ah);
    b.ctx.drawImage(this.mClothes.c, 0, 0);
    b.ctx.globalCompositeOperation = 'destination-out';
    b.ctx.drawImage(this.zSkin.c, 0, 0);
    b.ctx.globalCompositeOperation = 'source-over';
    const L = this.layer;
    L.ctx.globalCompositeOperation = 'source-over';
    L.ctx.clearRect(bx.x, bx.y, bx.w, bx.h);
    L.ctx.imageSmoothingEnabled = true;
    this._blitLow(L.ctx, this.fallback.c, bx);
    this._applyGrain(L.ctx, bx, 0.25);
    L.ctx.drawImage(this.plate.c, bx.x, bx.y, bx.w, bx.h, bx.x, bx.y, bx.w, bx.h);
    L.ctx.globalCompositeOperation = 'destination-in';
    this._blitMask(L.ctx, b.c, bx);
    L.ctx.globalCompositeOperation = 'source-over';
    ctx.drawImage(L.c, bx.x, bx.y, bx.w, bx.h, bx.x, bx.y, bx.w, bx.h);
  }

  /** Darken the skin fill toward the edges of its region so an arm reads as a rounded limb, not a flat shape. */
  _shadeRound(ctx, maskLow, bx) {
    const { aw, ah } = this;
    const d = this.tmpC || (this.tmpC = mk(aw, ah));
    d.ctx.globalCompositeOperation = 'source-over';
    d.ctx.filter = 'none';
    d.ctx.clearRect(0, 0, aw, ah);
    d.ctx.fillStyle = `rgb(${this.skin.map((v) => Math.round(v * 0.5)).join(',')})`; // a darker skin tone, never black
    d.ctx.fillRect(0, 0, aw, ah);
    d.ctx.globalCompositeOperation = 'destination-out';
    d.ctx.filter = `blur(${Math.max(2, Math.round(this.aw / 70))}px)`; // interior stays opaque, edges fall off
    d.ctx.drawImage(maskLow.c, 0, 0);
    d.ctx.filter = 'none';
    d.ctx.globalCompositeOperation = 'source-over';
    ctx.save();
    ctx.globalAlpha = 0.3;
    this._blitLow(ctx, d.c, bx);
    ctx.restore();
  }

  /** Step 4: head, hair, hands (and a bare forearm) go back on top of the garment. */
  restoreFront(ctx, video, body, short) {
    const fb = this.frontBox;
    if (!this.ready || !fb) return;
    const zones = bodyZones(body, short);
    this._drawZones(this.zFront, zones, 'front');
    this._drawZones(this.zHand, zones, 'hand');

    // front mask = faceHair ∪ (bodySkin ∩ frontZones) ∪ (fullSkin ∩ handZones)
    const a = this.tmpA;
    a.ctx.globalCompositeOperation = 'source-over';
    a.ctx.clearRect(0, 0, this.aw, this.ah);
    a.ctx.drawImage(this.mSkin.c, 0, 0);
    a.ctx.globalCompositeOperation = 'destination-in';
    a.ctx.drawImage(this.zFront.c, 0, 0);
    a.ctx.globalCompositeOperation = 'source-over';
    a.ctx.drawImage(this._handMask().c, 0, 0);
    a.ctx.drawImage(this.mFaceHair.c, 0, 0);
    const L = this.layer;
    L.ctx.globalCompositeOperation = 'source-over';
    L.ctx.clearRect(fb.x, fb.y, fb.w, fb.h);
    L.ctx.drawImage(video, fb.x, fb.y, fb.w, fb.h, fb.x, fb.y, fb.w, fb.h);
    L.ctx.globalCompositeOperation = 'destination-in';
    this._blitMask(L.ctx, a.c, fb);
    L.ctx.globalCompositeOperation = 'source-over';
    ctx.drawImage(L.c, fb.x, fb.y, fb.w, fb.h, fb.x, fb.y, fb.w, fb.h);
    // your own sleeve on a forearm/hand that is in front of the garment: drawn as skin (own colour + real texture)
    if (zones.forearmZones.length) {
      const c = this.tmpB;
      c.ctx.globalCompositeOperation = 'source-over';
      c.ctx.clearRect(0, 0, this.aw, this.ah);
      c.ctx.drawImage(this.mClothes.c, 0, 0);
      c.ctx.globalCompositeOperation = 'destination-in';
      c.ctx.drawImage(this.zFront.c, 0, 0);
      c.ctx.globalCompositeOperation = 'source-over';
      this._paintSkin(ctx, c, this.clothesBox || fb, body.shoulderWidth, body.shoulderMid);
    }
  }

  /**
   * Put the person's neck IN FRONT of the inside-back collar. Call after the back layer is drawn and
   * before the front garment. `snap` is the scene copied before any garment was drawn; `backLayer`'s
   * alpha limits the effect to the neck opening, so nothing else is touched.
   */
  drawNeck(ctx, snap, backLayer, box) {
    if (!this.ready || !box) return;
    const { W, H, aw, ah } = this;
    const n = this.mNeck;
    n.ctx.globalCompositeOperation = 'source-over';
    n.ctx.clearRect(0, 0, aw, ah);
    n.ctx.drawImage(this.mNeckSrc.c, 0, 0);
    // only the real neck/face/hair goes in front of the inside-back collar (no painted chest any more)

    const L = this.layer;
    L.ctx.setTransform(1, 0, 0, 1, 0, 0);
    L.ctx.globalCompositeOperation = 'source-over';
    L.ctx.clearRect(0, 0, W, H);
    L.ctx.drawImage(snap, 0, 0, W, H);
    L.ctx.globalCompositeOperation = 'destination-in';
    L.ctx.save();
    if (this.crisp) L.ctx.filter = 'url(#crispAlpha)';
    L.ctx.drawImage(n.c, 0, 0, W, H);
    L.ctx.restore();
    // The back layer's edge pixels are partly transparent. Stack it a few times so its alpha saturates
    // (1-(1-a)^4), otherwise the neck would be restored half-transparent along that edge (a visible seam).
    if (!this.sat) this.sat = mk(W, H);
    if (this.sat.c.width !== W || this.sat.c.height !== H) this.sat = mk(W, H);
    const S = this.sat.ctx;
    S.globalCompositeOperation = 'source-over';
    S.clearRect(box.x, box.y, box.w, box.h);
    for (let i = 0; i < 4; i++) S.drawImage(backLayer, box.x, box.y, box.w, box.h, box.x, box.y, box.w, box.h);
    L.ctx.drawImage(this.sat.c, 0, 0, W, H);
    L.ctx.globalCompositeOperation = 'source-over';
    ctx.drawImage(L.c, box.x, box.y, box.w, box.h, box.x, box.y, box.w, box.h);
  }
}
