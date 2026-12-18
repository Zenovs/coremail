// E2E-Harness: läuft als Electron-Hauptskript, lädt das echte main.js und
// führt danach ein Szenario aus (CM_E2E_SCENARIO, Phase CM_E2E_PHASE).
//
// Was abgefangen wird, damit nichts auf dem echten Desktop passiert:
//   - Fenster bleiben unsichtbar, kein Tray-Icon
//   - dialog.showMessageBox antwortet mit ctx.dialogResponse und wird protokolliert
//   - shell.openPath / shell.openExternal werden nur protokolliert
//   - safeStorage kann vorgetäuscht werden (CM_FAKE_SS_BACKEND, CM_FAKE_SS_KEY),
//     damit der Schlüsselbund des Rechners unberührt bleibt
//   - Kamera/Mikrofon sind virtuell (Chromium-Testgerät)
//
// Ergebnisse gehen als «E2E-CHECK {json}» auf stdout; run.js wertet sie aus.
const Module = require('node:module');
const path = require('node:path');
const crypto = require('node:crypto');
const util = require('node:util');

const ROOT = path.join(__dirname, '..', '..');

const ctx = {
  dialogResponse: 0,
  dialogs: [],
  opened: [],
  externals: []
};

function fakeSafeStorage(backend, keyName) {
  const key = crypto.createHash('sha256').update(keyName || 'k1').digest();
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => backend,
    encryptString(text) {
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), body]);
    },
    decryptString(buf) {
      const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
      d.setAuthTag(buf.subarray(12, 28));
      return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
    }
  };
}

let electronProxy = null;
let HiddenWindow = null;
const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  const mod = originalLoad.call(this, request, ...rest);
  if (request !== 'electron') return mod;
  if (electronProxy) return electronProxy;

  HiddenWindow = class extends mod.BrowserWindow {
    constructor(opts = {}) {
      super({ ...opts, show: false });
      HiddenWindow.last = this;
    }
    show() {}
    focus() {}
  };
  class NoTray {
    setToolTip() {} setContextMenu() {} on() {} setImage() {} destroy() {}
  }
  const dialog = new Proxy(mod.dialog, {
    get(target, key) {
      if (key === 'showMessageBox') {
        return async (...args) => {
          const opts = args[args.length - 1] || {};
          ctx.dialogs.push({ message: opts.message, detail: opts.detail });
          return { response: ctx.dialogResponse };
        };
      }
      return target[key];
    }
  });
  const shell = new Proxy(mod.shell, {
    get(target, key) {
      if (key === 'openPath') return async (p) => { ctx.opened.push(p); return ''; };
      if (key === 'openExternal') return async (u) => { ctx.externals.push(u); };
      return target[key];
    }
  });
  const safeStorage = process.env.CM_FAKE_SS_BACKEND
    ? fakeSafeStorage(process.env.CM_FAKE_SS_BACKEND, process.env.CM_FAKE_SS_KEY)
    : null;

  electronProxy = new Proxy(mod, {
    get(target, key) {
      if (key === 'BrowserWindow') return HiddenWindow;
      if (key === 'Tray') return NoTray;
      if (key === 'dialog') return dialog;
      if (key === 'shell') return shell;
      if (key === 'safeStorage' && safeStorage) return safeStorage;
      return target[key];
    }
  });
  return electronProxy;
};

const report = (record) => process.stdout.write(`E2E-CHECK ${JSON.stringify(record)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Virtuelle Kamera/Mikrofon: ohne Gerät (CI-Runner) bricht getUserMedia mit
// «NotFoundError» ab, bevor die App über die Berechtigung entscheidet.
require('electron').app.commandLine.appendSwitch('use-fake-device-for-media-stream');

require(path.join(ROOT, 'main.js'));
const { app } = require('electron');

async function waitForWindow() {
  for (let i = 0; i < 150; i++) {
    if (HiddenWindow && HiddenWindow.last) return HiddenWindow.last;
    await sleep(100);
  }
  throw new Error('Hauptfenster wurde nicht erstellt');
}

app.whenReady().then(async () => {
  let exitCode = 0;
  try {
    const scenario = require(process.env.CM_E2E_SCENARIO);
    const win = await waitForWindow();
    if (win.webContents.isLoading() || !win.webContents.getURL()) {
      await new Promise((r) => win.webContents.once('did-finish-load', r));
    }
    await sleep(1500); // React rendert, Start-Migrationen laufen

    const js = (code) => win.webContents.executeJavaScript(code, true);
    // Ruft window.electronAPI im Renderer auf — genau wie die Oberfläche.
    const call = (expr) => js(`(async () => JSON.stringify(await ${expr}))()`).then((s) => (s === undefined ? undefined : JSON.parse(s)));
    const check = async (label, fn) => {
      try {
        await fn();
        report({ label, ok: true });
      } catch (err) {
        exitCode = 1;
        report({ label, ok: false, detail: err && err.message ? err.message : util.inspect(err) });
      }
    };

    await scenario.run({
      app, win, js, call, check, sleep, ctx,
      root: ROOT,
      home: process.env.CM_HOME,
      phase: process.env.CM_E2E_PHASE || ''
    });
  } catch (err) {
    exitCode = 1;
    report({ label: 'Szenario abgebrochen', ok: false, detail: err && err.stack ? err.stack : String(err) });
  }
  app.exit(exitCode);
});
