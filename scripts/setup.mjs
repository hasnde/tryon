// Copies the MediaPipe WASM runtime to public/wasm and downloads the model files into public/models. They are fetched once; after that the app
// runs fully offline.
//   node scripts/setup.mjs                -> pose lite + pose full + clothes segmenter
//   node scripts/setup.mjs heavy          -> also pose heavy
//   node scripts/setup.mjs lite segmenter -> only those

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const MODELS_DIR = path.join(PUBLIC, 'models');
const G = 'https://storage.googleapis.com/mediapipe-models';

const MODELS = {
  lite: { file: 'pose_landmarker_lite.task', url: `${G}/pose_landmarker/pose_landmarker_lite/float16/latest/pose_landmarker_lite.task`, what: 'pose (lite)' },
  full: { file: 'pose_landmarker_full.task', url: `${G}/pose_landmarker/pose_landmarker_full/float16/latest/pose_landmarker_full.task`, what: 'pose (full)' },
  heavy: { file: 'pose_landmarker_heavy.task', url: `${G}/pose_landmarker/pose_landmarker_heavy/float16/latest/pose_landmarker_heavy.task`, what: 'pose (heavy)' },
  segmenter: {
    file: 'selfie_multiclass_256x256.tflite',
    url: `${G}/image_segmenter/selfie_multiclass_256x256/float32/latest/selfie_multiclass_256x256.tflite`,
    what: 'clothes/skin/hair segmenter',
  },
};

const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const wasmOnly = process.argv.includes('--wasm-only');

// MediaPipe's WASM runtime is served from /wasm (the JS library itself is bundled by Vite)
{
  const src = path.join(ROOT, 'node_modules/@mediapipe/tasks-vision/wasm');
  if (!fs.existsSync(src)) {
    console.error('✘ node_modules/@mediapipe/tasks-vision/wasm not found - run "npm install" first.');
    process.exit(1);
  }
  fs.cpSync(src, path.join(PUBLIC, 'wasm'), { recursive: true });
  console.log('✔ MediaPipe WASM runtime copied to public/wasm');
  if (wasmOnly) process.exit(0);
}
const wanted = args.length ? args : ['lite', 'full', 'segmenter'];

fs.mkdirSync(MODELS_DIR, { recursive: true });

let failed = 0;
for (const key of wanted) {
  const m = MODELS[key];
  if (!m) {
    console.error(`Unknown model "${key}" (use ${Object.keys(MODELS).join(', ')}).`);
    failed++;
    continue;
  }
  const dest = path.join(MODELS_DIR, m.file);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 100_000) {
    console.log(`✔ ${m.what}: already present (${(fs.statSync(dest).size / 1e6).toFixed(1)} MB)`);
    continue;
  }
  console.log(`↓ ${m.what}: ${m.url}`);
  try {
    const res = await fetch(m.url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 100_000) throw new Error(`file too small (${buf.length} bytes)`);
    fs.writeFileSync(dest + '.part', buf);
    fs.renameSync(dest + '.part', dest);
    console.log(`✔ ${m.what}: saved ${(buf.length / 1e6).toFixed(1)} MB`);
  } catch (err) {
    failed++;
    console.error(`✘ ${m.what}: ${err.message}`);
    console.error(`  Download it manually from:\n    ${m.url}\n  and save it as:\n    ${dest}`);
  }
}
process.exit(failed ? 1 : 0);
