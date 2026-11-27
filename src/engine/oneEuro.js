// One Euro Filter (Casiez, Roussel, Vogel — CHI 2012) for de-jittering landmarks.
//
// Why this filter: a fixed low-pass makes the overlay lag when the person moves
// fast; a fixed high-pass leaves it shaking when they stand still. The One Euro
// filter lowers its cutoff when the signal is slow (strong smoothing, no jitter)
// and raises it when the signal is fast (little smoothing, little lag).

const TWO_PI = Math.PI * 2;

function alphaFor(cutoffHz, dtSec) {
  const tau = 1 / (TWO_PI * cutoffHz);
  return 1 / (1 + tau / dtSec);
}

export class OneEuroFilter {
  /**
   * @param {object} cfg
   * @param {number} cfg.minCutoff  Hz. Lower = smoother when still.
   * @param {number} cfg.beta       Higher = less lag when moving fast.
   * @param {number} cfg.dCutoff    Hz. Cutoff for the speed estimate.
   */
  constructor({ minCutoff = 1, beta = 0, dCutoff = 1 } = {}) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.reset();
  }

  reset() {
    this.t = null;
    this.xRaw = 0;
    this.xHat = 0;
    this.dxHat = 0;
  }

  /** @param {number} x value  @param {number} t time in seconds */
  filter(x, t) {
    if (this.t === null) {
      this.t = t;
      this.xRaw = x;
      this.xHat = x;
      this.dxHat = 0;
      return x;
    }
    const dt = t - this.t;
    if (!(dt > 1e-4)) return this.xHat; // duplicate / out-of-order timestamp
    const dx = (x - this.xRaw) / dt;
    this.dxHat += alphaFor(this.dCutoff, dt) * (dx - this.dxHat);
    const cutoff = this.minCutoff + this.beta * Math.abs(this.dxHat);
    this.xHat += alphaFor(cutoff, dt) * (x - this.xHat);
    this.t = t;
    this.xRaw = x;
    return this.xHat;
  }
}

/**
 * Smooths a whole pose (33 landmarks, x/y each) plus a few named scalars.
 * Landmarks are in MediaPipe's normalized image units (0..1), so beta is tuned
 * for those units (a fast arm swing is roughly 0.5–1.5 units/second).
 */
export class LandmarkSmoother {
  constructor(opts = {}) {
    this.cfg = { minCutoff: 1.3, beta: 6, dCutoff: 1, jump: 0.3, ...opts };
    this.reset();
  }

  setParams({ minCutoff, beta } = {}) {
    if (minCutoff != null) this.cfg.minCutoff = minCutoff;
    if (beta != null) this.cfg.beta = beta;
    for (const f of [...this.fx, ...this.fy]) {
      if (!f) continue;
      f.minCutoff = this.cfg.minCutoff;
      f.beta = this.cfg.beta;
    }
  }

  reset() {
    this.fx = [];
    this.fy = [];
    this.prev = [];
    this.scalars = new Map();
  }

  _get(i) {
    if (!this.fx[i]) {
      const mk = () => new OneEuroFilter({ minCutoff: this.cfg.minCutoff, beta: this.cfg.beta, dCutoff: this.cfg.dCutoff });
      this.fx[i] = mk();
      this.fy[i] = mk();
    }
    return [this.fx[i], this.fy[i]];
  }

  /** @returns {Array<{x:number,y:number,z:number,visibility:number}>} */
  smooth(landmarks, tSec) {
    return landmarks.map((l, i) => {
      const [fx, fy] = this._get(i);
      const p = this.prev[i];
      // A sudden teleport means re-acquisition (or a left/right swap), not motion:
      // snap instead of gliding across the screen.
      if (p && Math.hypot(l.x - p.x, l.y - p.y) > this.cfg.jump) {
        fx.reset();
        fy.reset();
      }
      this.prev[i] = { x: l.x, y: l.y };
      return { x: fx.filter(l.x, tSec), y: fy.filter(l.y, tSec), z: l.z, visibility: l.visibility, presence: l.presence };
    });
  }

  /** Smooth a named scalar (e.g. yaw). Fixed, fairly strong smoothing. */
  smoothScalar(key, value, tSec) {
    let f = this.scalars.get(key);
    if (!f) {
      f = new OneEuroFilter({ minCutoff: 0.8, beta: 2, dCutoff: 1 });
      this.scalars.set(key, f);
    }
    return f.filter(value, tSec);
  }
}
