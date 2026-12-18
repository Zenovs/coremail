#!/usr/bin/env node
// End-to-End-Tests: startet das echte main.js in Electron — Fenster
// unsichtbar, eigenes HOME je Szenario — und prüft die App von der
// Oberfläche aus (window.electronAPI), gegen lokale Test-Server.
//
//   npm run test:e2e              alle Szenarien
//   npm run test:e2e -- imap csp  nur diese
//
// Voraussetzung: `npm run react-build` (die App lädt build/index.html).
// Linux ohne Bildschirm (CI): xvfb-run -a npm run test:e2e
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const SCENARIO_DIR = path.join(__dirname, 'scenarios');
const HARNESS = path.join(__dirname, 'harness.js');
const PHASE_TIMEOUT_MS = 180_000;

// Ausserhalb von Electron liefert das Paket den Pfad zur Electron-Binary.
const electronBinary = require('electron');

function scenarioFiles(wanted) {
  const all = fs.readdirSync(SCENARIO_DIR).filter((f) => f.endsWith('.e2e.js')).sort();
  const names = all.map((f) => f.replace(/\.e2e\.js$/, ''));
  const unknown = wanted.filter((w) => !names.includes(w));
  if (unknown.length) {
    console.error(`Unbekanntes Szenario: ${unknown.join(', ')} (vorhanden: ${names.join(', ')})`);
    process.exit(2);
  }
  return all.filter((f, i) => !wanted.length || wanted.includes(names[i]));
}

function isolatedEnv(home, extra) {
  const env = { ...process.env, ...extra };
  // Sonst startet die Binary als reines Node und main.js scheitert sofort.
  delete env.ELECTRON_RUN_AS_NODE;
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_DOWNLOAD_DIR: path.join(home, 'Downloads'),
    CM_HOME: home
  });
  for (const dir of ['Downloads', '.config', '.local/share', '.cache', 'AppData/Roaming', 'AppData/Local']) {
    fs.mkdirSync(path.join(home, dir), { recursive: true });
  }
  return env;
}

function runPhase(scenarioPath, home, phase) {
  return new Promise((resolve) => {
    const env = isolatedEnv(home, {
      ...(phase.env || {}),
      CM_E2E_SCENARIO: scenarioPath,
      CM_E2E_PHASE: phase.name || ''
    });
    // --no-sandbox: Ubuntu 24.04 (und damit GitHub Actions) verbietet die
    // Namespaces, die Chromiums Sandbox braucht. Getestet wird hier die App,
    // nicht die Sandbox; die bleibt im Produktivbetrieb aktiv.
    const child = spawn(electronBinary, ['--no-sandbox', HARNESS], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const checks = [];
    let log = '';
    let buffered = '';
    const timer = setTimeout(() => {
      checks.push({ label: `Zeitlimit ${PHASE_TIMEOUT_MS / 1000}s überschritten`, ok: false });
      child.kill('SIGKILL');
    }, PHASE_TIMEOUT_MS);

    child.stdout.on('data', (chunk) => {
      buffered += chunk.toString('utf8');
      let idx;
      while ((idx = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, idx);
        buffered = buffered.slice(idx + 1);
        if (line.startsWith('E2E-CHECK ')) checks.push(JSON.parse(line.slice('E2E-CHECK '.length)));
        else log += line + '\n';
      }
    });
    child.stderr.on('data', (chunk) => { log += chunk.toString('utf8'); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 && !checks.some((c) => !c.ok)) {
        checks.push({ label: `Electron beendet mit Code ${code}`, ok: false });
      }
      if (checks.length === 0) checks.push({ label: 'keine Prüfung gelaufen', ok: false });
      resolve({ checks, log });
    });
  });
}

async function main() {
  if (!fs.existsSync(path.join(ROOT, 'build', 'index.html'))) {
    console.error('build/index.html fehlt — zuerst `npm run react-build` ausführen.');
    process.exit(2);
  }
  let failed = 0;
  let passed = 0;
  for (const file of scenarioFiles(process.argv.slice(2))) {
    const scenarioPath = path.join(SCENARIO_DIR, file);
    const scenario = require(scenarioPath);
    const name = file.replace(/\.e2e\.js$/, '');
    const skip = typeof scenario.skip === 'function' ? scenario.skip() : null;
    if (skip) {
      console.log(`\n${name}: übersprungen — ${skip}`);
      continue;
    }
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `coremail-e2e-${name}-`));
    const phases = scenario.phases || [{ name: '' }];
    for (const phase of phases) {
      console.log(`\n${name}${phase.name ? ` (${phase.name})` : ''}`);
      const { checks, log } = await runPhase(scenarioPath, home, phase);
      for (const c of checks) {
        console.log(`  ${c.ok ? '✓' : '✗'} ${c.label}${c.ok ? '' : `\n      ${String(c.detail || '').split('\n').join('\n      ')}`}`);
      }
      const bad = checks.filter((c) => !c.ok).length;
      failed += bad;
      passed += checks.length - bad;
      if (bad && process.env.CM_E2E_VERBOSE !== '0') {
        console.log('  --- Ausgabe der App ---');
        console.log(log.split('\n').filter(Boolean).slice(-40).map((l) => `  | ${l}`).join('\n'));
      }
    }
    if (!failed) fs.rmSync(home, { recursive: true, force: true });
  }
  console.log(`\n${passed} bestanden, ${failed} fehlgeschlagen`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
