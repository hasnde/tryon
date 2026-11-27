// Canvas rendering.
//
// All compositing happens on an off-screen SCENE canvas in raw camera coordinates (camera native
// resolution, never mirrored), so landmark/garment math is in true camera pixels and nothing is
// distorted. present() then copies the scene to the visible canvas, mirrored for a selfie view.
// CSS scales the visible canvas to the window, keeping the aspect ratio.
// The debug overlay (landmarks, boxes) is drawn on the visible canvas through the same mirror
// transform, so it lines up with the scene.

import { LM, garmentToFrame } from './fit.js';
import { drawGarmentMesh } from './clothRender.js';
import { GLGarment } from './glMesh.js';

export class Renderer {
  constructor(canvas) {
    this.canvas = canvas; // visible
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.scene = document.createElement('canvas');
    this.sctx = this.scene.getContext('2d', { alpha: false });
    this.layer = document.createElement('canvas'); // garment layer (transparent)
    this.lctx = this.layer.getContext('2d');
    this.mirror = true;
    this.garment = null; // { canvas, info, mesh }
    this.gl = null; // WebGL mesh renderer (null => Canvas 2D fallback)
    this.glBack = null; // second GL renderer for the inside-back-of-collar texture
    this.backLayer = document.createElement('canvas'); // inside-back layer (transparent); its alpha clips the neck
    this.bctx = this.backLayer.getContext('2d');
    this.snap = document.createElement('canvas'); // copy of the scene before any garment is drawn
    this.rawFrame = document.createElement('canvas'); // untouched camera frame for before/after compare mirror
    this.rctx = this.rawFrame.getContext('2d', { alpha: false });
    this.useGL = true;
    this.backend = 'canvas2d';
  }

  /** Match all canvases to the video's native size (handles any camera resolution). */
  resizeToVideo(video) {
    const w = video.videoWidth;
    const h = video.videoHeight;
    if (!w || !h) return false;
    if (this.scene.width !== w || this.scene.height !== h) {
      for (const c of [this.canvas, this.scene, this.layer, this.backLayer, this.snap, this.rawFrame]) {
        c.width = w;
        c.height = h;
      }
    }
    this.gl?.resize(w, h);
    this.glBack?.resize(w, h);
    return true;
  }

  setGarment(garment) {
    this.garment = garment;
    this.backend = 'canvas2d';
    if (garment?.mesh && this.useGL) {
      try {
        this.gl = this.gl || new GLGarment();
        this.gl.resize(this.scene.width, this.scene.height);
        this.gl.setMesh(garment.mesh, garment.canvas);
        if (garment.backCanvas) {
          this.glBack = this.glBack || new GLGarment();
          this.glBack.resize(this.scene.width, this.scene.height);
          this.glBack.setMesh(garment.mesh, garment.backCanvas);
        }
        this.backend = 'webgl';
      } catch (err) {
        console.warn('WebGL garment renderer unavailable, using Canvas 2D:', err.message);
        this.gl = null;
        this.glBack = null;
      }
    }
  }

