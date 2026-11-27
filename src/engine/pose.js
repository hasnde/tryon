// Thin wrapper around MediaPipe Pose Landmarker (VIDEO running mode).
// The library is an npm dependency bundled by Vite; its WASM runtime is served from /wasm (copied from
// node_modules by scripts/setup.mjs) and the models from /models.
import { PoseLandmarker, FilesetResolver } from '@mediapipe/tasks-vision';

export const MODEL_FILES = {
  lite: '/models/pose_landmarker_lite.task',
  full: '/models/pose_landmarker_full.task',
  heavy: '/models/pose_landmarker_heavy.task',
};

export class PoseTracker {
  constructor() {
    this.landmarker = null;
    this.fileset = null;
    this.delegate = null;
    this.variant = null;
    this.lastVideoTime = -1;
  }

  /** Cheap pre-flight so we can show a clear message instead of a cryptic WASM/network error. */
  static async checkAssets(variant) {
    const problems = [];
    const exists = async (url) => {
      try {
        const r = await fetch(url, { method: 'HEAD', cache: 'no-store' });
        return r.ok && !(r.headers.get('content-type') || '').includes('text/html');
      } catch {
        return false;
      }
    };
    if (!(await exists('/wasm/vision_wasm_internal.wasm'))) problems.push('MediaPipe WASM runtime (public/wasm) - run "npm run setup"');
    if (!(await exists(MODEL_FILES[variant]))) problems.push(`${MODEL_FILES[variant]} (the "${variant}" pose model)`);
    return problems;
  }

  /**
   * @param {'lite'|'full'|'heavy'} variant
   * @param {'GPU'|'CPU'} preferredDelegate  falls back to CPU if GPU init fails
   */
  async init(variant = 'lite', preferredDelegate = 'GPU') {
    const problems = await PoseTracker.checkAssets(variant);
    if (problems.length) {
      const e = new Error(
        `Cannot start pose tracking. Missing:\n  - ${problems.join('\n  - ')}\nFix: run "npm run setup" (downloads the models once), then reload this page.`,
      );
      e.code = 'ASSETS_MISSING';
      throw e;
    }

    if (!this.fileset) this.fileset = await FilesetResolver.forVisionTasks('/wasm');
    if (this.landmarker && this.variant === variant) return { delegate: this.delegate, variant };

    this.close();
    const make = (delegate) =>
      PoseLandmarker.createFromOptions(this.fileset, {
        baseOptions: { modelAssetPath: MODEL_FILES[variant], delegate },
        runningMode: 'VIDEO',
        numPoses: 1,
        minPoseDetectionConfidence: 0.5,
        minPosePresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
      });

    let warn = null;
    try {
      this.landmarker = await make(preferredDelegate);
      this.delegate = preferredDelegate;
    } catch (err) {
      if (preferredDelegate === 'CPU') throw err;
      warn = `GPU delegate failed (${err.message || err}); fell back to CPU.`;
      this.landmarker = await make('CPU');
      this.delegate = 'CPU';
    }
    this.variant = variant;
    this.lastVideoTime = -1;
    return { delegate: this.delegate, variant, warning: warn };
  }

  /**
   * Run detection on the current video frame. Returns null when the frame is not new
   * (the video has not advanced), so callers can skip redundant work.
   * @returns {null | {landmarks:object[]|null, worldLandmarks:object[]|null, ms:number}}
   */
  detect(video, nowMs) {
    if (!this.landmarker) return null;
    if (video.readyState < 2 || video.videoWidth === 0) return null;
    if (video.currentTime === this.lastVideoTime) return null;
    this.lastVideoTime = video.currentTime;

    const t0 = performance.now();
    // MediaPipe requires strictly increasing timestamps in VIDEO mode.
    const ts = nowMs <= (this._lastTs ?? -1) ? this._lastTs + 1 : nowMs;
    this._lastTs = ts;
    const result = this.landmarker.detectForVideo(video, ts);
    const ms = performance.now() - t0;
    const has = result.landmarks && result.landmarks.length > 0;
    return {
      landmarks: has ? result.landmarks[0] : null,
      worldLandmarks: has ? result.worldLandmarks[0] : null,
      ms,
    };
  }

  resetTimeline() {
    this.lastVideoTime = -1;
    this._lastTs = undefined;
  }

  close() {
    try {
      this.landmarker?.close();
    } catch {
      /* ignore */
    }
    this.landmarker = null;
    this.variant = null;
  }
}

export const POSE_CONNECTIONS = PoseLandmarker.POSE_CONNECTIONS;
