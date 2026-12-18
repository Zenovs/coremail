'use strict';

// Updates (v9.0): Release-Suche auf GitHub, signierte SHA256SUMS prüfen,
// herunterladen, installieren und Sicherungen wiederherstellen. Der Zustand
// liegt hier im Main-Prozess — der Renderer kann nur auslösen.

const { app, ipcMain, shell } = require('electron');
const APP_VERSION = require('../package.json').version;
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const updateVerify = require('../lib/updateVerify');
const { Readable } = require('stream');
const { compareVersions } = require('../lib/pure');
const { spawn } = require('child_process');
const { pipeline: streamPipeline } = require('stream/promises');

// Gemeinsame Abhängigkeiten aus main.js — gesetzt durch init()
let GITHUB_REPO, getMainWindow, store;

function init(ctx) {
  ({ GITHUB_REPO, getMainWindow, store } = ctx);
}

// ============ UPDATE FUNCTIONS ============

// v6.5.0: Plattform-spezifische Asset-Suche im GitHub Release.
// Linux  → .AppImage (Arch x86_64/arm64) — In-App-Update mit Hash-Check
// macOS  → .dmg      (Arch arm64/x64)    — wird an Finder übergeben
// Windows → .exe     (Arch x64)          — wird an NSIS-Installer übergeben
function getPlatformAssetMatcher() {
  const platform = process.platform;
  if (platform === 'linux') {
    return {
      ext: '.appimage',
      archSuffix: process.arch === 'arm64' ? 'arm64' : 'x86_64',
      kind: 'appimage'
    };
  }
  if (platform === 'darwin') {
    return {
      ext: '.dmg',
      archSuffix: process.arch === 'arm64' ? 'arm64' : 'x64',
      kind: 'dmg'
    };
  }
  if (platform === 'win32') {
    return {
      ext: '.exe',
      archSuffix: 'x64',
      kind: 'exe'
    };
  }
  return null;
}

// v9.0: Der Update-Zustand liegt im Main-Prozess. Der Renderer sagt nur noch
// «herunterladen» bzw. «installieren»; URL, Dateiname und Pfad stammen
// ausschliesslich aus dem eigenen GitHub-Check. Vorher reichte der Renderer
// sie durch (z.B. ein Dateiname mit ../) und das Manifest war optional.
let pendingUpdate = null;    // { version, downloadUrl, sumsUrl, sigUrl, assetName }
let downloadedUpdate = null; // { version, filePath, sha256, size }

async function checkForUpdates(silent = false) {
  // 15-second hard timeout — raw https.get has no timeout and hangs indefinitely
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const resp = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, {
      headers: { 'User-Agent': 'CoreMail-Desktop', 'Accept': 'application/vnd.github.v3+json' },
      signal: controller.signal
    });
    clearTimeout(timer);

    if (!resp.ok) throw new Error(`GitHub API HTTP ${resp.status}`);
    /** @type {{ tag_name?: string, assets?: Array<{ name?: string, browser_download_url?: string }>, html_url?: string, body?: string, published_at?: string }} */
    const release = await resp.json();

    const latestVersion = String(release.tag_name || '').replace(/^v/, '');
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const matcher = getPlatformAssetMatcher();
    const platformAsset = matcher && updateVerify.isValidVersion(latestVersion)
      ? assets.find(a => {
          const name = String(a.name || '');
          const lower = name.toLowerCase();
          return lower.endsWith(matcher.ext) &&
            lower.includes(matcher.archSuffix.toLowerCase()) &&
            updateVerify.isValidUpdateAssetName(name, latestVersion) &&
            a.browser_download_url;
        })
      : null;
    const hasUpdate = !!platformAsset && compareVersions(latestVersion, APP_VERSION) > 0;
    const assetUrl = (name) => assets.find(a => a.name === name)?.browser_download_url || null;
    pendingUpdate = hasUpdate ? {
      version: latestVersion,
      downloadUrl: platformAsset.browser_download_url,
      sumsUrl: assetUrl('SHA256SUMS.txt'),
      sigUrl: assetUrl('SHA256SUMS.txt.sig'),
      assetName: platformAsset.name
    } : null;
    const downloadUrl = pendingUpdate?.downloadUrl || null;
    const signed = !!(pendingUpdate?.sumsUrl && pendingUpdate?.sigUrl);
    const releaseUrl = release.html_url || null;
    const assetKind = matcher?.kind || null;

    if (hasUpdate && !silent && getMainWindow()) {
      getMainWindow().webContents.send('update:available', { version: latestVersion, notes: release.body || '', downloadUrl, releaseUrl, assetKind, signed });
    }

    return { success: true, currentVersion: APP_VERSION, latestVersion, hasUpdate, releaseNotes: release.body || '', downloadUrl, releaseUrl, assetKind, signed, publishedAt: release.published_at };
  } catch (e) {
    clearTimeout(timer);
    const msg = e.name === 'AbortError' ? 'Timeout — GitHub API nicht erreichbar (>15s)' : e.message;
    return { success: false, error: msg, currentVersion: APP_VERSION };
  }
}

