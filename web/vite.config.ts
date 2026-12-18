/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  server: {
    // `npm run dev` on the host: proxy to the dockerised API on loopback.
    proxy: {
      '/api': { target: 'http://127.0.0.1:18080', rewrite: (p) => p.replace(/^\/api/, '') },
      '/rpc': { target: 'http://127.0.0.1:8545', rewrite: () => '/' },
    },
  },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
  },
});
