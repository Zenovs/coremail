'use strict';

// App- und Theme-Icons: Pfade im Paket, Fenster-Icon je Theme und der
// Abgleich der Starter-Icons unter Linux.

const { app, ipcMain, nativeImage } = require('electron');
const fs = require('fs');
const https = require('https');
const path = require('path');

// Projektwurzel (bzw. app.asar) — dieses Modul liegt eine Ebene tiefer in main/.
const APP_ROOT = path.join(__dirname, '..');

// Gemeinsame Abhängigkeiten aus main.js — gesetzt durch init()
let getMainWindow, store;

function init(ctx) {
  ({ getMainWindow, store } = ctx);
}

// v2.3.0: Improved icon path resolution
function getIconPath() {
  if (app.isPackaged) {
    // Try multiple locations for packaged app
    const locations = [
      path.join(process.resourcesPath, 'icon.png'),
      path.join(process.resourcesPath, 'app.asar', 'assets', 'icon.png'),
      path.join(APP_ROOT, 'assets', 'icon.png')
    ];
    for (const loc of locations) {
      if (fs.existsSync(loc)) {
        return loc;
      }
    }
  }
  return path.join(APP_ROOT, 'assets', 'icon.png');
}

// v2.3.0: Get notification icon (transparent background)
function getNotificationIconPath() {
  const iconName = 'notification.png';
  
  if (app.isPackaged) {
    const locations = [
      path.join(process.resourcesPath, iconName),
      path.join(process.resourcesPath, 'app.asar', 'assets', iconName),
      path.join(APP_ROOT, 'assets', iconName)
    ];
    for (const loc of locations) {
      if (fs.existsSync(loc)) {
        return loc;
      }
    }
  }
  
  const devPath = path.join(APP_ROOT, 'assets', iconName);
  if (fs.existsSync(devPath)) {
    return devPath;
  }
  
  // Fallback to regular icon if notification icon not found
  return getIconPath();
}