  /** Bounding box (frame px, clamped) of the deformed mesh plus padding. */
  _box(pos, pad) {
    const n = this.garment.mesh.n;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (let i = 0; i < n; i++) {
      const x = pos[i * 2];
      const y = pos[i * 2 + 1];
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    if (!Number.isFinite(x0)) return null;
    x0 = Math.max(0, Math.floor(x0 - pad));
    y0 = Math.max(0, Math.floor(y0 - pad));
    x1 = Math.min(this.scene.width, Math.ceil(x1 + pad));
    y1 = Math.min(this.scene.height, Math.ceil(y1 + pad));
    return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
  }

  /** Copy the scene (camera frame + hidden own clothes, no garment yet) for the neck-in-front step. */
  snapshotScene() {
    const c = this.snap.getContext('2d');
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.globalCompositeOperation = 'source-over';
    c.drawImage(this.scene, 0, 0);
  }

  /**
   * Draw the INSIDE BACK of the collar (the back neckband seen through the neck opening) onto the
   * scene and keep it in this.backLayer. Returns its box, or null if the garment has none.
   */
  drawGarmentBack(pos, opts = {}) {
    const g = this.garment;
    if (!g?.mesh || !g.backCanvas) return null;
    const box = this._box(pos, 4);
    if (!box) return null;
    const { bctx, backLayer } = this;
    bctx.setTransform(1, 0, 0, 1, 0, 0);
    bctx.clearRect(0, 0, backLayer.width, backLayer.height);
    if (this.glBack && !this.glBack.lost && this.glBack.draw(pos, opts.vertShade, opts.gain ?? 1)) {
      bctx.drawImage(this.glBack.canvas, box.x, box.y, box.w, box.h, box.x, box.y, box.w, box.h);
    } else {
      drawGarmentMesh(bctx, g.backCanvas, g.mesh, pos, { vertShade: opts.vertShade, gain: opts.gain, box });
    }
    this.sctx.setTransform(1, 0, 0, 1, 0, 0);
    this.sctx.drawImage(backLayer, box.x, box.y, box.w, box.h, box.x, box.y, box.w, box.h);
    return box;
  }

  drawVideo(video, saveRaw = false) {
    this.sctx.setTransform(1, 0, 0, 1, 0, 0);
    this.sctx.globalCompositeOperation = 'source-over';
    this.sctx.drawImage(video, 0, 0, this.scene.width, this.scene.height);
    if (saveRaw) {
      this.rctx.setTransform(1, 0, 0, 1, 0, 0);
      this.rctx.globalCompositeOperation = 'source-over';
      this.rctx.drawImage(this.scene, 0, 0);
    }
  }

  /**
   * Draw the deformed garment onto the scene.
   * @param pos        mesh point positions (frame px)
   * @param opts       { vertShade, gain, shadowPx }
   */
  drawGarment(pos, opts = {}) {
    const g = this.garment;
    if (!g?.mesh) return;
    const { lctx, sctx, layer } = this;
    // bounding box of the deformed mesh (+ room for the shadow): everything below is limited to it
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (let i = 0; i < g.mesh.n; i++) {
      const x = pos[i * 2];
      const y = pos[i * 2 + 1];
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    if (!Number.isFinite(x0)) return;
    const pad = Math.ceil((opts.shadowPx || 0) * 3 + 4);
    x0 = Math.max(0, Math.floor(x0 - pad));
    y0 = Math.max(0, Math.floor(y0 - pad));
    x1 = Math.min(layer.width, Math.ceil(x1 + pad));
    y1 = Math.min(layer.height, Math.ceil(y1 + pad));
    const box = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    if (box.w <= 0 || box.h <= 0) return;

    let src = layer;
    if (this.gl && !this.gl.lost && this.gl.draw(pos, opts.vertShade, opts.gain ?? 1)) {
      src = this.gl.canvas;
      this.backend = 'webgl';
    } else {
      if (this.gl?.lost) this.gl = null; // context lost: stay on Canvas 2D from now on
      this.backend = 'canvas2d';
      lctx.setTransform(1, 0, 0, 1, 0, 0);
      lctx.clearRect(0, 0, layer.width, layer.height);
      drawGarmentMesh(lctx, g.canvas, g.mesh, pos, { vertShade: opts.vertShade, gain: opts.gain, box });
    }
    sctx.save();
    sctx.setTransform(1, 0, 0, 1, 0, 0);
    if (opts.shadowPx) this._drawSoftShadow(box, opts.shadowPx, src);
    sctx.drawImage(src, box.x, box.y, box.w, box.h, box.x, box.y, box.w, box.h);
    sctx.restore();
  }

  /**
   * Soft contact shadow under the garment. ctx.shadowBlur is very slow on large areas, so instead the
   * garment silhouette is shrunk, tinted and scaled back up with smoothing (a cheap blur).
   */
  _drawSoftShadow(box, px, src = this.layer) {
    const k = Math.min(12, Math.max(1, Math.round(px / 1.5)));
    const w = Math.max(1, Math.ceil(box.w / k));
    const h = Math.max(1, Math.ceil(box.h / k));
    if (!this._sh) this._sh = document.createElement('canvas');
    const sh = this._sh;
    if (sh.width !== w || sh.height !== h) {
      sh.width = w;
      sh.height = h;
    }
    const c = sh.getContext('2d');
    c.globalCompositeOperation = 'source-over';
    c.clearRect(0, 0, w, h);
    c.imageSmoothingEnabled = true;
    c.imageSmoothingQuality = 'medium';
    c.drawImage(src, box.x, box.y, box.w, box.h, 0, 0, w, h);
    c.globalCompositeOperation = 'source-in';
    c.fillStyle = 'rgba(0,0,0,0.24)';
    c.fillRect(0, 0, w, h);
    c.globalCompositeOperation = 'source-over';
    this.sctx.imageSmoothingEnabled = true;
    this.sctx.drawImage(sh, 0, 0, w, h, box.x, box.y + px * 0.3, w * k, h * k);
  }

  /** Copy the finished scene to the visible canvas (mirrored if selfie view is on, with optional split compare). */
  present(opts = null) {
    const { ctx, canvas } = this;
    const compare = !!opts?.compare;
    const splitPos = opts?.splitPos ?? 0.5;
    if (!compare) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      if (this.mirror) {
        ctx.translate(canvas.width, 0);
        ctx.scale(-1, 1);
      }
      ctx.drawImage(this.scene, 0, 0);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      return;
    }
    const sx = Math.max(0, Math.min(canvas.width, Math.round(canvas.width * splitPos)));
    // Left side: original untouched camera feed ("Before")
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.beginPath();
    ctx.rect(0, 0, sx, canvas.height);
    ctx.clip();
    if (this.mirror) {
      ctx.translate(canvas.width, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(this.rawFrame, 0, 0);
    ctx.restore();
    // Right side: virtual try-on result ("After")
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.beginPath();
    ctx.rect(sx, 0, canvas.width - sx, canvas.height);
    ctx.clip();
    if (this.mirror) {
      ctx.translate(canvas.width, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(this.scene, 0, 0);
    ctx.restore();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  _begin() {
    const { ctx, canvas } = this;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (this.mirror) {
      ctx.translate(canvas.width, 0);
      ctx.scale(-1, 1);
    }
  }

  /** Debug overlay: skeleton, key landmarks, torso quad, garment mesh outline and shoulder line. */
  drawDebug(landmarks, body, fit, connections, meshPos) {
    const { ctx, canvas } = this;
    const W = canvas.width;
    const H = canvas.height;
    const unit = Math.max(1, Math.min(W, H) / 480);
    ctx.save();
    this._begin();

    if (landmarks) {
      ctx.lineWidth = 2 * unit;
      ctx.strokeStyle = 'rgba(0,255,180,0.8)';
      ctx.beginPath();
      for (const c of connections || []) {
        const a = landmarks[c.start];
        const b = landmarks[c.end];
        if (!a || !b || (a.visibility ?? 1) < 0.4 || (b.visibility ?? 1) < 0.4) continue;
        ctx.moveTo(a.x * W, a.y * H);
        ctx.lineTo(b.x * W, b.y * H);
      }
      ctx.stroke();

      const key = {
        [LM.LEFT_SHOULDER]: '#ff5252',
        [LM.RIGHT_SHOULDER]: '#448aff',
        [LM.LEFT_ELBOW]: '#ff9800',
        [LM.RIGHT_ELBOW]: '#00bcd4',
        [LM.LEFT_WRIST]: '#ffeb3b',
        [LM.RIGHT_WRIST]: '#69f0ae',
        [LM.LEFT_HIP]: '#e040fb',
        [LM.RIGHT_HIP]: '#b388ff',
      };
      for (const [idx, color] of Object.entries(key)) {
        const l = landmarks[idx];
        if (!l) continue;
        ctx.globalAlpha = (l.visibility ?? 1) < 0.5 ? 0.35 : 1;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(l.x * W, l.y * H, 5 * unit, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    }

    if (body?.ok) {
      ctx.lineWidth = 2 * unit;
      ctx.strokeStyle = body.hipsEstimated ? 'rgba(255,200,0,0.9)' : 'rgba(255,255,255,0.9)';
      ctx.setLineDash(body.hipsEstimated ? [8 * unit, 6 * unit] : []);
      const rs = body.rightShoulder;
      const ls = body.leftShoulder;
      const hw = body.shoulderWidth / 2;
      const hipL = body.hipsEstimated ? { x: body.hipMid.x + body.u.x * hw, y: body.hipMid.y + body.u.y * hw } : body.leftHip;
      const hipR = body.hipsEstimated ? { x: body.hipMid.x - body.u.x * hw, y: body.hipMid.y - body.u.y * hw } : body.rightHip;
      ctx.beginPath();
      ctx.moveTo(ls.x, ls.y);
      ctx.lineTo(rs.x, rs.y);
      ctx.lineTo(hipR.x, hipR.y);
      ctx.lineTo(hipL.x, hipL.y);
      ctx.closePath();
      ctx.stroke();
      ctx.setLineDash([]);
      const m = body.shoulderMid;
      ctx.strokeStyle = '#fff';
      const r = 9 * unit;
      ctx.beginPath();
      ctx.moveTo(m.x - r, m.y);
      ctx.lineTo(m.x + r, m.y);
      ctx.moveTo(m.x, m.y - r);
      ctx.lineTo(m.x, m.y + r);
      ctx.stroke();
    }

    if (fit && this.garment) {
      const info = this.garment.info;
      const p = (gx, gy) => garmentToFrame(fit, gx, gy);
      const a = p(info.bodyMidX - info.bodyWidth / 2, info.shoulderY);
      const b = p(info.bodyMidX + info.bodyWidth / 2, info.shoulderY);
      ctx.strokeStyle = 'rgba(255,255,0,0.95)';
      ctx.lineWidth = 1.5 * unit;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
    // cloth mesh wireframe (structural edges only)
    const mesh = this.garment?.mesh;
    if (mesh && meshPos) {
      ctx.strokeStyle = 'rgba(255,100,200,0.45)';
      ctx.lineWidth = 1 * unit;
      ctx.beginPath();
      const E = mesh.edges;
      for (let e = 0; e < E.a.length; e++) {
        if (E.type[e] !== 0) continue;
        ctx.moveTo(meshPos[E.a[e] * 2], meshPos[E.a[e] * 2 + 1]);
        ctx.lineTo(meshPos[E.b[e] * 2], meshPos[E.b[e] * 2 + 1]);
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  /** Text drawn un-mirrored so it stays readable. */
  drawBanner(text, color = 'rgba(0,0,0,0.6)') {
    const { ctx, canvas } = this;
    const size = Math.max(14, Math.round(canvas.height / 30));
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.font = `600 ${size}px system-ui, sans-serif`;
    const pad = size * 0.6;
    const w = ctx.measureText(text).width + pad * 2;
    const x = (canvas.width - w) / 2;
    const y = canvas.height - size * 2.4;
    ctx.fillStyle = color;
    ctx.fillRect(x, y, w, size * 1.7);
    ctx.fillStyle = '#fff';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x + pad, y + size * 0.85);
    ctx.restore();
  }

  clear(text) {
    const { ctx, canvas } = this;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#111';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    if (text) {
      ctx.fillStyle = '#888';
      ctx.font = `${Math.max(14, canvas.height / 24)}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.fillText(text, canvas.width / 2, canvas.height / 2);
      ctx.textAlign = 'start';
    }
  }
}