async function computeFileSha256(filePath) {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(filePath);
  return new Promise((resolve, reject) => {
    stream.on('data', d => hash.update(d));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

// Lädt eine Release-Datei. Start nur beim offiziellen Repo (passende Version),
// jede Weiterleitung wird einzeln geprüft (nur GitHubs Asset-CDN).
async function fetchReleaseAsset(url, version, signal) {
  if (!updateVerify.isOfficialReleaseUrl(url, version)) {
    throw new Error('Update-URL nicht vertrauenswürdig (nur offizielle GitHub-Releases erlaubt)');
  }
  let current = url;
  for (let hop = 0; hop < 6; hop++) {
    const resp = await fetch(current, {
      headers: { 'User-Agent': 'CoreMail-Desktop', 'Accept': 'application/octet-stream' },
      redirect: 'manual',
      signal
    });
    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get('location');
      try { await resp.body?.cancel(); } catch (_) {}
      const next = location ? new URL(location, current).toString() : null;
      if (!next || !updateVerify.isAllowedRedirectUrl(next)) {
        throw new Error('Update-Download wurde auf eine unerwartete Adresse umgeleitet');
      }
      current = next;
      continue;
    }
    if (!resp.ok) throw new Error(`HTTP-Fehler: ${resp.status}`);
    return resp;
  }
  throw new Error('Zu viele Weiterleitungen beim Update-Download');
}

async function fetchReleaseText(url, version, signal) {
  const resp = await fetchReleaseAsset(url, version, signal);
  if (parseInt(resp.headers.get('content-length') || '0', 10) > 256 * 1024) {
    throw new Error('Release-Manifest ist unerwartet gross');
  }
  const text = await resp.text();
  if (text.length > 256 * 1024) throw new Error('Release-Manifest ist unerwartet gross');
  return text;
}

// Signiertes Manifest laden, Signatur prüfen und den erwarteten Hash liefern.
// Ohne gültige Signatur gibt es kein Update — auch kein «ungeprüft akzeptiert».
async function fetchSignedAssetHash(info, signal) {
  if (!info.sumsUrl || !info.sigUrl) {
    throw new Error('Dieses Release ist nicht signiert — bitte manuell von GitHub herunterladen.');
  }
  const [sumsText, signature] = await Promise.all([
    fetchReleaseText(info.sumsUrl, info.version, signal),
    fetchReleaseText(info.sigUrl, info.version, signal)
  ]);
  if (!updateVerify.verifyManifestSignature(info.version, sumsText, signature)) {
    throw new Error('Sicherheitsprüfung fehlgeschlagen — die Signatur des Release-Manifests ist ungültig.');
  }
  const expected = updateVerify.findManifestHash(sumsText, info.assetName);
  if (!expected) {
    throw new Error('Sicherheitsprüfung fehlgeschlagen — die Update-Datei fehlt im signierten Manifest.');
  }
  return expected;
}

async function downloadUpdate() {
  const info = pendingUpdate;
  if (!info) {
    return { success: false, error: 'Kein Update verfügbar — bitte zuerst nach Updates suchen' };
  }
  downloadedUpdate = null;
  const downloadDir = app.getPath('downloads');
  // assetName ist gegen ^CoreMail[-.]Desktop-<version>-<arch>.(AppImage|dmg|exe)$ geprüft
  const filePath = path.join(downloadDir, info.assetName);
  const partPath = `${filePath}.part`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10 * 60 * 1000);

  try {
    // Signatur zuerst — erst danach wird die grosse Datei überhaupt geladen
    const expected = await fetchSignedAssetHash(info, controller.signal);
    const resp = await fetchReleaseAsset(info.downloadUrl, info.version, controller.signal);

    const totalSize = parseInt(resp.headers.get('content-length') || '0', 10);
    const hasValidSize = totalSize > 0;
    let downloadedSize = 0;
    const hash = crypto.createHash('sha256');

    try { fs.unlinkSync(partPath); } catch (_) {}
    await streamPipeline(
      Readable.fromWeb(resp.body),
      async function* (source) {
        for await (const chunk of source) {
          downloadedSize += chunk.length;
          hash.update(chunk);
          const progress = hasValidSize
            ? Math.round((downloadedSize / totalSize) * 100)
            : Math.min(99, Math.round(downloadedSize / (1024 * 1024)));
          if (getMainWindow() && !getMainWindow().isDestroyed()) {
            getMainWindow().webContents.send('update:progress', {
              progress, downloaded: downloadedSize,
              total: hasValidSize ? totalSize : downloadedSize, hasValidSize
            });
          }
          yield chunk;
        }
      },
      fs.createWriteStream(partPath, { flags: 'wx', mode: 0o600 })
    );
    clearTimeout(timer);

    if (downloadedSize < 1024 * 1024) {
      throw new Error('Download unvollständig — Datei zu klein');
    }
    const actual = hash.digest('hex');
    if (actual !== expected) {
      console.error('[Update] SHA-256-Mismatch! erwartet:', expected, 'gemessen:', actual);
      throw new Error('Sicherheitsprüfung fehlgeschlagen — Hash der heruntergeladenen Datei stimmt nicht mit dem signierten Release-Manifest überein.');
    }

    fs.renameSync(partPath, filePath);
    fs.chmodSync(filePath, process.platform === 'linux' ? 0o755 : 0o644);
    downloadedUpdate = { version: info.version, filePath, sha256: actual, size: downloadedSize };
    console.log('[Update] Download signiert und verifiziert:', filePath, 'SHA-256:', actual);
    return { success: true, filePath, size: downloadedSize, verified: { sha256: actual, signed: true } };
  } catch (e) {
    clearTimeout(timer);
    try { fs.unlinkSync(partPath); } catch (_) {}
    const msg = e.name === 'AbortError' ? 'Download-Timeout (10 Minuten überschritten)' : e.message;
    console.error('[Update] Download-Fehler:', msg);
    return { success: false, error: msg };
  }
}

// === UPDATE ===
ipcMain.handle('update:check', async () => {
  return await checkForUpdates(false);
});

// v9.0: Argumente des Renderers werden ignoriert — es wird genau das Update
// geladen, das checkForUpdates() selbst bei GitHub gefunden hat.
ipcMain.handle('update:download', async () => {
  try {
    if (!pendingUpdate) await checkForUpdates(true);
    return await downloadUpdate();
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle('update:install', async () => {
  try {
    // v9.0: Installiert wird nur die Datei, die downloadUpdate() signiert und
    // verifiziert abgelegt hat — und nur, wenn sie seither unverändert ist.
    // Vorher konnte der Renderer jede Datei im Download-Ordner als «Update»
    // starten lassen.
    const update = downloadedUpdate;
    if (!update) {
      return { success: false, error: 'Kein geprüftes Update vorhanden — bitte erneut herunterladen' };
    }
    const filePath = update.filePath;
    if (!fs.existsSync(filePath)) {
      downloadedUpdate = null;
      return { success: false, error: 'Update-Datei nicht gefunden' };
    }
    if ((await computeFileSha256(filePath)) !== update.sha256) {
      downloadedUpdate = null;
      try { fs.unlinkSync(filePath); } catch (_) {}
      return { success: false, error: 'Update-Datei wurde nach dem Download verändert — bitte erneut herunterladen' };
    }

    // v6.5.0: Mac/Windows übergeben die Installation an das OS — Replace eines
    // laufenden .app/.exe ist riskant, der Installer/Finder macht's sauber.
    if (process.platform === 'darwin' || process.platform === 'win32') {
      try {
        // Auf macOS öffnet das die .dmg im Finder (mountet das Volume) — User zieht
        // die neue .app ins Applications-Verzeichnis. Auf Windows startet das den
        // NSIS-Installer.
        const openErr = await shell.openPath(filePath);
        if (openErr) {
          return { success: false, error: `OS-Installer konnte nicht gestartet werden: ${openErr}` };
        }
      } catch (openExc) {
        return { success: false, error: 'Konnte Installer nicht öffnen: ' + openExc.message };
      }

      if (getMainWindow() && !getMainWindow().isDestroyed()) {
        getMainWindow().webContents.send('update:restart-required');
      }
      // Auf Mac: User muss die neue .app rüberziehen und CoreMail manuell beenden,
      // damit /Applications/CoreMail Desktop.app ersetzt werden kann.
      // Auf Windows: NSIS verlangt, dass die laufende Instanz beendet ist.
      // Beide → wir geben dem User 5s und beenden dann sauber.
      setTimeout(() => app.quit(), 5000);
      return { success: true, restartRequired: true, handedOffToOS: true };
    }

    // ── Linux: AppImage in-place ersetzen ─────────────────────────────────────
    // Validate ELF magic bytes: AppImage starts with 0x7f 'E' 'L' 'F'
    const fd = fs.openSync(filePath, 'r');
    const magic = Buffer.alloc(4);
    fs.readSync(fd, magic, 0, 4, 0);
    fs.closeSync(fd);
    if (magic[0] !== 0x7f || magic[1] !== 0x45 || magic[2] !== 0x4c || magic[3] !== 0x46) {
      return { success: false, error: 'Heruntergeladene Datei ist kein gültiges AppImage (falsche Magic Bytes) – bitte manuell von GitHub herunterladen' };
    }

    // Determine install target: prefer APPIMAGE env var, fall back to install.sh location
    const installTarget = process.env.APPIMAGE || path.join(process.env.HOME, '.local', 'bin', 'coremail-desktop');

    // Backup current AppImage before replacing
    if (fs.existsSync(installTarget)) {
      try {
        const backupDir = path.join(app.getPath('userData'), 'backups');
        if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
        const backupPath = path.join(backupDir, `CoreMail-Desktop-backup-${APP_VERSION}.AppImage`);
        fs.copyFileSync(installTarget, backupPath);
        console.log('Backup created:', backupPath);
        // Keep only last 3 backups
        const backups = fs.readdirSync(backupDir)
          .filter(f => f.startsWith('CoreMail-Desktop-backup-'))
          .map(f => ({ name: f, time: fs.statSync(path.join(backupDir, f)).mtime.getTime() }))
          .sort((a, b) => b.time - a.time);
        if (backups.length > 3) {
          backups.slice(3).forEach(b => { try { fs.unlinkSync(path.join(backupDir, b.name)); } catch(e) {} });
        }
      } catch (backupError) {
        console.error('Backup error (non-fatal):', backupError.message);
      }
    }

    // Replace via temp file + rename to avoid ETXTBSY (cannot overwrite running executable on Linux)
    const tmpTarget = installTarget + '.new';
    try {
      fs.copyFileSync(filePath, tmpTarget);
      if ((await computeFileSha256(tmpTarget)) !== update.sha256) {
        throw new Error('Kopie stimmt nicht mit dem geprüften Update überein');
      }
      fs.chmodSync(tmpTarget, 0o755);
      if (fs.existsSync(installTarget)) fs.unlinkSync(installTarget); // unlink frees the inode; running process keeps its fd
      fs.renameSync(tmpTarget, installTarget);
      console.log('AppImage successfully replaced at:', installTarget);
    } catch (replaceError) {
      // Clean up temp file if something went wrong
      try { fs.unlinkSync(tmpTarget); } catch(e) {}
      return { success: false, error: 'Konnte AppImage nicht ersetzen: ' + replaceError.message };
    }

    // Immediately refresh .desktop file + icon caches so the launcher icon
    // works right after the update without needing a reinstall.
    try {
      const { execFile } = require('child_process');
      const home = os.homedir();
      const pixIconPath = path.join(home, '.local/share/pixmaps/coremail.png');
      const desktopDir  = path.join(home, '.local/share/applications');
      const desktopFile = path.join(desktopDir, 'coremail.desktop');
      if (!fs.existsSync(desktopDir)) fs.mkdirSync(desktopDir, { recursive: true });
      const desktopContent = [
        '[Desktop Entry]',
        'Version=1.0',
        'Type=Application',
        'Name=CoreMail Desktop',
        'Comment=E-Mail Client für Linux',
        `Exec=env APPIMAGE_EXTRACT_AND_RUN=1 ${installTarget}`,
        `Icon=${pixIconPath}`,
        'Terminal=false',
        'Categories=Network;Email;Office;',
        'StartupNotify=true',
        'StartupWMClass=coremail-desktop',
        'Keywords=email;mail;imap;smtp;',
        ''
      ].join('\n');
      fs.writeFileSync(desktopFile, desktopContent);
      try { fs.chmodSync(desktopFile, 0o755); } catch (_) {}
      execFile('gtk-update-icon-cache', ['-f', path.join(home, '.local/share/icons/hicolor')], () => {});
      execFile('update-desktop-database', [desktopDir], () => {});
      // Force syncSystemIcons to re-run on next start (reset stored version)
      store.delete('iconsVersion');
      console.log('[Update] .desktop file refreshed → launcher icon will work after restart');
    } catch (desktopErr) {
      console.warn('[Update] Could not refresh .desktop file:', desktopErr.message);
    }

    // AppImage replaced — quit app cleanly so user can restart the new version
    if (getMainWindow() && !getMainWindow().isDestroyed()) {
      getMainWindow().webContents.send('update:restart-required');
    }
    setTimeout(() => {
      app.quit();
    }, 3000);

    return { success: true, restartRequired: true };
  } catch (error) {
    console.error('Update install error:', error);
    return { success: false, error: error.message };
  }
});

// v1.16.0: Get list of backups
ipcMain.handle('update:getBackups', async () => {
  try {
    const backupDir = path.join(app.getPath('userData'), 'backups');
    if (!fs.existsSync(backupDir)) {
      return { success: true, backups: [] };
    }
    
    const backups = fs.readdirSync(backupDir)
      .filter(f => f.startsWith('CoreMail-Desktop-backup-'))
      .map(f => {
        const filePath = path.join(backupDir, f);
        const stats = fs.statSync(filePath);
        const version = f.match(/backup-(.+)\.AppImage/)?.[1] || 'unknown';
        return {
          name: f,
          path: filePath,
          version,
          size: stats.size,
          date: stats.mtime.toISOString()
        };
      })
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    
    return { success: true, backups };
  } catch (error) {
    return { success: false, error: error.message, backups: [] };
  }
});

// Prüft, dass ein Pfad innerhalb eines erlaubten Verzeichnisses liegt
// (kein Ausbruch via ../ oder Symlink-Trick).
function isPathInside(target, dir) {
  const rel = path.relative(path.resolve(dir), path.resolve(target));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// v1.16.0: Restore from backup
ipcMain.handle('update:restoreBackup', async (event, backupPath) => {
  try {
    // Security: nur Backups aus dem app-eigenen backups-Verzeichnis dürfen
    // gestartet werden — sonst könnte der Renderer einen beliebigen Pfad
    // ausführbar machen und als Prozess spawnen (RCE-Primitive).
    const backupDir = path.join(app.getPath('userData'), 'backups');
    if (!isPathInside(backupPath, backupDir)) {
      return { success: false, error: 'Ungültiger Backup-Pfad' };
    }
    if (!fs.existsSync(backupPath)) {
      return { success: false, error: 'Backup nicht gefunden' };
    }

    fs.chmodSync(backupPath, 0o755);

    const child = spawn(backupPath, [], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, APPIMAGE_EXTRACT_AND_RUN: '0' }
    });
    
    child.unref();

    if (getMainWindow() && !getMainWindow().isDestroyed()) {
      getMainWindow().webContents.send('update:restart-required');
    }
    setTimeout(() => {
      app.quit();
    }, 3000);

    return { success: true, restartRequired: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle('update:openDownloads', () => {
  shell.openPath(app.getPath('downloads'));
});

module.exports = { init, checkForUpdates };