// v3.0.3: Refresh Linux system launcher icons from GitHub so the correct icon
// appears in the app drawer after an in-app update (no re-install needed).
function syncSystemIcons() {
  if (process.platform !== 'linux') return;
  try {
    const { execFile } = require('child_process');
    const os = require('os');
    const home = os.homedir();
    const ICON_BASE = 'https://raw.githubusercontent.com/Zenovs/coremail/initial-code/public/icons';
    const SIZES = [16, 32, 64, 128, 256, 512];
    const APP_VERSION = app.getVersion();
    const versionKey = `iconsVersion`;
    const storedVersion = store.get(versionKey, '0');

    // Only update if app version changed (avoids unnecessary network requests)
    if (storedVersion === APP_VERSION) return;

    const downloadFile = (url, dest) => new Promise(/** @param {(v?: unknown) => void} resolve */ (resolve) => {
      const file = fs.createWriteStream(dest);
      https.get(url, (res) => {
        res.pipe(file);
        file.on('finish', () => { file.close(); resolve(); });
      }).on('error', () => { file.close(); resolve(); });
    });

    (async () => {
      try {
        for (const sz of SIZES) {
          const dir = path.join(home, `.local/share/icons/hicolor/${sz}x${sz}/apps`);
          if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
          await downloadFile(`${ICON_BASE}/icon-${sz}.png`, path.join(dir, 'coremail.png'));
        }
        // pixmaps (used as absolute icon path in .desktop file)
        const pixDir = path.join(home, '.local/share/pixmaps');
        if (!fs.existsSync(pixDir)) fs.mkdirSync(pixDir, { recursive: true });
        const pixIconPath = path.join(pixDir, 'coremail.png');
        await downloadFile(`${ICON_BASE}/icon-256.png`, pixIconPath);

        // Rewrite .desktop file — always create/update after version change
        const desktopDir = path.join(home, '.local/share/applications');
        if (!fs.existsSync(desktopDir)) fs.mkdirSync(desktopDir, { recursive: true });
        const desktopFile = path.join(desktopDir, 'coremail.desktop');
        const appImagePath = path.join(home, '.local/bin/coremail-desktop');
        // v6.3.6: TMPDIR auf ~/.cache setzen damit AppImage-Extraktion nicht in /tmp landet.
        // t2linux/Ubuntu-Kernel blockiert ESRCH für Shared Memory aus /tmp-Prozessen.
        const extractTmpDir = path.join(home, '.cache', 'coremail-extract');
        try { fs.mkdirSync(extractTmpDir, { recursive: true }); } catch (_) {}
        const desktopContent = [
          '[Desktop Entry]',
          'Version=1.0',
          'Type=Application',
          'Name=CoreMail Desktop',
          'Comment=E-Mail Client für Linux',
          `Exec=env APPIMAGE_EXTRACT_AND_RUN=1 TMPDIR=${extractTmpDir} ${appImagePath} --no-sandbox`,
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

        // Refresh caches
        execFile('gtk-update-icon-cache', ['-f', path.join(home, '.local/share/icons/hicolor')], () => {});
        execFile('update-desktop-database', [path.join(home, '.local/share/applications')], () => {});

        store.set(versionKey, APP_VERSION);
        console.log('[Icons] System launcher icons updated to v' + APP_VERSION);
      } catch (e) {
        console.warn('[Icons] Could not update system icons:', e.message);
      }
    })();
  } catch (e) {
    console.warn('[Icons] syncSystemIcons error:', e.message);
  }
}

// === THEME ICON MANAGEMENT (v2.2.0) ===
const THEME_ICONS = {
  dark: 'dark.png',
  light: 'light.png',
  minimal: 'minimal.png',
  morphismus: 'morphismus.png',
  glas: 'glas.png',
  retro: 'retro.png',
  foundations: 'foundations.png',
  nerd: 'dark.png',
  colorful: 'dark.png',
  indie: 'dark.png'
};

// v2.3.0: Fixed icon path resolution for packaged apps
function getIconPathForTheme(themeName) {
  const iconFile = THEME_ICONS[themeName] || THEME_ICONS['dark'];
  
  if (app.isPackaged) {
    // In packaged app, icons are in resources/build/icons/themes/
    const resourcePath = path.join(process.resourcesPath, 'app.asar', 'build', 'icons', 'themes', iconFile);
    if (fs.existsSync(resourcePath)) {
      return resourcePath;
    }
    // Fallback: try without asar
    const fallbackPath = path.join(process.resourcesPath, 'build', 'icons', 'themes', iconFile);
    if (fs.existsSync(fallbackPath)) {
      return fallbackPath;
    }
    // Last fallback: unpacked app directory
    return path.join(APP_ROOT, 'build', 'icons', 'themes', iconFile);
  } else {
    // Development mode
    return path.join(APP_ROOT, 'public', 'icons', 'themes', iconFile);
  }
}

function updateWindowIcon(themeName) {
  if (!getMainWindow()) return false;

  const iconPath = getIconPathForTheme(themeName);

  try {
    // Use nativeImage.createFromPath to safely load icon (supports asar paths)
    const icon = nativeImage.createFromPath(iconPath);
    if (icon.isEmpty()) {
      console.warn(`[Theme] Icon is empty or not found: ${iconPath}`);
      return false;
    }
    getMainWindow().setIcon(icon);
    console.log(`[Theme] Icon updated to: ${themeName}`);
    return true;
  } catch (error) {
    console.error(`[Theme] Failed to set icon: ${error.message}`);
    return false;
  }
}

ipcMain.handle('theme:setIcon', async (event, themeName) => {
  try {
    const success = updateWindowIcon(themeName);
    return { success, theme: themeName };
  } catch (error) {
    console.error('[Theme] IPC handler error:', error.message);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('theme:getAvailableIcons', async () => {
  return Object.keys(THEME_ICONS);
});

module.exports = { init, getIconPath, getNotificationIconPath, syncSystemIcons };
