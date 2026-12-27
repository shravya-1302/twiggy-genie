import { fileURLToPath } from 'node:url';
import { loadEnv, defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const env = loadEnv('development', fileURLToPath(new URL('../', import.meta.url)), 'TWIGGY_');

// The built app is served by the Express backend at /genie/.
export default defineConfig({
  base: '/genie/',
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': `http://127.0.0.1:${env.TWIGGY_PORT || 4000}`,
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
