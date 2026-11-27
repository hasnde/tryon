// 2D linear-blend skinning of the garment mesh from pose landmarks.
// Pure (no DOM). Output is the "target" (kinematic) position of every mesh vertex in frame pixels;
// the cloth simulation then follows these targets with some lag/overshoot.
//
// Torso bone = the same similarity transform fit.js uses for the rigid overlay (so the
// shoulder line still lands exactly on the shoulders). Arm bones rotate the sleeve around
// the shoulder (and elbow, for long sleeves) to the angle of the real upper arm / forearm.

import { BONE } from './mesh.js';

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const smooth = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const wrapPi = (a) => Math.atan2(Math.sin(a), Math.cos(a));

/** Same transform as the canvas path in render.js / garmentToFrame in fit.js. */
function makeTorsoTransform(fit) {
  const c = Math.cos(fit.rotation);
  const s = Math.sin(fit.rotation);
  return (gx, gy) => {
    const dx = (gx - fit.anchorX) * fit.scaleX;
    const dy = (gy - fit.anchorY) * fit.scaleY;
    return [fit.x + dx * c - dy * s, fit.y + dx * s + dy * c];
  };
}

/**
 * Per-side arm pose. Returns null when the sleeve does not exist or the arm is not reliably tracked.
 */
function armSetup(sl, T0, S, E, W, opts) {
  if (!sl) return null;
  const finite = [S.x, S.y, E.x, E.y].every(Number.isFinite);
  if (!finite) return null;
  const confE = E.v ?? 1;
  const confW = sl.long ? (W.v ?? 1) : 1;
  if (sl.long && ![W.x, W.y].every(Number.isFinite)) return null;
  // Fade the arm influence in/out with landmark confidence instead of popping.
  const c = smooth(opts.minVis ?? 0.35, (opts.minVis ?? 0.35) + 0.3, Math.min(confE, confW));
  if (c <= 0) return null;

  const Jp = T0(sl.J.x, sl.J.y);
  const upperEndRest = sl.long ? sl.elbow : sl.tip;
  const aU = [T0(upperEndRest.x, upperEndRest.y)[0] - Jp[0], T0(upperEndRest.x, upperEndRest.y)[1] - Jp[1]];
  const bU = [E.x - S.x, E.y - S.y];
  const lenAU = Math.hypot(aU[0], aU[1]);
  const lenBU = Math.hypot(bU[0], bU[1]);
  if (lenAU < 1e-6 || lenBU < 1e-6) return null;
  const maxRot = ((opts.maxRotDeg ?? 165) * Math.PI) / 180;
  const dU = clamp(wrapPi(Math.atan2(bU[1], bU[0]) - Math.atan2(aU[1], aU[0])), -maxRot, maxRot) * c;

  const arm = {
    long: sl.long,
    S: [S.x, S.y],
    Jp,
    upper: {
      cos: Math.cos(dU),
      sin: Math.sin(dU),
      dir: [aU[0] / lenAU, aU[1] / lenAU],
      rho: sl.long ? 1 + (clamp(lenBU / lenAU, 0.75, 1.35) - 1) * c : 1,
    },
    lower: null,
  };
  if (sl.long) {
    const Ep = T0(sl.elbow.x, sl.elbow.y);
    const Tp = T0(sl.tip.x, sl.tip.y);
    const aL = [Tp[0] - Ep[0], Tp[1] - Ep[1]];
    const bL = [W.x - E.x, W.y - E.y];
    const lenAL = Math.hypot(aL[0], aL[1]);
    const lenBL = Math.hypot(bL[0], bL[1]);
    if (lenAL < 1e-6 || lenBL < 1e-6) return null;
    const dL = clamp(wrapPi(Math.atan2(bL[1], bL[0]) - Math.atan2(aL[1], aL[0])), -maxRot, maxRot) * c;
    arm.lower = {
      Ep,
      E: [E.x, E.y],
      cos: Math.cos(dL),
      sin: Math.sin(dL),
      dir: [aL[0] / lenAL, aL[1] / lenAL],
      rho: 1 + (clamp(lenBL / lenAL, 0.75, 1.35) - 1) * c,
    };
  }
  return arm;
}

// stretch along `dir` by rho, then rotate by (cos, sin)
function bonePoint(base, off, dir, rho, cs, sn, out) {
  const par = off[0] * dir[0] + off[1] * dir[1];
  const ox = off[0] + (rho - 1) * par * dir[0];
  const oy = off[1] + (rho - 1) * par * dir[1];
  out[0] = base[0] + ox * cs - oy * sn;
  out[1] = base[1] + ox * sn + oy * cs;
}

/**
 * @param mesh   from buildMesh
 * @param body   from measureBody (must be ok)
 * @param fit    from computeGarmentFit
 * @param out    optional {x:Float32Array,y:Float32Array} to write into
 * @param opts   {minVis, maxRotDeg, arms:boolean}
 */
export function skinMesh(mesh, body, fit, out, opts = {}) {
  const n = mesh.n;
  const X = out?.x ?? new Float32Array(n);
  const Y = out?.y ?? new Float32Array(n);
  const T0 = makeTorsoTransform(fit);
  const useArms = opts.arms !== false;

  const L = useArms ? armSetup(mesh.sleeves.L, T0, body.leftShoulder, body.arms.left.elbow, body.arms.left.wrist, opts) : null;
  const R = useArms ? armSetup(mesh.sleeves.R, T0, body.rightShoulder, body.arms.right.elbow, body.arms.right.wrist, opts) : null;

  const p = [0, 0];
  const q = [0, 0];
  const off = [0, 0];
  const wts = mesh.weights;
  for (let i = 0; i < n; i++) {
    const t = T0(mesh.restX[i], mesh.restY[i]);
    const o = i * 5;
    let wt = wts[o + BONE.TORSO];
    let x = 0;
    let y = 0;
    const add = (w, px, py) => {
      x += w * px;
      y += w * py;
    };
    for (const [arm, wu, wl] of [
      [L, wts[o + BONE.L_UP], wts[o + BONE.L_LO]],
      [R, wts[o + BONE.R_UP], wts[o + BONE.R_LO]],
    ]) {
      if (wu + wl <= 0) continue;
      if (!arm) {
        wt += wu + wl; // arm not tracked: this part just follows the torso
        continue;
      }
      if (wu > 0) {
        off[0] = t[0] - arm.Jp[0];
        off[1] = t[1] - arm.Jp[1];
        bonePoint(arm.S, off, arm.upper.dir, arm.upper.rho, arm.upper.cos, arm.upper.sin, p);
        add(wu, p[0], p[1]);
      }
      if (wl > 0) {
        if (arm.lower) {
          off[0] = t[0] - arm.lower.Ep[0];
          off[1] = t[1] - arm.lower.Ep[1];
          bonePoint(arm.lower.E, off, arm.lower.dir, arm.lower.rho, arm.lower.cos, arm.lower.sin, q);
          add(wl, q[0], q[1]);
        } else {
          wt += wl;
        }
      }
    }
    add(wt, t[0], t[1]);
    X[i] = x;
    Y[i] = y;
  }
  return { x: X, y: Y, armsApplied: { left: !!L, right: !!R } };
}
