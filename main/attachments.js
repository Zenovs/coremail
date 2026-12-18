'use strict';

// Anhänge speichern und öffnen (v9.0): sichere Dateinamen, Herkunftsmarkierung
// wie bei Browser-Downloads und Warnung vor ausführbaren Dateien.

const { app, dialog, ipcMain, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const security = require('../lib/security');

// Gemeinsame Abhängigkeiten aus main.js — gesetzt durch init()
let getMainWindow, store;

function init(ctx) {
  ({ getMainWindow, store } = ctx);
}

// === ATTACHMENT DOWNLOAD ===
// v9.0: Herkunftsmarkierung wie ein Browser-Download — Windows (Mark-of-the-Web)
// aktiviert damit SmartScreen und die geschützte Ansicht von Office, macOS
// Gatekeeper. Best effort: Dateisysteme ohne ADS/xattr ignorieren den Fehler.
async function markAsDownloaded(filePath) {
  try {
    if (process.platform === 'win32') {
      await fs.promises.writeFile(`${filePath}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n');
    } else if (process.platform === 'darwin') {
      const stamp = Math.floor(Date.now() / 1000).toString(16);
      await new Promise(/** @param {(v?: unknown) => void} resolve */ resolve => require('child_process').execFile('xattr',
        ['-w', 'com.apple.quarantine', `0081;${stamp};CoreMail Desktop;`, filePath], () => resolve()));
    }
  } catch (_) {}
}

// Pfade, die attachment:saveAll in dieser Sitzung geschrieben hat — nur diese
// darf attachment:openFile öffnen (vorher: jede Datei im Download-Ordner).
const savedAttachmentPaths = new Set();

ipcMain.handle('attachment:saveAll', async (event, attachments) => {
  const settings = store.get('appSettings', {});
  const downloadPath = settings.downloadPath || app.getPath('downloads');
  if (!Array.isArray(attachments)) return { success: false, error: 'Ungültige Anhänge' };

  const results = [];
  for (const att of attachments) {
    // Basisname ohne Bidi-/Steuerzeichen; gleichnamige Dateien werden nicht
    // mehr stillschweigend überschrieben, sondern «name (1).pdf»
    const safeFilename = security.uniqueFilename(
      security.sanitizeAttachmentFilename(att?.filename),
      name => fs.existsSync(path.join(downloadPath, name))
    );
    try {
      if (typeof att?.content !== 'string') throw new Error('Kein Inhalt');
      const filePath = path.join(downloadPath, safeFilename);
      const buffer = Buffer.from(att.content, 'base64');
      // async statt writeFileSync — grosse Anhänge blockierten sonst den
      // gesamten Main-Prozess für die Dauer des Disk-Writes. flag 'wx':
      // niemals eine bestehende Datei überschreiben.
      await fs.promises.writeFile(filePath, buffer, { flag: 'wx' });
      await markAsDownloaded(filePath);
      savedAttachmentPaths.add(path.resolve(filePath));
      results.push({ filename: safeFilename, success: true, path: filePath });
    } catch (error) {
      results.push({ filename: safeFilename, success: false, error: error.message });
    }
  }
  return { success: true, results };
});

ipcMain.handle('attachment:openFile', async (event, filePath) => {
  try {
    if (typeof filePath !== 'string' || !savedAttachmentPaths.has(path.resolve(filePath))) {
      return { success: false, error: 'Nur eben gespeicherte Anhänge können geöffnet werden' };
    }
    // v9.0: ausführbare Typen nur nach ausdrücklicher Bestätigung im Main-
    // Dialog (vom Renderer nicht zu umgehen); Standard ist «Abbrechen».
    if (security.isDangerousFile(filePath)) {
      const { response } = await dialog.showMessageBox(getMainWindow(), {
        type: 'warning',
        buttons: ['Abbrechen', 'Trotzdem öffnen'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        title: 'Möglicherweise gefährlicher Anhang',
        message: `«${path.basename(filePath)}» kann Programme ausführen.`,
        detail: 'Öffne solche Dateien nur, wenn du den Absender kennst und den Anhang erwartet hast. '
          + 'Betrüger tarnen Schadsoftware oft als Rechnung oder Lieferschein.\n\n'
          + 'Die Datei liegt bereits im Download-Ordner.'
      });
      if (response !== 1) return { success: false, canceled: true };
    }
    const openErr = await shell.openPath(filePath);
    return openErr ? { success: false, error: openErr } : { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle('attachment:selectDownloadFolder', async () => {
  const result = await dialog.showOpenDialog(getMainWindow(), {
    properties: ['openDirectory'],
    title: 'Download-Ordner auswählen'
  });
  
  if (!result.canceled && result.filePaths.length > 0) {
    // v9.0: Main speichert den gewählten Ordner selbst (siehe app:saveSettings)
    store.set('appSettings', { ...store.get('appSettings', {}), downloadPath: result.filePaths[0] });
    return { success: true, path: result.filePaths[0] };
  }
  return { success: false, canceled: true };
});

module.exports = { init };
