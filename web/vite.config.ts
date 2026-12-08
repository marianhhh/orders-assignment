import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // Same-origin in development: no CORS needed. In production a reverse proxy / CDN routes /api the same way.
    proxy: { '/api': process.env.API_URL ?? 'http://localhost:3000' },
  },
  test: { environment: 'jsdom' },
});
