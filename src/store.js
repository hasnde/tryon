// Tiny external store shared by the React UI and the try-on engine.
// Settings are written by React controls and read by the engine every frame; runtime values (status, fps,
// errors...) are written by the engine and rendered by React.
import { useSyncExternalStore } from 'react';

export const DEFAULT_SETTINGS = {
  camera: '',
  model: 'lite',
  use3D: true,
  cutNeck: true,
  swapViews: false,
  neckW: 0.33,
  neckD: 0.2,
  pull: true,
  showLandmarks: false,
  showMesh: false,
  mirror: true,
  yawComp: true,
  showGarment: true,
  physics: true,
  hideClothes: true,
  hideMode: 'clean',
  matchLight: true,
  realism: true,
  fabric: 'cotton',
  shadowStrength: 1,
  compare: false,
  splitPos: 0.5,
  showGuide: true,
  scale: 1,
  xOff: 0,
  yOff: 0,
  smooth: 1,
};

export const DEFAULT_SAMPLES = [
  { id: '/samples/tshirt.png', url: '/samples/tshirt.png', label: 'T-shirt', fullLabel: 'Sample T-shirt (transparent PNG)', thumbUrl: '/samples/tshirt.png', isSample: true },
  { id: '/samples/hoodie.png', url: '/samples/hoodie.png', label: 'Hoodie', fullLabel: 'Sample hoodie (transparent PNG)', thumbUrl: '/samples/hoodie.png', isSample: true },
  { id: '/samples/tshirt-opaque.jpg', url: '/samples/tshirt-opaque.jpg', label: 'T-shirt JPG', fullLabel: 'Sample T-shirt (JPG, plain background)', thumbUrl: '/samples/tshirt-opaque.jpg', isSample: true },
];

export const DEFAULT_RUNTIME = {
  tracking: false,
  busy: false,
  status: 'Idle',
  statusKind: 'idle',
  fps: '–',
  detFps: '–',
  camRes: '–',
  backend: '–',
  segState: '–',
  metrics: 'No tracking data.',
  garmentInfo: 'No garment loaded.',
  activeGarment: '',
  wardrobe: DEFAULT_SAMPLES,
  errors: [], // [{ key, text, level }]
  cameras: [], // [{ id, label }]
};

const SAVE_KEY = 'tryon.settings.v2';
const SAVED = Object.keys(DEFAULT_SETTINGS).filter((k) => k !== 'camera'); // camera ids change between sessions

function loadSaved() {
  try {
    const raw = JSON.parse(localStorage.getItem(SAVE_KEY) || '{}');
    const out = {};
    for (const k of SAVED) if (k in raw && typeof raw[k] === typeof DEFAULT_SETTINGS[k]) out[k] = raw[k];
    return out;
  } catch {
    return {}; // private mode / blocked storage: just use the defaults
  }
}

export function createStore(initial = { ...DEFAULT_SETTINGS, ...DEFAULT_RUNTIME, ...loadSaved() }) {
  let state = initial;
  let saveTimer = 0;
  const save = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try {
        localStorage.setItem(SAVE_KEY, JSON.stringify(Object.fromEntries(SAVED.map((k) => [k, state[k]]))));
      } catch {}
    }, 300);
  };
  const listeners = new Set();
  return {
    get: () => state,
    set(patch) {
      let changed = false;
      for (const k of Object.keys(patch)) if (!Object.is(state[k], patch[k])) changed = true;
      if (!changed) return;
      state = { ...state, ...patch };
      if (SAVED.some((k) => k in patch)) save();
      listeners.forEach((l) => l());
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

/** React hook: subscribe to one slice of the store. The selector must return a primitive or a stable value. */
export function useStore(store, selector) {
  return useSyncExternalStore(store.subscribe, () => selector(store.get()));
}
