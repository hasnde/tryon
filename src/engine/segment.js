// Person/clothes segmentation with MediaPipe's multiclass selfie segmenter.
//
// The model labels every pixel as one of:
//   0 background, 1 hair, 2 body-skin, 3 face-skin, 4 clothes, 5 others (accessories)
// We use "clothes" to find the user's OWN garment (to hide it), the skin/face/hair classes to keep
// the person's head and hands in front of the virtual garment, and "background" to learn what the
// scene looks like behind the person.

import { ImageSegmenter } from '@mediapipe/tasks-vision';

export const SEGMENTER_MODEL = '/models/selfie_multiclass_256x256.tflite';

export class PersonSegmenter {
  constructor() {
    this.segmenter = null;
    this.latest = null; // { cat: Uint8Array, w, h, version }
    this.version = 0;
    this._lastTs = undefined;
    this.lastVideoTime = -1;
    this.lastMs = 0;
  }

  static async isAvailable() {
    try {
      const r = await fetch(SEGMENTER_MODEL, { method: 'HEAD', cache: 'no-store' });
      return r.ok && !(r.headers.get('content-type') || '').includes('text/html');
    } catch {
      return false;
    }
  }

  async init(fileset, preferredDelegate = 'GPU') {
    if (this.segmenter) return { delegate: this.delegate };
    const make = (delegate) =>
      ImageSegmenter.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: SEGMENTER_MODEL, delegate },
        runningMode: 'VIDEO',
        outputCategoryMask: true,
        outputConfidenceMasks: false,
      });
    let warning = null;
    try {
      this.segmenter = await make(preferredDelegate);
      this.delegate = preferredDelegate;
    } catch (err) {
      if (preferredDelegate === 'CPU') throw err;
      warning = `Segmenter GPU delegate failed (${err.message || err}); using CPU.`;
      this.segmenter = await make('CPU');
      this.delegate = 'CPU';
    }
    this.latest = null;
    return { delegate: this.delegate, warning };
  }

  /**
   * Run segmentation on the current frame. The category mask is copied out inside the callback
   * (MediaPipe frees it afterwards). Returns the newest mask we have, which may be from an
   * earlier frame if the callback is asynchronous.
   */
  segment(video, nowMs) {
    if (!this.segmenter || video.readyState < 2 || video.videoWidth === 0) return this.latest;
    if (video.currentTime === this.lastVideoTime) return this.latest;
    this.lastVideoTime = video.currentTime;
    const ts = nowMs <= (this._lastTs ?? -1) ? this._lastTs + 1 : nowMs;
    this._lastTs = ts;
    const t0 = performance.now();
    this.segmenter.segmentForVideo(video, ts, (result) => {
      const m = result.categoryMask;
      if (!m) return;
      this.latest = { cat: Uint8Array.from(m.getAsUint8Array()), w: m.width, h: m.height, version: ++this.version };
    });
    this.lastMs = performance.now() - t0;
    return this.latest;
  }

  resetTimeline() {
    this.lastVideoTime = -1;
    this._lastTs = undefined;
    this.latest = null;
  }

  close() {
    try {
      this.segmenter?.close();
    } catch {
      /* ignore */
    }
    this.segmenter = null;
    this.latest = null;
  }
}
