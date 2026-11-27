import { memo, useRef, useState } from 'react';
import { DEFAULT_SAMPLES, useStore } from '../store.js';
import { useEngineContext } from './EngineContext.jsx';
import { Check, Slider, Select } from './controls.jsx';
import { IconUpload, IconLink, IconSparkles } from './icons.jsx';

const SMOOTH_NAMES = ['low', 'medium', 'high'];

const MODEL_OPTIONS = [
  ['lite', 'Lite (fastest)'],
  ['full', 'Full (more accurate)'],
  ['heavy', 'Heavy (slowest)'],
];

const FABRIC_OPTIONS = [
  ['cotton', 'Cotton (soft matte)'],
  ['silk', 'Silk / Satin (lustrous sheen)'],
  ['denim', 'Denim (diagonal twill)'],
  ['knit', 'Heavy Knit (plush rib)'],
];

function Card({ title, open = false, children }) {
  return (
    <details className="sec glass" open={open}>
      <summary>{title}</summary>
      <div className="body">{children}</div>
    </details>
  );
}

function GarmentCard() {
  const { store, engine } = useEngineContext();
  const info = useStore(store, (s) => s.garmentInfo);
  const activeGarment = useStore(store, (s) => s.activeGarment);
  const fileRef = useRef(null);
  const sampleRef = useRef(null);
  const [over, setOver] = useState(false);
  const [urlInput, setUrlInput] = useState('');
  const [importing, setImporting] = useState(false);

  const pickSample = (url) => {
    if (fileRef.current) fileRef.current.value = '';
    if (sampleRef.current) sampleRef.current.value = url;
    engine?.loadSample(url);
  };

  const handleUrlImport = async (e) => {
    e.preventDefault();
    if (!urlInput.trim() || !engine || importing) return;
    setImporting(true);
    const ok = await engine.loadUrl(urlInput);
    setImporting(false);
    if (ok) setUrlInput('');
  };

  return (
    <Card title="Garment" open>
      <label
        className={'drop' + (over ? ' over' : '')}
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          const f = e.dataTransfer.files?.[0];
          if (f) engine?.loadFile(f);
        }}
      >
        <strong>
          <IconUpload />
          Drop a clothing photo here
        </strong>
        <span>or click to browse (PNG / JPG / WebP, flat or on a hanger)</span>
        <input
          id="garmentFile"
          ref={fileRef}
          className="sr"
          type="file"
          accept="image/png,image/jpeg,image/webp"
          onChange={(e) => {
            if (sampleRef.current) sampleRef.current.value = '';
            engine?.loadFile(e.target.files[0]);
          }}
        />
      </label>

      {/* Anywear-style direct image URL import */}
      <form className="url-form" onSubmit={handleUrlImport}>
        <div className="url-input-wrap">
          <IconLink />
          <input
            id="garmentUrl"
            type="url"
            placeholder="Paste product image URL (https://…)"
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            aria-label="Paste product image URL"
          />
        </div>
        <button type="submit" className="btn glass-btn btn-sm" disabled={importing || !urlInput.trim()}>
          {importing ? '…' : 'Import'}
        </button>
      </form>

      <div className="thumbs">
        {DEFAULT_SAMPLES.map((s) => (
          <button
            key={s.url}
            type="button"
            className="thumb"
            aria-pressed={activeGarment === s.url}
            onClick={() => pickSample(s.url)}
            title={s.fullLabel}
          >
            <img src={s.url} alt="" loading="lazy" />
            <span>{s.label}</span>
          </button>
        ))}
      </div>

      <select
        id="sampleSelect"
        ref={sampleRef}
        className="sr"
        defaultValue=""
        onChange={(e) => {
          if (fileRef.current) fileRef.current.value = '';
          engine?.loadSample(e.target.value);
        }}
      >
        <option value="">Or load a sample…</option>
        {DEFAULT_SAMPLES.map((s) => (
          <option key={s.url} value={s.url}>
            {s.fullLabel}
          </option>
        ))}
      </select>

      <div id="garmentInfo" className="small muted info-pill">
        {info}
      </div>
    </Card>
  );
}

const FitCard = memo(function FitCard() {
  return (
    <Card title="Fit" open>
      <Slider id="scale" label="Size" min={0.6} max={1.6} step={0.01} format={(v) => v.toFixed(2)} />
      <Slider id="xOff" label="Move left / right" min={-0.5} max={0.5} step={0.01} format={(v) => v.toFixed(2)} />
      <Slider id="yOff" label="Move up / down" min={-0.4} max={0.4} step={0.01} format={(v) => v.toFixed(2)} />
      <Slider id="smooth" label="Smoothing" min={0} max={2} step={1} format={(v) => SMOOTH_NAMES[v]} />
      <Slider id="neckW" label="Neck width" min={0.18} max={0.4} step={0.01} />
      <Slider id="neckD" label="Neck depth" min={0.06} max={0.3} step={0.01} />
    </Card>
  );
});

