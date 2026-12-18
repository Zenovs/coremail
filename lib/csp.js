// ─── Content-Security-Policy der App-Oberfläche (v9.0) ──────────────────────
// Eine Quelle für beide Stellen: main.js setzt sie als Response-Header (greift
// auch bei file://), vite.config.mjs schreibt sie zusätzlich als <meta> in die
// gebaute index.html. Ohne 'unsafe-inline' bei Skripten: eingeschleustes
// <script> oder ein onerror="…"-Attribut läuft nicht, selbst wenn etwas am
// HTML-Filter vorbeikäme. Vite erzeugt keine Inline-Skripte mehr (CRA tat es).

const production = {
  'default-src': ["'self'"],
  'script-src': ["'self'"],
  // Inline-Styles: React-style-Attribute und Tailwind-Laufzeitklassen
  'style-src': ["'self'", "'unsafe-inline'"],
  // Schriften sind lokal gebündelt (vorher Google Fonts bei jedem Start)
  'font-src': ["'self'", 'data:'],
  // Mail-Bilder; die Mail selbst läuft im Iframe mit eigener, strengerer CSP
  'img-src': ["'self'", 'data:', 'blob:', 'https:', 'http:'],
  // Der Renderer spricht nur über IPC mit dem Netz
  'connect-src': ["'self'"],
  // EmailHtmlFrame nutzt srcdoc
  'frame-src': ["'self'", 'data:'],
  'media-src': ["'self'", 'data:', 'blob:'],
  'worker-src': ["'none'"],
  'object-src': ["'none'"],
  'base-uri': ["'none'"],
  'form-action': ["'none'"]
};

// Vite-Dev-Server: React-Refresh braucht Inline-Skript und eval, HMR einen WebSocket
const development = {
  ...production,
  'script-src': ["'self'", "'unsafe-inline'", "'unsafe-eval'", 'http://localhost:3000'],
  'connect-src': ["'self'", 'http://localhost:3000', 'ws://localhost:3000']
};

function serialize(policy) {
  return Object.entries(policy).map(([key, values]) => `${key} ${values.join(' ')}`).join('; ');
}

function contentSecurityPolicy({ dev = false } = {}) {
  return serialize(dev ? development : production);
}

module.exports = { contentSecurityPolicy };
