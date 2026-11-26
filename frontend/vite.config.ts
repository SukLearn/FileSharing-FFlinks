import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    strictPort: true,
    // Same-origin API during development (mirrors the nginx proxy in Docker).
    proxy: { '/api': { target: 'http://127.0.0.1:3000', xfwd: true } },
  },
  build: { target: 'es2022', sourcemap: false },
});
