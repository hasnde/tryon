import { createContext, useContext } from 'react';

/** { store, engine } - engine is null until the canvas has mounted. */
export const EngineContext = createContext(null);
export const useEngineContext = () => useContext(EngineContext);
