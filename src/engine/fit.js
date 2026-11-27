// Pure geometry: pose landmarks -> body measurements -> garment placement.
// No DOM, no MediaPipe import, so it can be unit-tested in Node.
//
// Conventions
//  * Landmarks come from MediaPipe in normalized image units (0..1). They are
//    converted to PIXELS of the processed frame before any distance or angle is
//    computed, because normalized x and y have different scales on a 16:9 frame
//    and angles computed in normalized space are wrong.
//  * Everything here works in the raw (un-mirrored) camera frame. Mirroring is a
//    display concern handled in render.js.
//  * "Left"/"right" follow MediaPipe: the person's own left/right. Facing the
//    camera, the person's left shoulder appears at the larger x in the raw frame.
//  * Angles are in radians, positive = clockwise on screen (y points down),
//    which matches canvas ctx.rotate().

export const LM = Object.freeze({
  NOSE: 0,
  LEFT_SHOULDER: 11,
  RIGHT_SHOULDER: 12,
  LEFT_ELBOW: 13,
  RIGHT_ELBOW: 14,
  LEFT_WRIST: 15,
  RIGHT_WRIST: 16,
  LEFT_HIP: 23,
  RIGHT_HIP: 24,
});

export const DEG = Math.PI / 180;

export const MEASURE_DEFAULTS = Object.freeze({
  minShoulderVisibility: 0.5,
  minHipVisibility: 0.5,
  // Torso length (shoulder-mid to hip-mid) as a multiple of shoulder width. Used
  // only when the hips are not visible, which is the normal case for a seated
  // person in front of a laptop webcam.
  hipRatio: 1.4,
  // Shoulders swapped by more than this fraction of shoulder width => facing away.
  facingAwayThreshold: 0.25,
  maxRotationDeg: 75,
});

export const YAW_DEFAULTS = Object.freeze({
  deadzoneDeg: 10, // ignore small (noisy) yaw
  maxDeg: 60, // never compensate beyond this
});

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

function toPx(l, w, h) {
  if (!l) return { x: NaN, y: NaN, v: 0 };
  return { x: l.x * w, y: l.y * h, v: l.visibility ?? 1 };
}

/**
 * Measure the torso from landmarks.
 *
 * @param {Array<{x:number,y:number,visibility?:number}>} landmarks 33 MediaPipe landmarks
 * @param {{width:number,height:number}} frame processed frame size in pixels
 * @returns a result object. `ok:false` means "do not draw", with `reason`.
 */
