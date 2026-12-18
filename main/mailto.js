'use strict';

// mailto:-Links (v8.2): CoreMail als Standard-Mailprogramm — Links aus dem
// Browser annehmen (Startargument, open-url, Zweitinstanz) und an den
// Renderer weitergeben.

const { app, ipcMain } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { parseMailtoUrl } = require('../lib/pure');

// Gemeinsame Abhängigkeiten aus main.js — gesetzt durch init()
let addLogEntry, getMainWindow;

function init(ctx) {
  ({ addLogEntry, getMainWindow } = ctx);
}

// ─── mailto:-Links — CoreMail als Standard-Mailprogramm (v8.2) ─────────────
//
// Ein Klick auf einen mailto:-Link im Browser startet CoreMail mit der URL als
// Argument (Linux/Windows) bzw. liefert sie per open-url (macOS). Läuft die
// App schon, kommt sie über die Zweitinstanz herein. Der Renderer holt die
// geparste Adresse per mailto:getPending ab und öffnet «Neue E-Mail».
const findMailto = (argv) =>
  (argv || []).find(a => typeof a === 'string' && a.toLowerCase().startsWith('mailto:')) || null;
let pendingMailto = findMailto(process.argv);

function deliverMailto(url) {
  if (!url) return;
  pendingMailto = url;
  if (getMainWindow() && !getMainWindow().isDestroyed()) {
    getMainWindow().webContents.send('mailto:open');
    if (getMainWindow().isMinimized()) getMainWindow().restore();
    getMainWindow().show();
    getMainWindow().focus();
  }
}

ipcMain.handle('mailto:getPending', () => {
  const url = pendingMailto;
  pendingMailto = null;
  return url ? parseMailtoUrl(url) : null;
});

// macOS liefert URL-Schemata nicht über argv, sondern per Event
app.on('open-url', (event, url) => {
  if (!/^mailto:/i.test(String(url || ''))) return;
  event.preventDefault();
  deliverMailto(url);
});

// Standard-Mailprogramm: Status abfragen / setzen. Unter Linux läuft das über
// xdg-settings mit dem Namen unserer .desktop-Datei (install.sh: coremail.desktop,
// deb/rpm: coremail-desktop.desktop); Electron kennt den Namen sonst nicht.
const LINUX_DESKTOP_FILES = ['coremail.desktop', 'coremail-desktop.desktop'];
function linuxDesktopFileNames() {
  const dirs = [
    path.join(os.homedir(), '.local', 'share', 'applications'),
    '/usr/share/applications', '/usr/local/share/applications'
  ];
  const found = [];
  for (const name of LINUX_DESKTOP_FILES) {
    if (dirs.some(d => { try { return fs.existsSync(path.join(d, name)); } catch (_) { return false; } })) found.push(name);
  }
  return found.length ? found : LINUX_DESKTOP_FILES;
}
function xdgSettings(args) {
  return new Promise((resolve) => {
    try {
      execFile('xdg-settings', args, { timeout: 8000 }, (err, stdout) => resolve(err ? null : String(stdout || '').trim()));
    } catch (_) { resolve(null); }
  });
}

ipcMain.handle('mailto:isDefault', async () => {
  try {
    if (process.platform === 'linux') {
      const current = await xdgSettings(['get', 'default-url-scheme-handler', 'mailto']);
      if (current !== null) return { success: true, isDefault: LINUX_DESKTOP_FILES.includes(current), handler: current || null };
    }
    return { success: true, isDefault: app.isDefaultProtocolClient('mailto') };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('mailto:setDefault', async () => {
  try {
    if (process.platform === 'linux') {
      for (const name of linuxDesktopFileNames()) {
        const r = await xdgSettings(['set', 'default-url-scheme-handler', 'mailto', name]);
        if (r !== null) {
          const check = await xdgSettings(['get', 'default-url-scheme-handler', 'mailto']);
          if (check === name) {
            addLogEntry('settings', 'CoreMail als Standard-Mailprogramm festgelegt', name);
            return { success: true, isDefault: true, handler: name };
          }
        }
      }
      return { success: false, error: 'xdg-settings konnte CoreMail nicht als Standard eintragen. Lege es in den Systemeinstellungen unter «Standard-Anwendungen → E-Mail» fest.' };
    }
    const ok = app.setAsDefaultProtocolClient('mailto');
    if (ok) addLogEntry('settings', 'CoreMail als Standard-Mailprogramm festgelegt', process.platform);
    return ok
      ? { success: true, isDefault: app.isDefaultProtocolClient('mailto') }
      : { success: false, error: 'Das System hat die Registrierung abgelehnt. Lege CoreMail in den Systemeinstellungen als Standard-Mailprogramm fest.' };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

module.exports = { init, findMailto, deliverMailto };
