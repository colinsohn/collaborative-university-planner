import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

export default defineConfig({
  root: resolve(import.meta.dirname, 'web'),
  plugins: [react()],
  build: {
    outDir: resolve(import.meta.dirname, 'dist/public'),
    emptyOutDir: true,
    sourcemap: true,
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/health': 'http://127.0.0.1:3000',
      '/auth': 'http://127.0.0.1:3000',
      '/sessions': 'http://127.0.0.1:3000',
      '/groups': 'http://127.0.0.1:3000',
      '/invitations': 'http://127.0.0.1:3000',
      '/export': 'http://127.0.0.1:3000',
      '/ws': {
        target: 'http://127.0.0.1:3000',
        ws: true,
      },
    },
  },
});