export function measureBody(landmarks, frame, opts = {}) {
  const o = { ...MEASURE_DEFAULTS, ...opts };
  const fail = (reason) => ({ ok: false, status: 'no-body', reason });

  if (!landmarks || landmarks.length < 25) return fail('no pose landmarks');
  const { width: w, height: h } = frame;

  const ls = toPx(landmarks[LM.LEFT_SHOULDER], w, h);
  const rs = toPx(landmarks[LM.RIGHT_SHOULDER], w, h);
  if (![ls.x, ls.y, rs.x, rs.y].every(Number.isFinite)) return fail('invalid shoulder coordinates');
  if (ls.v < o.minShoulderVisibility || rs.v < o.minShoulderVisibility) return fail('shoulders not visible');

  // Shoulder vector, always oriented toward +x so a swapped/rear view cannot
  // produce a 180 degree rotation.
  let sv = { x: ls.x - rs.x, y: ls.y - rs.y };
  const rawWidth = Math.hypot(sv.x, sv.y);
  // SIDE-ON: when the person turns 70-90 degrees the two shoulders overlap on screen and their direction is
  // noise. If we were tracking a moment ago, hold the previous orientation and frontal width instead of
  // declaring the body lost (which would make the garment vanish and show the user's own clothes).
  const prev = opts.prev && opts.prev.ok ? opts.prev : null;
  const ref = prev ? prev.frontalWidth ?? prev.shoulderWidth : null;
  const sideOn = !!ref && rawWidth < 0.3 * ref;
  if (!sideOn && rawWidth < 0.02 * Math.min(w, h)) return fail('shoulders too small (person too far away?)');
  const shoulderWidth = sideOn ? Math.max(rawWidth, 0.6 * ref) : rawWidth; // a size reference, not a measurement, when side-on
  // when turned, shoulders shrink on screen but the torso keeps its length: judge plausibility against the frontal width
  const sizeRef = ref ? Math.max(shoulderWidth, ref) : shoulderWidth;
  const facingAway = !sideOn && rs.x - ls.x > o.facingAwayThreshold * shoulderWidth;
  let u;
  if (sideOn) {
    u = { ...prev.u };
  } else {
    if (sv.x < 0) sv = { x: -sv.x, y: -sv.y };
    u = { x: sv.x / shoulderWidth, y: sv.y / shoulderWidth }; // unit vector, person's right -> left shoulder
  }
  const shoulderMid = mid(ls, rs);

  // Hips: use them only if they are visible, inside the frame and plausible.
  const lh = toPx(landmarks[LM.LEFT_HIP], w, h);
  const rh = toPx(landmarks[LM.RIGHT_HIP], w, h);
  const inFrame = (p) => p.x >= -0.05 * w && p.x <= 1.05 * w && p.y >= -0.05 * h && p.y <= 1.05 * h;
  let hipsOk =
    [lh.x, lh.y, rh.x, rh.y].every(Number.isFinite) &&
    lh.v >= o.minHipVisibility &&
    rh.v >= o.minHipVisibility &&
    inFrame(lh) &&
    inFrame(rh);
  let hipMid = null;
  if (hipsOk) {
    hipMid = mid(lh, rh);
    const tl = dist(shoulderMid, hipMid);
    if (tl < 0.6 * sizeRef || tl > 3.5 * sizeRef) hipsOk = false; // implausible => hallucinated
  }

  let downDir;
  if (hipsOk) {
    const tv = { x: hipMid.x - shoulderMid.x, y: hipMid.y - shoulderMid.y };
    const tl = Math.hypot(tv.x, tv.y);
    downDir = { x: tv.x / tl, y: tv.y / tl };
  } else {
    downDir = { x: -u.y, y: u.x }; // perpendicular to the shoulder line, pointing down the body
    hipMid = {
      x: shoulderMid.x + downDir.x * o.hipRatio * sizeRef,
      y: shoulderMid.y + downDir.y * o.hipRatio * sizeRef,
    };
  }
  const torsoLength = dist(shoulderMid, hipMid);
  const hipWidth = hipsOk ? dist(lh, rh) : null;
  const torsoWidth = hipsOk ? (shoulderWidth + hipWidth) / 2 : null; // null when hips are only estimated

  const shoulderAngle = Math.atan2(u.y, u.x);
  // "Up" along the torso is the reverse of downDir; angle measured from vertical.
  const torsoAngle = Math.atan2(-downDir.x, downDir.y);
  const maxRot = o.maxRotationDeg * DEG;
  const rotation = clamp(hipsOk ? 0.5 * shoulderAngle + 0.5 * torsoAngle : shoulderAngle, -maxRot, maxRot);

  // Arm diagnostics only. Placement deliberately ignores elbows/wrists so that
  // moving the arms cannot drag the garment around.
  const arm = (s, e, wr) => ({
    elbow: e,
    wrist: wr,
    visible: Math.min(e.v, wr.v) >= 0.5,
    raised: Number.isFinite(wr.y) && wr.y < s.y,
  });
  const arms = {
    left: arm(ls, toPx(landmarks[LM.LEFT_ELBOW], w, h), toPx(landmarks[LM.LEFT_WRIST], w, h)),
    right: arm(rs, toPx(landmarks[LM.RIGHT_ELBOW], w, h), toPx(landmarks[LM.RIGHT_WRIST], w, h)),
  };
  const armsRaised = (arms.left.visible && arms.left.raised) || (arms.right.visible && arms.right.raised);

  return {
    ok: true,
    status: hipsOk ? 'tracking' : 'partial',
    hipsEstimated: !hipsOk,
    facingAway,
    frame: { width: w, height: h },
    leftShoulder: ls,
    rightShoulder: rs,
    leftHip: lh,
    rightHip: rh,
    shoulderMid,
    hipMid,
    u,
    downDir,
    shoulderWidth,
    rawShoulderWidth: rawWidth,
    sideOn,
    hipWidth,
    torsoWidth,
    torsoLength,
    shoulderAngle,
    torsoAngle,
    rotation,
    arms,
    armsRaised,
    confidence: Math.min(ls.v, rs.v, hipsOk ? Math.min(lh.v, rh.v) : 1),
  };
}

