import { memo } from 'react';
import { useStore } from '../store.js';
import { useEngineContext } from './EngineContext.jsx';

/** Checkbox bound to one boolean setting. */
export const Check = memo(function Check({ id, label, hint }) {
  const { store } = useEngineContext();
  const value = useStore(store, (s) => s[id]);
  return (
    <label className="toggle">
      <span>
        {label}
        {hint ? <small>{hint}</small> : null}
      </span>
      <input id={id} type="checkbox" checked={!!value} onChange={(e) => store.set({ [id]: e.target.checked })} />
    </label>
  );
});

/** Range slider bound to one numeric setting; `format` renders the value label. */
export const Slider = memo(function Slider({ id, label, min, max, step, format }) {
  const { store } = useEngineContext();
  const value = useStore(store, (s) => s[id]);
  return (
    <label className="slider">
      <span className="head">
        {label}
        {format ? <output htmlFor={id}>{format(value)}</output> : null}
      </span>
      <input id={id} type="range" min={min} max={max} step={step} value={value} onChange={(e) => store.set({ [id]: Number(e.target.value) })} />
    </label>
  );
});

/** Select bound to one string setting. */
export const Select = memo(function Select({ id, field = id, options, className }) {
  const { store } = useEngineContext();
  const value = useStore(store, (s) => s[field]);
  return (
    <select id={id} className={className} value={value} onChange={(e) => store.set({ [field]: e.target.value })}>
      {options.map(([v, label]) => (
        <option key={v} value={v}>
          {label}
        </option>
      ))}
    </select>
  );
});
