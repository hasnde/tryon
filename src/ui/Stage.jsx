import { useEffect, useRef, useState } from 'react';
import { createEngine } from '../engine/session.js';
import { useStore } from '../store.js';
import { useEngineContext } from './EngineContext.jsx';
import { IconCamera, IconStop, IconReset, IconDownload, IconSplit, IconVideo, IconUpload } from './icons.jsx';

/** Saves the current picture as a PNG. */
async function savePhoto(engine) {
  const blob = await engine?.snapshot();
  if (!blob) return;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `anywear-tryon-${Date.now()}.png`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

/** Smart Anywear-style framing silhouette guide shown when camera is idle or searching for the user. */
function FramingGuide() {
  return (
    <div className="guide-overlay" aria-hidden="true">
      <svg viewBox="0 0 320 260" className="guide-svg">
        <defs>
          <linearGradient id="guideGrad" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="rgba(110, 231, 183, 0.85)" />
            <stop offset="100%" stopColor="rgba(129, 140, 248, 0.85)" />
          </linearGradient>
        </defs>
        <ellipse cx="160" cy="64" rx="28" ry="34" fill="none" stroke="url(#guideGrad)" strokeWidth="2" strokeDasharray="6 5" />
        <path
          d="M78 244 L86 154 C89 128 112 114 140 110 L180 110 C208 114 231 128 234 154 L242 244"
          fill="none"
          stroke="url(#guideGrad)"
          strokeWidth="2"
          strokeDasharray="7 5"
          strokeLinecap="round"
        />
        <line x1="66" y1="126" x2="254" y2="126" stroke="rgba(255,255,255,0.22)" strokeWidth="1" strokeDasharray="3 5" />
      </svg>
      <span className="guide-pill glass-pill">Align head &amp; shoulders inside frame</span>
    </div>
  );
}

/** The camera <video> (hidden), the output <canvas>, overlays (status, split compare, framing guide, wardrobe dock). */
export default function Stage({ store, onEngine }) {
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const frameRef = useRef(null);
  const recRef = useRef(null);
  const chunksRef = useRef([]);
  const timerRef = useRef(0);

  const errors = useStore(store, (s) => s.errors);
  const tracking = useStore(store, (s) => s.tracking);
  const busy = useStore(store, (s) => s.busy);
  const status = useStore(store, (s) => s.statusKind);
  const statusText = useStore(store, (s) => s.status);
  const fps = useStore(store, (s) => s.fps);
  const fabric = useStore(store, (s) => s.fabric);
  const compare = useStore(store, (s) => s.compare);
  const splitPos = useStore(store, (s) => s.splitPos);
  const showGuide = useStore(store, (s) => s.showGuide);
  const wardrobe = useStore(store, (s) => s.wardrobe);
  const activeGarment = useStore(store, (s) => s.activeGarment);

  const { engine } = useEngineContext();
  const [stageDrop, setStageDrop] = useState(false);
  const [draggingSplit, setDraggingSplit] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recSec, setRecSec] = useState(0);

  useEffect(() => {
    const e = createEngine({ video: videoRef.current, canvas: canvasRef.current, store });
    onEngine(e);
    return () => {
      e.destroy();
      onEngine(null);
    };
  }, [store, onEngine]);

  useEffect(() => {
    if (!tracking && recording) stopRecording();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tracking]);

  useEffect(() => () => clearInterval(timerRef.current), []);

  function startRecording() {
    const canvas = canvasRef.current;
    if (!canvas || typeof MediaRecorder === 'undefined' || !canvas.captureStream) return;
    try {
      const stream = canvas.captureStream(30);
      const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9') ? 'video/webm;codecs=vp9' : 'video/webm';
      const mr = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      chunksRef.current = [];
      mr.ondataavailable = (ev) => ev.data?.size && chunksRef.current.push(ev.data);
      mr.onstop = () => {
        const blob = new Blob(chunksRef.current, { type: mr.mimeType || 'video/webm' });
        if (blob.size > 0) {
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = `anywear-clip-${Date.now()}.webm`;
          a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 2000);
        }
      };
      mr.start(250);
      recRef.current = mr;
      setRecSec(0);
      setRecording(true);
      clearInterval(timerRef.current);
      timerRef.current = setInterval(() => setRecSec((s) => s + 1), 1000);
    } catch {}
  }

  function stopRecording() {
    clearInterval(timerRef.current);
    if (recRef.current && recRef.current.state !== 'inactive') recRef.current.stop();
    recRef.current = null;
    setRecording(false);
  }

  const updateSplitFromPointer = (clientX) => {
    const el = frameRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (!rect.width) return;
    const p = Math.max(0.06, Math.min(0.94, (clientX - rect.left) / rect.width));
    store.set({ splitPos: p });
  };

  const onlyWarn = errors.length > 0 && errors.every((e) => e.level === 'warn');
  const cls = { tracking: 'st-ok', partial: 'st-warn', loading: 'st-warn', lost: 'st-bad', error: 'st-bad' }[status] || '';
  const fmtTime = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

  return (
    <div className="workspace">
      <section
        className={'viewport glass' + (tracking ? '' : ' idle') + (stageDrop ? ' drop-active' : '')}
        aria-label="Camera view"
        onDragOver={(e) => {
          if (e.dataTransfer?.types?.includes('Files')) {
            e.preventDefault();
            setStageDrop(true);
          }
        }}
        onDragLeave={() => setStageDrop(false)}
        onDrop={(e) => {
          e.preventDefault();
          setStageDrop(false);
          const f = e.dataTransfer.files?.[0];
          if (f) engine?.loadFile(f);
        }}
      >
        <div
          ref={frameRef}
          className="stage-frame"
          onPointerMove={(e) => {
            if (draggingSplit) updateSplitFromPointer(e.clientX);
          }}
          onPointerUp={() => setDraggingSplit(false)}
          onPointerCancel={() => setDraggingSplit(false)}
        >
          <canvas id="view" ref={canvasRef} width="640" height="480" />
          <video id="cam" ref={videoRef} playsInline muted />

          {tracking && showGuide && status === 'lost' ? <FramingGuide /> : null}

          {tracking && compare ? (
            <div className="split-overlay" style={{ '--split': `${splitPos * 100}%` }}>
              <span className="split-tag before glass-pill">Before</span>
              <span className="split-tag after glass-pill">After</span>
              <div className="split-line">
                <button
                  type="button"
                  className="split-knob glass-pill"
                  aria-label="Drag to compare before and after"
                  onPointerDown={(e) => {
                    e.currentTarget.setPointerCapture?.(e.pointerId);
                    setDraggingSplit(true);
                    updateSplitFromPointer(e.clientX);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowLeft') store.set({ splitPos: Math.max(0.06, splitPos - 0.04) });
                    if (e.key === 'ArrowRight') store.set({ splitPos: Math.min(0.94, splitPos + 0.04) });
                  }}
                >
                  ‹ ›
                </button>
              </div>
            </div>
          ) : null}
        </div>

        <i className="corner-a" />
        <i className="corner-b" />

        {tracking ? (
          <div className="readout" aria-live="polite">
            <span className="glass-pill">
              <i className={'led ' + cls} />
              {statusText}
            </span>
            <div className="readout-right">
              {recording ? (
                <span className="glass-pill rec-pill">
                  <i className="rec-dot" />
                  REC {fmtTime(recSec)}
                </span>
              ) : null}
              <span className="glass-pill">{fabric}</span>
              <span className="glass-pill">{fps} fps</span>
            </div>
          </div>
        ) : null}

        {!tracking ? (
          <div className="start">
            <div className="start-card glass">
              <span className="hero-kicker">Anywear Live Fitting Room</span>
              <h1>
                See it on you, <em>before</em> you buy it.
              </h1>
              <p>
                Drop any store photo or paste a product link, step into the smart framing guide, and watch real-time 3D cloth drape, folds, and room lighting follow every turn.
              </p>
              <ol>
                <li>
                  <b>1</b>Pick or drop a garment
                </li>
                <li>
                  <b>2</b>Start mirror &amp; align frame
                </li>
                <li>
                  <b>3</b>Turn 360° or compare split view
                </li>
              </ol>
              <div className="start-actions">
                <button id="toggleBtn" className="btn primary" disabled={busy || !engine} onClick={() => engine?.toggle()}>
                  <IconCamera />
                  {busy ? 'Loading AI models…' : 'Start camera'}
                </button>
                {!activeGarment && wardrobe[0] ? (
                  <button type="button" className="btn glass-btn" onClick={() => engine?.loadWardrobeItem(wardrobe[0].id)}>
                    Try sample {wardrobe[0].label}
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}

        {stageDrop ? (
          <div className="stage-drop-veil">
            <div className="glass-pill drop-msg">
              <IconUpload />
              Drop clothing photo to wear instantly
            </div>
          </div>
        ) : null}

        <div id="errors" className={'errors' + (onlyWarn ? ' warn' : '')} hidden={!errors.length} role="alert">
          {errors.map((e) => `[${e.key}] ${e.text}`).join('\n\n')}
        </div>
      </section>

      {/* Anywear-inspired floating glass wardrobe carousel */}
      <div className="wardrobe-dock glass" aria-label="Quick wardrobe switcher">
        <span className="dock-label">Wardrobe</span>
        <div className="dock-items">
          {wardrobe.map((item) => (
            <button
              key={item.id}
              type="button"
              className={'dock-item' + (activeGarment === item.id ? ' active' : '')}
              title={item.fullLabel || item.label}
              onClick={() => engine?.loadWardrobeItem(item.id)}
            >
              <img src={item.thumbUrl} alt="" loading="lazy" />
              <span>{item.label}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="bar">
        {tracking ? (
          <button id="toggleBtn" className="btn primary" disabled={busy || !engine} onClick={() => engine?.toggle()}>
            <IconStop />
            Stop camera
          </button>
        ) : null}
        <button id="resetBtn" className="btn glass-btn" onClick={() => engine?.resetAll()}>
          <IconReset />
          Reset
        </button>
        <button id="photoBtn" className="btn glass-btn" disabled={!tracking} title="Save the current picture as a PNG" onClick={() => savePhoto(engine)}>
          <IconDownload />
          Snapshot
        </button>
        <button
          id="recordBtn"
          type="button"
          className={'btn glass-btn' + (recording ? ' rec-active' : '')}
          disabled={!tracking}
          title="Record a live try-on video clip"
          onClick={() => (recording ? stopRecording() : startRecording())}
        >
          <IconVideo />
          {recording ? `Stop (${fmtTime(recSec)})` : 'Record clip'}
        </button>
        <button
          id="compareBtn"
          type="button"
          className={'btn glass-btn' + (compare ? ' active-btn' : '')}
          disabled={!tracking}
          onClick={() => store.set({ compare: !compare })}
        >
          <IconSplit />
          {compare ? 'Exit compare' : 'Before / After'}
        </button>
        <span className="grow" />
        <span className="hint">{tracking ? 'Tip: pinch fingers near chest to pull cloth · drop any shirt onto mirror.' : 'Camera is off.'}</span>
      </div>
    </div>
  );
}
