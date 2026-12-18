// Paket-Inhalt (v9.0): Jede Datei, die der Main-Prozess lokal lädt, muss in
// build.files stehen — sonst startet die gepackte App nicht, obwohl
// `npm start` im Repo problemlos läuft.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const files = pkg.build.files.filter((f) => !f.startsWith('!'));

// Einfache Glob-Prüfung für die hier verwendeten Muster («x.js», «dir/**/*»)
function isPackaged(relPath) {
  return files.some((pattern) => {
    if (pattern.endsWith('/**/*')) return relPath.startsWith(pattern.slice(0, -4));
    return relPath === pattern;
  });
}

function localRequires(relFile, seen = new Set()) {
  if (seen.has(relFile)) return seen;
  seen.add(relFile);
  const source = fs.readFileSync(path.join(ROOT, relFile), 'utf8');
  for (const [, spec] of source.matchAll(/require\(\s*'(\.{1,2}\/[^']+)'\s*\)/g)) {
    let target = path.posix.normalize(path.posix.join(path.posix.dirname(relFile), spec));
    if (!path.extname(target)) target += '.js';
    if (target === 'package.json') continue; // electron-builder packt sie immer
    localRequires(target, seen);
  }
  return seen;
}

test('build.files enthält alles, was main.js und preload.js lokal laden', () => {
  const needed = [...localRequires('main.js'), ...localRequires('preload.js')];
  const missing = needed.filter((rel) => !isPackaged(rel));
  assert.deepEqual(missing, [], `fehlt in package.json → build.files: ${missing.join(', ')}`);
  assert.ok(needed.some((rel) => rel.startsWith('main/')), 'main/-Module werden geladen');
});

test('package.json "main" zeigt auf den Main-Prozess', () => {
  assert.equal(pkg.main, 'main.js');
  assert.ok(isPackaged(pkg.main));
});

test('Module unter main/ suchen Dateien relativ zur Projektwurzel', () => {
  // Beim Aufteilen von main.js (v9.0) zeigte __dirname plötzlich auf main/ —
  // Fenster-, Benachrichtigungs- und Theme-Icons wurden nicht mehr gefunden.
  const offenders = [];
  for (const file of fs.readdirSync(path.join(ROOT, 'main')).filter((f) => f.endsWith('.js'))) {
    const source = fs.readFileSync(path.join(ROOT, 'main', file), 'utf8');
    for (const line of source.split('\n')) {
      if (/\b__dirname\b/.test(line) && !/path\.join\(__dirname,\s*'\.\.'\)/.test(line) && !/^\s*\/\//.test(line)) {
        offenders.push(`main/${file}: ${line.trim()}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});
