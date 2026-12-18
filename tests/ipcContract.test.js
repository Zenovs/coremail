// IPC-Vertrag (v9.0): Jeder Kanal, den preload.js aufruft, braucht einen
// Handler im Main-Prozess — sonst scheitert der Aufruf erst zur Laufzeit mit
// «No handler registered». Umgekehrt ist ein Handler ohne Aufrufer tote
// Angriffsfläche. Die Typen dazu stehen in types/ipc.d.ts.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const mainSources = [
  'main.js',
  ...fs.readdirSync(path.join(ROOT, 'main')).filter((f) => f.endsWith('.js')).map((f) => `main/${f}`)
].map((rel) => ({ rel, src: read(rel) }));
const preload = read('preload.js');

function channels(src, pattern) {
  return [...src.matchAll(pattern)].map((m) => m[1]);
}

const invoked = new Set(channels(preload, /ipcRenderer\.invoke\('([^']+)'/g));
const subscribed = new Set(channels(preload, /ipcRenderer\.on\('([^']+)'/g));
const unsubscribed = new Set(channels(preload, /ipcRenderer\.removeAllListeners\('([^']+)'/g));
const handled = mainSources.flatMap(({ src }) => channels(src, /ipcMain\.handle\('([^']+)'/g));
const sent = new Set(mainSources.flatMap(({ src }) => channels(src, /webContents\.send\('([^']+)'/g)));

test('preload ruft IPC nur über feste Kanalnamen auf', () => {
  // Ein berechneter Kanalname (Variable, Template-String) entzöge sich der
  // Prüfung unten und liesse den Renderer beliebige Handler ansprechen.
  assert.doesNotMatch(preload, /ipcRenderer\.(invoke|send|sendSync|on|once)\((?!')/);
  assert.ok(invoked.size > 50, `zu wenige Kanäle gefunden (${invoked.size}) — Muster veraltet?`);
});

test('Main-Prozess registriert Handler nur mit festen Kanalnamen', () => {
  for (const { rel, src } of mainSources) {
    assert.doesNotMatch(src, /ipcMain\.(handle|handleOnce|on|once)\((?!')/, rel);
  }
});

test('jeder Kanal aus preload.js hat einen Handler', () => {
  const missing = [...invoked].filter((ch) => !handled.includes(ch));
  assert.deepEqual(missing, []);
});

test('kein Handler ohne Aufrufer in preload.js', () => {
  const orphaned = handled.filter((ch) => !invoked.has(ch));
  assert.deepEqual(orphaned, []);
});

test('kein Kanal wird doppelt registriert', () => {
  // Electron wirft beim zweiten ipcMain.handle für denselben Kanal.
  const dupes = handled.filter((ch, i) => handled.indexOf(ch) !== i);
  assert.deepEqual(dupes, []);
});

test('Ereignisse vom Main-Prozess haben einen Empfänger und umgekehrt', () => {
  assert.deepEqual([...sent].filter((ch) => !subscribed.has(ch)).sort(), [], 'gesendet, aber nie abonniert');
  assert.deepEqual([...subscribed].filter((ch) => !sent.has(ch)).sort(), [], 'abonniert, aber nie gesendet');
});

test('jedes Abonnement lässt sich wieder abmelden', () => {
  const leaking = [...subscribed].filter((ch) => !unsubscribed.has(ch));
  assert.deepEqual(leaking, []);
});

test('jede Funktion der Brücke steht im Vertrag types/ipc.d.ts', () => {
  const contract = read('types/ipc.d.ts');
  const body = contract.slice(contract.indexOf('export interface ElectronAPI'));
  const declared = new Set(channels(body, /^\s{2}(\w+)\(/gm));
  const exposed = channels(preload, /^\s{2}(\w+): \(/gm);
  assert.ok(exposed.length > 50, `zu wenige Funktionen gefunden (${exposed.length})`);
  assert.deepEqual(exposed.filter((name) => !declared.has(name)), [], 'in preload.js, fehlt im Vertrag');
  assert.deepEqual([...declared].filter((name) => !exposed.includes(name)), [], 'im Vertrag, fehlt in preload.js');
});
