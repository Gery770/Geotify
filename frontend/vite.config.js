import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// In dev (npm run dev) the Vite server stands in for the nginx gateway and
// forwards /api/<service> to services running on ports 4001-4004.
const svc = (port) => ({ target: `http://localhost:${port}`, rewrite: (p) => p.replace(/^\/api\/[a-z]+/, '') });

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api/auth': svc(4001),
      '/api/claims': svc(4002),
      '/api/music': svc(4003),
      '/api/admin': svc(4004),
    },
  },
});
