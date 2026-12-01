import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig } from 'vite';
import { cloudflare } from '@cloudflare/vite-plugin';

export default defineConfig({
  base: '/',
  // The production worker serves its UI from prototype/vanilla/public (see
  // wrangler.jsonc). After any `vite build`, @cloudflare/vite-plugin redirects
  // `wrangler deploy` to dist/, whose assets come from publicDir — so point
  // publicDir at the same directory or every build-then-deploy path (Workers
  // Builds, `npm run deploy`) ships a site with no benchmark.css/js.
  publicDir: 'prototype/vanilla/public',
  plugins: [react(), tailwindcss(), cloudflare()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, '.'),
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('maplibre-gl')) return 'maplibre';
          if (id.includes('hls.js')) return 'hls';
          if (id.includes('/react/') || id.includes('/react-dom/') || id.includes('/scheduler/')) {
            return 'react-vendor';
          }
          if (
            id.includes('lucide-react') ||
            id.includes('/swr/') ||
            id.includes('/motion/') ||
            id.includes('/clsx/') ||
            id.includes('tailwind-merge')
          ) {
            return 'ui-vendor';
          }
          return 'vendor';
        },
      },
    },
  },
  server: {
    // HMR is disabled in AI Studio via DISABLE_HMR env var.
    // Do not modify—file watching is disabled to prevent flickering during agent edits.
    hmr: process.env.DISABLE_HMR !== 'true',
  },
});
