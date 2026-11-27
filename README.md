# Real-time try-on (React + Vite)

Browser-based virtual clothing try-on: webcam -> MediaPipe pose + clothes segmentation -> a 3D garment mesh (three.js) that wraps the body and turns with you. The UI is React; the try-on engine (`src/engine`) is plain JavaScript.

## Run locally
```bash
npm install
npm run setup     # copies the MediaPipe WASM runtime and downloads the models (pose lite/full + clothes segmenter) into public/
npm run dev       # http://localhost:5173  (camera needs localhost or https)
```
`npm run build` makes the static site in `dist/` (it runs the setup step first); `npm run preview` serves it.

## Deploy on Vercel
Push this folder to GitHub, import the repo on Vercel and deploy with the defaults: Vercel detects Vite, runs `npm run build` (which downloads the models during the build) and serves `dist/` over HTTPS. `vercel.json` only adds cache headers.

## Layout
- `src/ui/` React components (App, Stage = canvas + errors, Panel = controls and stats, controls = bound checkbox/slider/select).
- `src/store.js` tiny external store: React writes settings, the engine reads them every frame and writes status/stats back (`useSyncExternalStore`).
- `src/engine/` the try-on engine: `session.js` (camera, tracking loop, garment loading), `pose.js`, `segment.js`, `fit.js`, `garment*.js`, `cloth.js`, `render3d.js`, `composite.js` ...
- `tests/` unit tests (`npm test`) and Playwright end-to-end scripts in `tests/browser/` (run `npm run dev` first; they replace the MediaPipe modules with fakes).

## Notes
- "Hide mode: Clean" (default) draws the garment over the video without repainting your old clothes, so nothing blurs; "Repaint" fills your old clothes with learned background and can blur.
- Prototype limits: the back of the garment is a plain copy unless the photo shows front and back; the cloth is lag + fold shading, not a full physical simulation. Real camera and real MediaPipe models are not tested in the build environment.