/**
 * Estimate torso yaw (turning left/right) from MediaPipe's world landmarks
 * (metric, hip-centred). Only |yaw| is returned: 0 = square to the camera,
 * pi/2 = side-on. Sign is not needed because cos() is symmetric.
 */
export function estimateYaw(worldLandmarks, minVisibility = 0.5) {
  const l = worldLandmarks?.[LM.LEFT_SHOULDER];
  const r = worldLandmarks?.[LM.RIGHT_SHOULDER];
  if (!l || !r) return { yaw: 0, valid: false };
  if ((l.visibility ?? 1) < minVisibility || (r.visibility ?? 1) < minVisibility) return { yaw: 0, valid: false };
  const dx = l.x - r.x;
  const dz = l.z - r.z;
  if (![dx, dz].every(Number.isFinite)) return { yaw: 0, valid: false };
  return { yaw: Math.atan2(Math.abs(dz), Math.abs(dx)), valid: true };
}

/** Dead-zone + clamp so depth noise at a frontal pose does not wobble the scale. */
export function effectiveYaw(yawRad, cfg = {}) {
  const c = { ...YAW_DEFAULTS, ...cfg };
  return Math.max(0, Math.min(Math.abs(yawRad), c.maxDeg * DEG) - c.deadzoneDeg * DEG);
}

export const FIT_DEFAULTS = Object.freeze({
  scaleMul: 1, // user multiplier on top of the automatic fit
  xOffset: 0, // in shoulder widths, + = person's left (screen right)
  yOffset: 0, // in torso lengths, + = down the body
  yawCompensation: true,
  fitFactor: null, // garment body width / shoulder width; null = use garment default
});

/**
 * Compute where and how to draw the garment.
 *
 * The garment's anchor point (centre of its body at the shoulder line) is
 * pinned to the midpoint between the shoulders. Scale is chosen so the
 * garment's BODY width (excluding sleeves) equals shoulderWidth * fitFactor.
 * One uniform scale is used for both axes, so the aspect ratio is preserved;
 * the only non-uniform step is the cos(yaw) horizontal squeeze when the person
 * turns.
 *
 * @param body   result of measureBody (must be ok)
 * @param info   garment info from garment.js (bodyWidth, bodyMidX, shoulderY, defaultFitFactor)
 * @param params see FIT_DEFAULTS
 * @param yawRad |yaw| in radians from estimateYaw (smoothed)
 */
export function computeGarmentFit(body, info, params = {}, yawRad = 0, yawCfg = {}) {
  const p = { ...FIT_DEFAULTS, ...params };
  const yaw = p.yawCompensation ? effectiveYaw(yawRad, yawCfg) : 0;
  const cosY = Math.cos(yaw);

  // When the torso turns, shoulder distance on screen shrinks by cos(yaw).
  // Recover the frontal width so overall size (and height) stays stable.
  const frontalShoulderWidth = body.frontalWidth ?? body.shoulderWidth / cosY;
  const fitFactor = p.fitFactor ?? info.defaultFitFactor ?? 1.2;
  const scale = (p.scaleMul * fitFactor * frontalShoulderWidth) / info.bodyWidth;

  const x =
    body.shoulderMid.x + body.downDir.x * p.yOffset * body.torsoLength + body.u.x * p.xOffset * body.shoulderWidth;
  const y =
    body.shoulderMid.y + body.downDir.y * p.yOffset * body.torsoLength + body.u.y * p.xOffset * body.shoulderWidth;

  return {
    x,
    y,
    rotation: body.rotation,
    scale,
    scaleX: scale * cosY,
    scaleY: scale,
    yaw,
    anchorX: info.bodyMidX,
    anchorY: info.shoulderY,
  };
}

/** Map a point in garment-image pixels to frame pixels (same transform the canvas uses). */
export function garmentToFrame(fit, gx, gy) {
  const dx = (gx - fit.anchorX) * fit.scaleX;
  const dy = (gy - fit.anchorY) * fit.scaleY;
  const c = Math.cos(fit.rotation);
  const s = Math.sin(fit.rotation);
  return { x: fit.x + dx * c - dy * s, y: fit.y + dx * s + dy * c };
}
