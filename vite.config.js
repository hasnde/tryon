import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // 'mpa' = unknown URLs are real 404s (the app checks for model files with HEAD requests; an SPA fallback would answer 200 with index.html)
  appType: 'mpa',
  server: { port: 5173, host: true },
  build: { chunkSizeWarningLimit: 2500, target: 'es2022' },
  optimizeDeps: { exclude: ['@mediapipe/tasks-vision'] },
});
