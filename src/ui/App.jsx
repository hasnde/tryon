import { useMemo, useState } from 'react';
import { createStore, useStore } from '../store.js';
import { EngineContext } from './EngineContext.jsx';
import Stage from './Stage.jsx';
import Panel from './Panel.jsx';
import { IconSplit, IconGuide } from './icons.jsx';

export default function App() {
  const store = useMemo(() => createStore(), []);
  const [engine, setEngine] = useState(null);
  const ctx = useMemo(() => ({ store, engine }), [store, engine]);
  const compare = useStore(store, (s) => s.compare);
  const showGuide = useStore(store, (s) => s.showGuide);
  const tracking = useStore(store, (s) => s.tracking);

  return (
    <EngineContext.Provider value={ctx}>
      {/* ambient aurora orbs that illuminate the frosted glass surfaces */}
      <div className="aurora" aria-hidden="true">
        <span className="orb orb-a" />
        <span className="orb orb-b" />
        <span className="orb orb-c" />
      </div>

      {/* steep alpha curve used by the compositor to turn stretched low-res masks into crisp (not blurry) edges */}
      <svg width="0" height="0" style={{ position: 'absolute' }} aria-hidden="true" focusable="false">
        <filter id="crispAlpha" colorInterpolationFilters="sRGB" x="0" y="0" width="100%" height="100%">
          <feComponentTransfer>
            <feFuncA type="linear" slope="7" intercept="-3" />
          </feComponentTransfer>
        </filter>
      </svg>

      <header className="mast glass">
        <div className="brand">
          <span className="wordmark">Anywear Studio</span>
          <span className="meta">Ultra-Real 3D Fitting</span>
        </div>
        <div className="mast-actions">
          <button
            type="button"
            className={'pill-btn' + (compare ? ' active' : '')}
            disabled={!tracking}
            title="Toggle Before / After split mirror"
            onClick={() => store.set({ compare: !compare })}
          >
            <IconSplit />
            Compare
          </button>
          <button
            type="button"
            className={'pill-btn' + (showGuide ? ' active' : '')}
            title="Toggle smart framing alignment guide"
            onClick={() => store.set({ showGuide: !showGuide })}
          >
            <IconGuide />
            Framing guide
          </button>
          <span className="privacy">On-device AI · Video stays private</span>
        </div>
      </header>

      <main>
        <Stage store={store} onEngine={setEngine} />
        <Panel />
      </main>
    </EngineContext.Provider>
  );
}