const LookCard = memo(function LookCard() {
  return (
    <Card title="Look & realism" open>
      <div className="field">
        <label htmlFor="fabric" className="label-icon">
          <IconSparkles />
          Fabric material &amp; weave
        </label>
        <Select id="fabric" options={FABRIC_OPTIONS} />
      </div>
      <Slider id="shadowStrength" label="Body &amp; collar shadows" min={0} max={1.5} step={0.05} format={(v) => `${Math.round(v * 100)}%`} />
      <div className="group">
        <Check id="use3D" label="True 3D garment" hint="Wraps your body and turns 360° with you" />
        <Check id="physics" label="Cloth physics &amp; folds" />
        <Check id="realism" label="Photometric lighting" hint="Room white balance, 2D light direction, sensor grain &amp; shadows" />
        <Check id="matchLight" label="Match room brightness" />
        <Check id="hideClothes" label="Hide my own clothes" />
      </div>
      <div className="field">
        <label htmlFor="hideMode">Hide mode</label>
        <Select
          id="hideMode"
          options={[
            ['clean', 'Clean (no repaint, no blur)'],
            ['repaint', 'Hide old clothes around the body (experimental)'],
          ]}
        />
      </div>
      <div className="group">
        <Check id="pull" label="Pinch to pull the cloth" hint="Pinch thumb + index finger on the chest to tug fabric" />
        <Check id="compare" label="Before / After split mirror" hint="Drag divider across mirror to compare" />
        <Check id="showGuide" label="Smart framing guide" />
        <Check id="showGarment" label="Show garment" />
      </div>
    </Card>
  );
});

const PhotoCard = memo(function PhotoCard() {
  return (
    <Card title="Photo options">
      <div className="group">
        <Check id="cutNeck" label="Cut a real neck opening" hint="For closed-collar photos" />
        <Check id="swapViews" label="Swap front / back" hint="Two-view product photos" />
      </div>
    </Card>
  );
});

function CameraCard() {
  const { store } = useEngineContext();
  const camera = useStore(store, (s) => s.camera);
  const cameras = useStore(store, (s) => s.cameras);
  return (
    <Card title="Camera & tracking">
      <div className="field">
        <label htmlFor="camSelect">Camera</label>
        <select id="camSelect" value={camera} onChange={(e) => store.set({ camera: e.target.value })}>
          <option value="">Default camera</option>
          {cameras.map((c) => (
            <option key={c.id} value={c.id}>
              {c.label}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor="modelSelect">Pose model</label>
        <Select id="modelSelect" field="model" options={MODEL_OPTIONS} />
      </div>
      <div className="group">
        <Check id="mirror" label="Mirror view" />
        <Check id="yawComp" label="Turn compensation" />
      </div>
    </Card>
  );
}

function Stat({ label, id, value, className }) {
  return (
    <div>
      <span>{label}</span>
      <b id={id} className={className}>
        {value}
      </b>
    </div>
  );
}

function Diagnostics() {
  const { store } = useEngineContext();
  const status = useStore(store, (s) => s.status);
  const kind = useStore(store, (s) => s.statusKind);
  const fps = useStore(store, (s) => s.fps);
  const detFps = useStore(store, (s) => s.detFps);
  const camRes = useStore(store, (s) => s.camRes);
  const backend = useStore(store, (s) => s.backend);
  const segState = useStore(store, (s) => s.segState);
  const metrics = useStore(store, (s) => s.metrics);
  const cls = { tracking: 'st-ok', partial: 'st-warn', loading: 'st-warn', lost: 'st-bad', error: 'st-bad', idle: 'st-idle' }[kind] || 'st-idle';
  return (
    <Card title="Diagnostics">
      <div className="stats">
        <Stat label="Status" id="status" value={status} className={cls} />
        <Stat label="Render FPS" id="fps" value={fps} />
        <Stat label="Detect FPS / ms" id="detFps" value={detFps} />
        <Stat label="Camera" id="camRes" value={camRes} />
        <Stat label="Backend" id="backend" value={backend} />
        <Stat label="Clothes hiding" id="segState" value={segState} />
      </div>
      <div className="group">
        <Check id="showLandmarks" label="Show landmarks" />
        <Check id="showMesh" label="Show cloth mesh" />
      </div>
      <pre id="metrics" className="metrics">
        {metrics}
      </pre>
    </Card>
  );
}

export default function Panel() {
  return (
    <aside className="panel">
      <GarmentCard />
      <FitCard />
      <LookCard />
      <PhotoCard />
      <CameraCard />
      <Diagnostics />
      <p className="foot">
        The back and sides of the garment are inferred from one photo. A two-view product photo (front + back) gives the sharpest 360° wrap.
      </p>
    </aside>
  );
}
