// Vite-Build der Oberfläche (v9.0, ersetzt Create React App)
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { contentSecurityPolicy } = require('./lib/csp.js');

// Strikte CSP als <meta> nur in die gebaute index.html — der Dev-Server
// braucht für React-Refresh ein Inline-Skript (dort setzt main.js die Dev-CSP).
const cspMeta = () => ({
  name: 'coremail-csp-meta',
  apply: 'build',
  transformIndexHtml: () => [{
    tag: 'meta',
    attrs: { 'http-equiv': 'Content-Security-Policy', content: contentSecurityPolicy() },
    injectTo: 'head-prepend'
  }]
});

export default defineConfig({
  // Relative Pfade: die App lädt build/index.html über file://
  base: './',
  plugins: [react(), cspMeta()],
  build: {
    outDir: 'build',
    emptyOutDir: true,
    // Electron 45 = Chromium 142
    target: 'chrome140',
    sourcemap: false,
    chunkSizeWarningLimit: 2500
  },
  server: {
    port: 3000,
    strictPort: true
  }
});
