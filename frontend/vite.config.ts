import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// In dev, requests to /api/* are forwarded to the API Gateway (VITE_API_URL).
// The browser only ever talks to localhost, so the gateway needs no CORS setup.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', '');
  const target = env.VITE_API_URL?.replace(/\/+$/, '');
  return {
    plugins: [react(), tailwindcss()],
    server: {
      port: 5173,
      proxy: target
        ? { '/api': { target, changeOrigin: true, secure: true, rewrite: (p) => p.replace(/^\/api/, '') } }
        : undefined,
    },
  };
});
