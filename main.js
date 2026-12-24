const { app, BrowserWindow, ipcMain, shell, dialog, session, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const Store = require('electron-store');

// ============ EIO FIX (v5.0.6) ============
// When launched without a terminal (desktop icon, autostart), stdout/stderr are
// closed. Any console.log() call then throws "Error: write EIO" which Electron
// catches as an uncaught exception and shows a native error dialog.
// Fix: wrap all console methods to silently swallow EIO write errors.
['log', 'warn', 'error', 'info', 'debug'].forEach((method) => {
  const original = console[method].bind(console);
  console[method] = (...args) => {
    try {
      original(...args);
    } catch (e) {
      if (e.code !== 'EIO') throw e;
      // EIO = broken pipe / no terminal — silently ignore
    }
  };
});

// ============ SOCKET / IMAP ERROR HANDLER ============
// Catches uncaught exceptions from IMAP socket errors (writeAfterFIN, ECONNRESET,
// EPIPE) that bubble up from the connection pool when the server closes a kept-alive
// connection. These are transient network events — log them, don't crash.
const SILENT_ERRORS = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNREFUSED']);
process.on('uncaughtException', (/** @type {NodeJS.ErrnoException} */ err) => {
  const msg = err?.message || '';
  if (
    SILENT_ERRORS.has(err?.code) ||
    msg.includes('socket has been ended') ||
    msg.includes('write after end') ||
    msg.includes('writeAfterFIN') ||
    msg.includes('This socket is closed') ||
    msg.includes('read ECONNRESET')
  ) {
    console.warn('[uncaughtException] IMAP/socket error (non-fatal):', msg);
    return; // suppress — the pool will reconnect on next request
  }
  // Re-throw anything else so real bugs still surface
  console.error('[uncaughtException] Fatal:', err);
  throw err;
});

process.on('unhandledRejection', (/** @type {any} */ reason) => {
  const msg = reason?.message || String(reason);
  if (
    SILENT_ERRORS.has(reason?.code) ||
    msg.includes('socket has been ended') ||
    msg.includes('write after end') ||
    msg.includes('writeAfterFIN') ||
    msg.includes('This socket is closed')
  ) {
    console.warn('[unhandledRejection] IMAP/socket error (non-fatal):', msg);
    return;
  }
  console.error('[unhandledRejection]:', reason);
});

// ============ SANDBOX FIX (v3.0.9, verengt v6.10.0) ============
// v6.10.0: Sandbox nur noch für AppImage-Läufe deaktivieren — dort fehlt der
// SUID-Helper und Ubuntu 24.04+ blockiert unprivilegierte User-Namespaces
// (App startet sonst gar nicht). deb/rpm-Installationen bringen den
// chrome-sandbox-Helper mit korrekten Rechten mit und laufen jetzt wieder
// MIT Chromium-Sandbox — ein Renderer-Kompromiss (Mail-HTML) hat es damit
// deutlich schwerer. Muss vor app.whenReady() passieren.
// Auch im Dev-Modus (npm start/dev) deaktivieren: das electron-Binary in
// node_modules hat keinen SUID-Helper — auf Ubuntu 23.10+ (User-Namespace-
// Restriktionen) würde der Start sonst crashen.
if (process.platform === 'linux' && (process.env.APPIMAGE || process.env.APPDIR || !app.isPackaged)) {
  app.commandLine.appendSwitch('no-sandbox');
  app.commandLine.appendSwitch('disable-setuid-sandbox');
}


// App Version - read from package.json
const APP_VERSION = require('./package.json').version;
const GITHUB_REPO = 'Zenovs/coremail';

// Geprüfte Bausteine ohne Electron-Abhängigkeit liegen in lib/ (Tests in tests/).
// v9.0: Prüfungen an der IPC-Grenze (tests/security.test.js)
const security = require('./lib/security');
// v9.0: CSP der Oberfläche (lib/csp.js)
const { contentSecurityPolicy } = require('./lib/csp');
// v9.0: Geheimnisse unter Linux einzeln mit dem Schlüsselbund versiegeln (tests/secretBox.test.js)
const { createSecretBox } = require('./lib/secretBox');
const secretBox = createSecretBox({ safeStorage });

// ── Main-Prozess-Module (v9.0) ──────────────────────────────────────────────
// Jedes Modul unter main/ registriert seine IPC-Kanäle selbst. Was es aus
// main.js braucht (Store, Fenster, Konten, …), bekommt es über init() — siehe
// «Module verdrahten» am Ende dieser Datei.
const aiModule = require('./main/ai');
const { AI_SETTINGS_KEY } = aiModule;
const calendarModule = require('./main/calendar');
const { withOwnInvitationReply } = calendarModule;
const rulesModule = require('./main/rules');
const { runRulesOnFetchedEmails } = rulesModule;
const schedulerModule = require('./main/scheduler');
const { processScheduledEmails, SNOOZE_KEY, processSnoozes } = schedulerModule;
const translationModule = require('./main/translation');
const { TRANSLATION_KEY } = translationModule;
const logbookModule = require('./main/logbook');
const { addLogEntry } = logbookModule;
const contactsModule = require('./main/contacts');
const { learnContactsFromEmails, learnContactsFromSend } = contactsModule;
const graphModule = require('./main/graph');
const { invalidateGraphTokenCache, gid, graphRequest, sendGraphMail } = graphModule;
const smtpModule = require('./main/smtp');
const { getSmtpTransporterForAccount, sendSmtpMail } = smtpModule;
const imapModule = require('./main/imap');
const { imapPool, withImapAccount, saveToSentFolder, storedAccountPart } = imapModule;
const searchModule = require('./main/search');
const { initSearchIndex } = searchModule;
const updaterModule = require('./main/updater');
const { checkForUpdates } = updaterModule;
const profileModule = require('./main/profile');
const attachmentsModule = require('./main/attachments');
const unsubscribeModule = require('./main/unsubscribe');
const mailtoModule = require('./main/mailto');
const { findMailto, deliverMailto } = mailtoModule;
const iconsModule = require('./main/icons');
const { getIconPath, getNotificationIconPath, syncSystemIcons } = iconsModule;
const notificationsModule = require('./main/notifications');
const { showNotification } = notificationsModule;

const AI_SECRET_KEYS = ['anthropicApiKey'];
const TRANSLATION_SECRET_KEYS = ['apiKey'];
const SECRETS_LOCKED_MESSAGE = 'Das Passwort kann gerade nicht aus dem Schlüsselbund gelesen werden. Schlüsselbund entsperren und CoreMail neu starten — oder das Passwort im Konto neu eingeben.';

// Eingebautes fetch meldet Netzwerkfehler nur als «fetch failed»; der
// eigentliche Grund (ECONNREFUSED, ENOTFOUND, …) steckt in e.cause.
function networkErrorMessage(e) {
  const cause = e && e.cause;
  if (cause && (cause.code || cause.message)) return `${e.message} (${cause.code || cause.message})`;
  return (e && e.message) || String(e);
}

// Verschlüsselte Speicherung
// v4.5.6: Benutzerspezifischer Key statt hardcodiertem String.
// Der Key wird aus dem Home-Verzeichnis des Users abgeleitet — damit ist er
// pro Benutzer und Maschine einzigartig und steht nicht im Quellcode.
// Migrations-Logik: Falls die Config noch mit dem alten Key verschlüsselt ist,
// wird sie automatisch auf den neuen Key migriert.
const os = require('os');
const LEGACY_ENCRYPTION_KEY = 'coremail-secure-key-v1';
const deriveEncryptionKey = () =>
  crypto.createHash('sha256')
    .update(os.homedir() + '-coremail-v2')
    .digest('hex');

let store;
try {
  store = new Store({ encryptionKey: deriveEncryptionKey(), name: 'coremail-config' });
  // Lese-Test: prüft ob der Key korrekt ist
  store.get('accounts', []);
} catch (_) {
  // Initiale Entschlüsselung gescheitert. Mögliche Ursachen:
  //   1) Legacy-Key (alt < v4.5.6) → unten migrieren
  //   2) safeStorage-Random-Key (v6.2.0–v6.3.0) → Recovery in app.whenReady() (recoverFromSafeStorageStore)
  // Wir LÖSCHEN die Config-Datei NIE. Lieber leerer Fallback-Store als Datenverlust.
  try {
    const legacyStore = new Store({ encryptionKey: LEGACY_ENCRYPTION_KEY, name: 'coremail-config' });
    const legacyData = legacyStore.store; // Gesamten Inhalt lesen
    // Nur migrieren wenn wirklich Daten vorhanden — sonst würden wir die Config
    // mit leerem Inhalt überschreiben wenn der Legacy-Key zufällig keinen Fehler wirft
    if (!legacyData || Object.keys(legacyData).length === 0) {
      throw new Error('Legacy store leer — keine Migration');
    }
    // Neu verschlüsseln mit dem benutzerspezifischen Key
    store = new Store({ encryptionKey: deriveEncryptionKey(), name: 'coremail-config' });
    store.store = legacyData;
    console.log('[Store] Migration von Legacy-Key auf benutzerspezifischen Key erfolgreich.');
  } catch (_) {
    // Weder derived noch legacy → wahrscheinlich safeStorage-verschlüsselt
    // Recovery erfolgt in app.whenReady(). Hier nur ein Fallback-Store mit anderem Namen,
    // damit der globale `store` zumindest valide Methoden hat (set/get) und nichts überschreibt.
    console.warn('[Store] Initial-Open fehlgeschlagen — Recovery wird in app.whenReady() versucht. Config wird NICHT gelöscht.');
    store = new Store({ encryptionKey: deriveEncryptionKey(), name: 'coremail-config-pending' });
  }
}

// v9.0: Die Module unter main/ bekommen diesen festen Verweis. main.js tauscht
// `store` bei der Wiederherstellung und der Schlüsselbund-Migration aus
// (recoverFromSafeStorageStore, migrateToSafeStorageV2) — die Fassade reicht
// immer an den aktuellen Store weiter, statt den alten festzuhalten.
const sharedStore = Object.freeze({
  get: (...args) => store.get(...args),
  set: (...args) => store.set(...args),
  delete: (...args) => store.delete(...args),
  has: (...args) => store.has(...args)
});

let mainWindow;

// Security: Strict Content-Security-Policy for renderer (defense-in-depth).
// Allowed: self for scripts/styles/images/fonts, data: for inline images, https: for tracker-image opt-in.
// External fetches (Microsoft Graph, GitHub API, Google Fonts) are explicitly listed.
// v9.0: CSP aus lib/csp.js (gleiche Quelle wie das <meta> im Vite-Build).
// Produktion ohne 'unsafe-inline'/'unsafe-eval' bei Skripten.
function setupCSP() {
  const policy = contentSecurityPolicy({ dev: process.env.NODE_ENV === 'development' });
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [policy]
      }
    });
  });
}

function createWindow() {
  setupCSP();
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1000,
    minHeight: 700,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
      // Mail-Client muss auch im Tray/minimiert weitersynchronisieren.
      // Ohne dies drosselt/friert Chromium die setInterval-Timer des
      // Renderers ein, sobald das Fenster verdeckt ist → Background-Sync
      // stoppt (App.js:syncAllAccounts läuft dann faktisch nie).
      backgroundThrottling: false
    },
    backgroundColor: '#0a0a0a',
    icon: getIconPath(),
    title: 'CoreMail Desktop'
  });

  const isDev = process.env.NODE_ENV === 'development';

  // v9.0: Browser-Rechte (Kamera, Mikrofon, Standort, HID/USB …) ablehnen —
  // die App braucht nur «in die Zwischenablage schreiben». Ohne Handler gab
  // Electron Mikrofon/Kamera unter Linux/Windows ohne Nachfrage frei.
  const ALLOWED_PERMISSIONS = new Set(['clipboard-sanitized-write']);
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback) => callback(ALLOWED_PERMISSIONS.has(permission)));
  session.defaultSession.setPermissionCheckHandler((wc, permission) => ALLOWED_PERMISSIONS.has(permission));
  session.defaultSession.setDevicePermissionHandler(() => false);

  // Security: Fenster-Öffnen und Navigation absichern (defense-in-depth).
  // Ein window.open / target=_blank aus einer (bösartigen) Mail darf kein
  // Electron-Fenster mit Node-Kontext öffnen; externe Links gehen in den
  // System-Browser, In-App-Navigation bleibt auf die App beschränkt.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) || url.startsWith('mailto:')) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });
  // v9.0: nur die eigene index.html — vorher war jede file://-URL erlaubt,
  // eine ins Fenster gezogene HTML-Datei lief dann mit Preload/electronAPI.
  const appIndexUrl = require('url').pathToFileURL(path.join(__dirname, 'build', 'index.html')).href;
  const allowNavigation = (event, url) => {
    const ok = isDev
      ? url.startsWith('http://localhost:3000')
      : url.split('#')[0] === appIndexUrl;
    if (!ok) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url) || url.startsWith('mailto:')) shell.openExternal(url);
    }
  };
  mainWindow.webContents.on('will-navigate', allowNavigation);
  mainWindow.webContents.on('will-redirect', allowNavigation);
  // Kein Attach von untrusted WebContents (z.B. eingebettete Frames) mit Node
  mainWindow.webContents.on('will-attach-webview', (event, webPreferences) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
  });

  // Debug logging for loading issues (v2.4.1)
  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL) => {
    console.error(`[CoreMail] Failed to load: ${errorCode} - ${errorDescription}`);
    console.error(`[CoreMail] URL: ${validatedURL}`);
  });
  
  mainWindow.webContents.on('did-finish-load', () => {
    console.log('[CoreMail] Page loaded successfully');
  });
  
  // Handle render process crashes
  let crashCount = 0;
  mainWindow.webContents.on('render-process-gone', (event, details) => {
    console.error('[CoreMail] Render process gone:', details.reason);
    crashCount++;
    // Max 3 Neustarts, danach aufgeben (verhindert Endlosschleife bei TMPDIR-Fehler)
    if (details.reason !== 'killed' && crashCount <= 3) {
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.reload();
        }
      }, 1000);
    } else if (crashCount > 3) {
      console.error('[CoreMail] Renderer crasht wiederholt — kein weiterer Neustart.');
    }
  });
  
  mainWindow.webContents.on('unresponsive', () => {
    console.error('[CoreMail] Window became unresponsive');
  });
  
  mainWindow.webContents.on('responsive', () => {
    console.log('[CoreMail] Window is responsive again');
  });
  
  if (isDev) {
    mainWindow.loadURL('http://localhost:3000');
    mainWindow.webContents.openDevTools();
  } else {
    // Production: Load from build directory (v2.4.1 - improved path handling)
    const indexPath = path.join(__dirname, 'build', 'index.html');
    console.log('[CoreMail] Loading production build from:', indexPath);

    // Check if file exists
    if (fs.existsSync(indexPath)) {
      mainWindow.loadFile(indexPath).catch(err => {
        console.error('[CoreMail] Error loading index.html:', err);
      });
    } else {
      console.error('[CoreMail] index.html not found at:', indexPath);
      // Show error in window
      mainWindow.loadURL(`data:text/html,<h1>Error: Build not found</h1><p>Expected: ${indexPath}</p>`);
    }
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // Context menu für Kopieren/Einfügen in der gesamten App
  mainWindow.webContents.on('context-menu', (e, params) => {
    const { Menu, MenuItem } = require('electron');
    const menu = new Menu();
    if (params.selectionText) {
      menu.append(new MenuItem({ label: 'Kopieren', role: 'copy' }));
    }
    if (params.isEditable) {
      menu.append(new MenuItem({ label: 'Ausschneiden', role: 'cut' }));
      menu.append(new MenuItem({ label: 'Einfügen', role: 'paste' }));
      menu.append(new MenuItem({ label: 'Alles auswählen', role: 'selectAll' }));
    }
    if (params.linkURL) {
      const safeUrl = params.linkURL;
      const isSafeUrl = safeUrl.startsWith('https://') || safeUrl.startsWith('http://') || safeUrl.startsWith('mailto:');
      if (isSafeUrl) {
        menu.append(new MenuItem({ label: 'Link öffnen', click: () => shell.openExternal(safeUrl) }));
      }
      menu.append(new MenuItem({ label: 'Link kopieren', click: () => require('electron').clipboard.writeText(params.linkURL) }));
    }
    if (menu.items.length > 0) menu.popup();
  });

  // Auto-Update Check on startup if enabled
  const settings = store.get('appSettings', {});
  if (settings.autoCheckUpdates !== false) {
    setTimeout(() => {
      checkForUpdates(true); // Silent check
    }, 5000);
  }
}

// v5.0.8: Set app identity before window creation so Linux WM_CLASS matches
// the StartupWMClass in the .desktop file → taskbar shows the correct icon
app.setName('coremail-desktop');
app.setAppUserModelId('com.coremail.desktop');

// v6.3.1 — Rollback der safeStorage-Migration aus v6.2.0.
// Grund: wenn safeStorage später nicht mehr entschlüsseln kann (Keyring-Reset,
// neue Linux-Session, Wallet-Neuinstallation), war die Config nicht mehr lesbar
// und Konten gingen verloren.
//
// Diese Recovery-Funktion:
//   1) Falls coremail-keyring.enc existiert → safeStorage entschlüsseln, Daten lesen,
//      mit derived-key neu speichern, Keyring-Datei wegräumen.
//   2) Sollte safeStorage scheitern, aber die Config-Datei ist mit derived-key
//      lesbar (z.B. weil v6.2.0 nie wirklich migriert hat) → nichts tun.
//   3) Sind beide Pfade tot, lassen wir die Datei in Ruhe (kein destruktives Reset).
async function recoverFromSafeStorageStore() {
  const userDataPath = app.getPath('userData');
  const keyFilePath = path.join(userDataPath, 'coremail-keyring.enc');

  // Wenn keine Keyring-Datei vorhanden ist → nichts zu tun, derived-key passt
  if (!fs.existsSync(keyFilePath)) {
    return;
  }

  console.log('[Store-Recovery] Keyring-Datei gefunden — versuche Recovery der safeStorage-Daten…');

  let canUseSafeStorage = false;
  try { canUseSafeStorage = safeStorage.isEncryptionAvailable(); } catch (_) {}

  if (!canUseSafeStorage) {
    console.warn('[Store-Recovery] safeStorage nicht verfügbar — Keyring-Datei bleibt für späteren Recovery-Versuch.');
    return;
  }

  let recoveredData = null;
  try {
    const encryptedKey = fs.readFileSync(keyFilePath);
    const safeKey = safeStorage.decryptString(encryptedKey);
    const safeStore = new Store({ encryptionKey: safeKey, name: 'coremail-config' });
    recoveredData = safeStore.store;
    if (!recoveredData || (typeof recoveredData === 'object' && Object.keys(recoveredData).length === 0)) {
      throw new Error('Wiederhergestellte Daten sind leer');
    }
  } catch (e) {
    console.warn('[Store-Recovery] safeStorage-Entschlüsselung fehlgeschlagen:', e.message);
    return;
  }

  // Daten sind gerettet — jetzt mit derived-key neu speichern
  try {
    const configPath = path.join(userDataPath, 'coremail-config.json');
    const backupPath = configPath + '.safestorage-backup';

    if (fs.existsSync(configPath)) {
      fs.copyFileSync(configPath, backupPath);
    }

    try { fs.unlinkSync(configPath); } catch (_) {}

    const derivedStore = new Store({ encryptionKey: deriveEncryptionKey(), name: 'coremail-config' });
    derivedStore.store = recoveredData;

    const verifyAccounts = derivedStore.get('accounts', null);
    if (!Array.isArray(verifyAccounts)) {
      throw new Error(`Verifikation fehlgeschlagen — accounts ist kein Array`);
    }

    store = derivedStore;
    try { fs.unlinkSync(keyFilePath); } catch (_) {}
    console.log(`[Store-Recovery] ${verifyAccounts.length} Konten erfolgreich zum derived-key zurückmigriert.`);
  } catch (e) {
    console.error('[Store-Recovery] Rückmigration fehlgeschlagen:', e.message);
    const configPath = path.join(userDataPath, 'coremail-config.json');
    const backupPath = configPath + '.safestorage-backup';
    if (!fs.existsSync(configPath) && fs.existsSync(backupPath)) {
      try { fs.copyFileSync(backupPath, configPath); } catch (_) {}
    }
  }
}

// ── v6.13.0: Config-Verschlüsselung mit OS-Schlüsselbund (safeStorage v2) ────
// NUR auf macOS/Windows: Keychain bzw. DPAPI sind dort zuverlässig. Linux
// behält BEWUSST den derived-Key — die v6.2.0-Migration hat dort real Konten
// zerstört (libsecret/KWallet vergisst Sessions, siehe Postmortem v6.3.1).
// Prinzipien aus dem Postmortem:
//   - NIE destruktiv: Backup vor der Migration bleibt dauerhaft liegen,
//     neue Datei wird erst nach Read-Back-Verifikation atomar eingetauscht.
//   - Bei JEDEM Fehler: unverändert beim bisherigen Schema bleiben.
//   - Keyfile wird ZULETZT geschrieben — ein Crash mittendrin lässt die
//     alte Config unangetastet (Selbstheilung räumt Reste weg).
const SAFESTORAGE_V2_KEYFILE = 'coremail-keyring-v2.enc';

async function migrateToSafeStorageV2() {
  if (process.platform === 'linux') return;

  let available = false;
  try { available = safeStorage.isEncryptionAvailable(); } catch (_) {}
  if (!available) return;

  const userDataPath = app.getPath('userData');
  const keyFilePath = path.join(userDataPath, SAFESTORAGE_V2_KEYFILE);
  const configPath = path.join(userDataPath, 'coremail-config.json');
  const backupPath = configPath + '.pre-safestorage-v2';
  const tmpName = 'coremail-config-v2tmp';
  const tmpPath = path.join(userDataPath, tmpName + '.json');

  const derivedReadable = () => {
    try {
      const t = new Store({ encryptionKey: deriveEncryptionKey(), name: 'coremail-config' });
      return Object.keys(t.store).length > 0 ? t : null;
    } catch (_) { return null; }
  };

  // ── Fall 1: v2 bereits aktiv → Store mit Schlüsselbund-Key öffnen ──────────
  if (fs.existsSync(keyFilePath)) {
    try {
      const key = safeStorage.decryptString(fs.readFileSync(keyFilePath));
      const s = new Store({ encryptionKey: key, name: 'coremail-config' });
      s.get('accounts', []); // Lese-Test — wirft bei falschem Key
      store = s;
      invalidateAccountsCache();
      console.log('[Store] safeStorage-v2 aktiv (OS-Schlüsselbund).');
      // Das Migrations-Backup ist mit dem ableitbaren Alt-Key verschlüsselt —
      // dauerhaft neben der starken Config würde es deren Schutz aushebeln.
      // Nach 30 Tagen stabilen v2-Betriebs wird es darum entfernt.
      try {
        if (fs.existsSync(backupPath)) {
          const ageDays = (Date.now() - fs.statSync(backupPath).mtimeMs) / 86400000;
          if (ageDays > 30) {
            fs.unlinkSync(backupPath);
            console.log('[Store] Migrations-Backup nach 30 Tagen v2-Betrieb entfernt.');
          }
        }
      } catch (_) {}
      return;
    } catch (e) {
      console.error('[Store] v2-Keyfile vorhanden, aber Öffnen fehlgeschlagen:', e.message);
      // Selbstheilung: Wenn die Config in Wahrheit noch derived-lesbar ist
      // (z.B. Crash zwischen Migrationsschritten), Keyfile-Rest entfernen.
      const d = derivedReadable();
      if (d) {
        try { fs.unlinkSync(keyFilePath); } catch (_) {}
        store = d;
        invalidateAccountsCache();
        console.warn('[Store] Keyfile-Rest entfernt — derived-Store bleibt aktiv.');
        return;
      }
      // Config v2-verschlüsselt, aber Schlüsselbund gibt den Key nicht her
      // (anderes Login, Keychain-Reset): NIE Daten zerstören — die aktuelle
      // Config wird BEISEITEGELEGT (nicht überschrieben), erst dann das
      // Backup eingespielt. Der Nutzer wird sichtbar informiert, weil das
      // Backup vom Migrationstag stammen kann (Review-Befund v6.13.0).
      if (fs.existsSync(backupPath)) {
        try {
          const lockedPath = configPath + '.v2-locked-' + Date.now();
          if (fs.existsSync(configPath)) fs.renameSync(configPath, lockedPath);
          fs.copyFileSync(backupPath, configPath);
          const d2 = derivedReadable();
          if (d2) {
            try { fs.unlinkSync(keyFilePath); } catch (_) {}
            store = d2;
            invalidateAccountsCache();
            const backupDate = new Date(fs.statSync(backupPath).mtimeMs).toLocaleDateString('de-DE');
            console.warn('[Store] Aus pre-safestorage-v2-Backup wiederhergestellt (Stand: ' + backupDate + ').');
            addLogEntry('settings', 'Schlüsselbund-Zugriff fehlgeschlagen — Backup wiederhergestellt', `Stand: ${backupDate}; neuere Config gesichert als ${path.basename(lockedPath)}`);
            dialog.showMessageBox({
              type: 'warning',
              title: 'CoreMail — Konten wiederhergestellt',
              message: 'Der Zugriff auf den OS-Schlüsselbund ist fehlgeschlagen.',
              detail: `CoreMail hat deine Konten aus einem Backup vom ${backupDate} wiederhergestellt. Änderungen seit diesem Datum (neue Konten, Einstellungen) können fehlen.\n\nDie neuere, aktuell nicht lesbare Konfiguration wurde NICHT gelöscht, sondern gesichert als:\n${path.basename(lockedPath)}`,
              buttons: ['OK']
            }).catch(() => {});
            return;
          }
          // Backup selbst nicht lesbar → alles zurück wie es war
          try { fs.unlinkSync(configPath); } catch (_) {}
          if (fs.existsSync(lockedPath)) fs.renameSync(lockedPath, configPath);
        } catch (_) {}
      }
      store = new Store({ encryptionKey: deriveEncryptionKey(), name: 'coremail-config-pending' });
      console.error('[Store] v2-Recovery nicht möglich — Pending-Fallback, Config bleibt unangetastet.');
      dialog.showMessageBox({
        type: 'error',
        title: 'CoreMail — Zugangsdaten nicht verfügbar',
        message: 'Der Zugriff auf den OS-Schlüsselbund ist fehlgeschlagen.',
        detail: 'Deine verschlüsselte Konfiguration bleibt unverändert auf der Festplatte erhalten, kann aber ohne den Schlüssel nicht gelesen werden. Starte die App neu, nachdem der Schlüsselbund wieder verfügbar ist (z.B. nach erneutem Login).',
        buttons: ['OK']
      }).catch(() => {});
      return;
    }
  }

  // ── Fall 2: Migration derived → v2 ─────────────────────────────────────────
  try {
    // Nur migrieren, wenn der aktuelle Store der echte derived-Store mit
    // Daten ist (nicht der Pending-Fallback aus dem Modul-Load).
    if (!store || (store.path || '').includes('pending')) {
      // Gürtel+Hosenträger: Sollte die Config aus irgendeinem Grund
      // unlesbar sein, obwohl kein v2-Keyfile existiert, und ein Backup
      // liegt vor → Restore versuchen statt dauerhaft auf Pending zu hängen.
      if (store && (store.path || '').includes('pending') && fs.existsSync(backupPath) && !derivedReadable()) {
        try {
          fs.copyFileSync(backupPath, configPath);
          const d = derivedReadable();
          if (d) {
            store = d;
            invalidateAccountsCache();
            console.warn('[Store] Unlesbare Config aus pre-safestorage-v2-Backup wiederhergestellt.');
          }
        } catch (_) {}
      }
      return;
    }
    const currentData = store.store;
    if (!currentData || Object.keys(currentData).length === 0) return;

    // 1) Dauerhaftes Backup der bisherigen Config
    if (fs.existsSync(configPath)) fs.copyFileSync(configPath, backupPath);

    // 2) Zufalls-Key; neue Datei unter TEMPORÄREM Namen schreiben + verifizieren
    const newKey = crypto.randomBytes(32).toString('hex');
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    const tmp = new Store({ encryptionKey: newKey, name: tmpName });
    tmp.store = currentData;
    const check = new Store({ encryptionKey: newKey, name: tmpName });
    const wantAccounts = JSON.stringify(currentData.accounts ?? null);
    if (JSON.stringify(check.get('accounts', null)) !== wantAccounts) {
      throw new Error('Read-Back-Verifikation fehlgeschlagen');
    }

    // 3) Keyfile VOR dem Tausch schreiben (inkl. Roundtrip-Prüfung):
    //    Crash nach diesem Schritt, aber vor dem Rename → nächster Start
    //    landet in Fall 1, Decrypt klappt, Config ist noch derived-lesbar
    //    → Selbstheilung entfernt den Keyfile-Rest. Crash NACH dem Rename
    //    → Fall 1 öffnet normal. Kein Fenster mehr, in dem die Config
    //    v2-verschlüsselt, der Key aber verloren ist (Review-Befund v6.13.0).
    fs.writeFileSync(keyFilePath, safeStorage.encryptString(newKey));
    if (safeStorage.decryptString(fs.readFileSync(keyFilePath)) !== newKey) {
      throw new Error('Keyfile-Roundtrip fehlgeschlagen');
    }

    // 4) Atomarer Tausch
    fs.renameSync(tmpPath, configPath);

    store = new Store({ encryptionKey: newKey, name: 'coremail-config' });
    invalidateAccountsCache();
    console.log('[Store] Migration auf safeStorage-v2 erfolgreich (Backup: ' + backupPath + ').');
    addLogEntry('settings', 'Zugangsdaten-Verschlüsselung auf OS-Schlüsselbund umgestellt', 'Backup: coremail-config.json.pre-safestorage-v2');
  } catch (e) {
    console.error('[Store] safeStorage-v2-Migration fehlgeschlagen — bisheriges Schema bleibt aktiv:', e.message);
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    try { fs.unlinkSync(keyFilePath); } catch (_) {}
    // Sicherstellen, dass der derived-Store lesbar ist; sonst Backup zurück
    if (!derivedReadable() && fs.existsSync(backupPath)) {
      try { fs.copyFileSync(backupPath, configPath); } catch (_) {}
    }
    try {
      store = new Store({ encryptionKey: deriveEncryptionKey(), name: 'coremail-config' });
      invalidateAccountsCache();
    } catch (e2) {
      console.error('[Store] Fallback-Öffnen fehlgeschlagen:', e2.message);
    }
  }
}

// v6.13.0: Nur eine Instanz — zwei parallele Prozesse könnten sich die
// Store-Migration zerschiessen (Review-Befund), und ein Mail-Client braucht
// ohnehin nur ein Fenster. Zweitstart fokussiert die bestehende Instanz.
if (!app.requestSingleInstanceLock()) {
  app.quit();
}
app.on('second-instance', (event, argv) => {
  const mailto = findMailto(argv);
  if (mailto) deliverMailto(mailto);
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

// v9.0 (Linux): bestehende Klartext-Geheimnisse einmalig versiegeln — nur
// mit echtem Schlüsselbund und nur, was sich nachweislich wieder öffnen lässt
// (lib/secretBox.js). Danach prüfen, ob der Schlüsselbund gesperrt ist.
function sealStoredSecretsOnLinux() {
  if (process.platform !== 'linux' || (store.path || '').includes('pending')) return;
  try {
    if (secretBox.canSeal()) {
      let sealedCount = 0;
      const accounts = store.get('accounts', []);
      const sealedAccounts = accounts.map(secretBox.sealAccount);
      if (JSON.stringify(sealedAccounts) !== JSON.stringify(accounts)) {
        store.set('accounts', sealedAccounts);
        sealedCount++;
      }
      for (const key of Object.keys(store.store).filter(k => k.startsWith('msalCache_'))) {
        const value = store.get(key);
        const sealed = secretBox.seal(value);
        if (sealed !== value) { store.set(key, sealed); sealedCount++; }
      }
      for (const [storeKey, keys] of [[AI_SETTINGS_KEY, AI_SECRET_KEYS], [TRANSLATION_KEY, TRANSLATION_SECRET_KEYS]]) {
        const value = store.get(storeKey);
        if (!value || typeof value !== 'object') continue;
        const sealed = secretBox.sealFields(value, keys);
        if (JSON.stringify(sealed) !== JSON.stringify(value)) { store.set(storeKey, sealed); sealedCount++; }
      }
      if (sealedCount > 0) {
        invalidateAccountsCache();
        console.log('[Store] Zugangsdaten im Linux-Schlüsselbund versiegelt.');
        addLogEntry('settings', 'Zugangsdaten mit dem Schlüsselbund versiegelt', `Backend: ${safeStorage.getSelectedStorageBackend?.() || '?'}`);
      }
    }
  } catch (e) {
    console.error('[Store] Versiegeln der Zugangsdaten fehlgeschlagen — bisheriger Zustand bleibt:', e.message);
  }

  const locked = getCachedAccounts().filter(a => a && a._secretsLocked);
  if (locked.length > 0) {
    console.warn('[Store] Schlüsselbund gibt Passwörter nicht frei für:', locked.map(a => a.name || a.id).join(', '));
    addLogEntry('settings', 'Schlüsselbund gesperrt — Passwörter nicht lesbar', locked.map(a => a.name || a.id).join(', '));
    dialog.showMessageBox({
      type: 'warning',
      title: 'CoreMail — Schlüsselbund gesperrt',
      message: 'Gespeicherte Passwörter können gerade nicht gelesen werden.',
      detail: `Betroffen: ${locked.map(a => a.name || a.email || a.id).join(', ')}\n\nDie Passwörter sind weiterhin gespeichert, aber der Schlüsselbund (GNOME Keyring/KWallet) gibt sie nicht frei. Entsperre den Schlüsselbund und starte CoreMail neu — oder gib das Passwort in den Kontoeinstellungen neu ein. Konten und Einstellungen sind nicht betroffen.`,
      buttons: ['OK']
    }).catch(() => {});
  }
}

app.whenReady().then(async () => {
  await recoverFromSafeStorageStore();
  await migrateToSafeStorageV2();
  sealStoredSecretsOnLinux();
  // Aufräumen: leerer Fallback-Store aus Modul-Load (falls vorhanden)
  try {
    const pendingPath = path.join(app.getPath('userData'), 'coremail-config-pending.json');
    if (fs.existsSync(pendingPath)) fs.unlinkSync(pendingPath);
  } catch (_) {}
  initSearchIndex();
  createWindow();
  // Sync system launcher icons in background (non-blocking)
  setTimeout(() => syncSystemIcons(), 3000);
  // Logbuch: App-Start protokollieren
  addLogEntry('app_start', `CoreMail v${APP_VERSION} gestartet`, `Plattform: ${process.platform}`);
  // Zeitversetzt senden: alle 30s prüfen
  const scheduledEmailInterval = setInterval(() => processScheduledEmails(), 30000);
  // v6.6.0: Snooze-Erinnerungen — gleicher Tick wie scheduledEmails
  const snoozeInterval = setInterval(() => processSnoozes(), 30000);
  app.on('before-quit', () => {
    clearInterval(scheduledEmailInterval);
    clearInterval(snoozeInterval);
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

// ============ HELPER FUNCTIONS ============

// Accounts in-memory cachen — getAccountById läuft in praktisch jedem
// IPC-Handler und entschlüsselte sonst jedes Mal die komplette Config.
let accountsCache = null;
function invalidateAccountsCache() { accountsCache = null; }
function getCachedAccounts() {
  if (!accountsCache) accountsCache = store.get('accounts', []).map(secretBox.openAccount);
  return accountsCache;
}

function getAccountById(accountId) {
  return getCachedAccounts().find(acc => acc.id === accountId);
}

// List-Unsubscribe (RFC 2369 + RFC 8058) aus Mail-Headern extrahieren.
// Liefert { mailto, http, oneClick } — alles optional. oneClick=true bedeutet
// RFC 8058: ein POST genügt (kein Browser-Tab, keine Bestätigung), wenn der
// Server `List-Unsubscribe-Post: List-Unsubscribe=One-Click` mitsendet.
function extractListUnsubscribe(parsedMail) {
  if (!parsedMail) return null;
  let raw = null;
  try {
    if (parsedMail.headers && typeof parsedMail.headers.get === 'function') {
      raw = parsedMail.headers.get('list-unsubscribe');
    }
  } catch (_) {}
  if (!raw && parsedMail.headerLines) {
    const line = parsedMail.headerLines.find(h => h.key === 'list-unsubscribe');
    if (line) raw = line.line.replace(/^list-unsubscribe:\s*/i, '');
  }
  if (!raw || typeof raw !== 'string') return null;

  const items = raw.match(/<([^>]+)>/g) || [];
  let mailto = null, http = null;
  for (const item of items) {
    const v = item.slice(1, -1).trim();
    if (v.startsWith('mailto:')) mailto = mailto || v;
    else if (v.startsWith('http://') || v.startsWith('https://')) http = http || v;
  }
  if (!mailto && !http) return null;

  let oneClick = false;
  try {
    const post = parsedMail.headers?.get?.('list-unsubscribe-post');
    if (post && /one-click/i.test(String(post))) oneClick = true;
  } catch (_) {}

  return { mailto, http, oneClick };
}


// ============ IPC HANDLERS ============

// === APP INFO ===
ipcMain.handle('app:getVersion', () => APP_VERSION);

ipcMain.handle('app:openExternal', async (event, url) => {
  if (url && (url.startsWith('https://') || url.startsWith('http://') || url.startsWith('mailto:'))) {
    await shell.openExternal(url);
  }
});

ipcMain.handle('app:openDevTools', () => {
  if (mainWindow) mainWindow.webContents.openDevTools();
});

ipcMain.handle('app:getSettings', () => {
  return store.get('appSettings', {
    autoCheckUpdates: true,
    notificationsEnabled: true,
    notificationSound: true,
    downloadPath: app.getPath('downloads')
  });
});

ipcMain.handle('app:saveSettings', async (event, settings) => {
  // v9.0: nur einfache Werte; den Download-Ordner setzt ausschliesslich der
  // Ordner-Dialog (attachment:selectDownloadFolder). Vorher konnte der Renderer
  // ihn auf z.B. ~/.config/autostart setzen und dort Dateien ablegen/starten.
  const current = store.get('appSettings', {});
  const next = {};
  for (const [key, value] of Object.entries(settings && typeof settings === 'object' ? settings : {})) {
    if (key === 'downloadPath') continue;
    if (['string', 'number', 'boolean'].includes(typeof value)) next[key] = value;
  }
  if (current.downloadPath) next.downloadPath = current.downloadPath;
  store.set('appSettings', next);
  return { success: true };
});

// === SPAM FILTER (v1.14.0) ===
ipcMain.handle('spamfilter:saveSettings', async (event, settings) => {
  store.set('spamFilterSettings', settings);
  return { success: true };
});

ipcMain.handle('spamfilter:loadSettings', async () => {
  return {
    success: true,
    settings: store.get('spamFilterSettings', {
      enabled: true,
      sensitivity: 'medium',
      whitelist: [],
      blacklist: [],
      autoMoveToSpam: false,
      showTags: true
    })
  };
});

ipcMain.handle('spamfilter:saveAnalysis', async (event, accountId, analysisData) => {
  const key = `spamAnalysis:${accountId}`;
  store.set(key, analysisData);
  return { success: true };
});

ipcMain.handle('spamfilter:loadAnalysis', async (event, accountId) => {
  const key = `spamAnalysis:${accountId}`;
  return {
    success: true,
    analysis: store.get(key, {})
  };
});

// === SIGNATURES ===
ipcMain.handle('signatures:save', async (event, signatures) => {
  store.set('signatures', signatures);
  return { success: true };
});

ipcMain.handle('signatures:load', async () => {
  return {
    success: true,
    signatures: store.get('signatures', {})
  };
});

// === ACCOUNTS & CATEGORIES ===

ipcMain.handle('accounts:save', async (event, data) => {
  try {
    // v2.9.0: Migrate Microsoft token cache from tempId to real account id
    const prevAccounts = store.get('accounts', []);
    const prevIds = new Set(prevAccounts.map(a => a.id));

    for (const acc of (data.accounts || [])) {
      if (acc.type === 'microsoft' && acc.microsoft?.tempId && !prevIds.has(acc.id)) {
        // New Microsoft account – move token cache from tempId key to real account id key
        const tempKey = `msalCache_${acc.microsoft.tempId}`;
        const realKey = `msalCache_${acc.id}`;
        const cached = store.get(tempKey);
        if (cached) {
          store.set(realKey, cached);
          store.delete(tempKey);
        }
        // Remove tempId from stored account (no longer needed)
        delete acc.microsoft.tempId;
      }
    }

    // Pool-Verbindungen nicht weiterverwenden: Konten können entfernt oder
    // Server/Zugangsdaten geändert worden sein (sonst liefe der nächste Abruf
    // bis zu 5 Min. über die alte Sitzung)
    for (const id of imapPool.keys()) imapPool.drop(id);

    // v9.0: Der Renderer kennt keine Passwörter mehr (accounts:load liefert nur
    // passwordSet). Leere Passwortfelder behalten den gespeicherten Wert.
    const storedById = new Map(prevAccounts.map(a => [a.id, a]));
    const accountsToStore = (Array.isArray(data.accounts) ? data.accounts : [])
      .map(acc => secretBox.sealAccount(security.mergeAccountSecrets(acc, storedById.get(acc?.id))));

    store.set('accounts', accountsToStore);
    store.set('categories', data.categories);
    invalidateAccountsCache();
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle('accounts:load', async () => {
  try {
    let accounts = store.get('accounts', []);

    // Security v6.9.2: Neue/unmarkierte Konten bekommen den SICHEREN Default
    // (Cert-Validierung an). Früher wurden sie auf allowInsecureTLS=true gesetzt,
    // was eine MITM-Lücke offen liess. Falls ein Server ein selbstsigniertes
    // Zertifikat nutzt, kann der User es pro Konto in den Einstellungen erlauben.
    let migrated = false;
    accounts = accounts.map(acc => {
      if (acc && acc.allowInsecureTLS === undefined) {
        migrated = true;
        return { ...acc, allowInsecureTLS: false, _tlsSecurityMigrated: true };
      }
      return acc;
    });
    if (migrated) {
      store.set('accounts', accounts);
      invalidateAccountsCache();
      console.log('[Security] TLS-Migration: unmarkierte Konten auf sicheren Default (Cert-Validierung an) gesetzt.');
    }

    return {
      success: true,
      // v9.0: ohne Passwörter — der Renderer sieht nur passwordSet
      accounts: accounts.map(security.redactAccount),
      categories: store.get('categories', [
        { id: 'work', name: 'Arbeit', color: '#3b82f6' },
        { id: 'personal', name: 'Privat', color: '#22c55e' },
        { id: 'other', name: 'Sonstiges', color: '#8b5cf6' }
      ])
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// === LEGACY SETTINGS (for backward compatibility) ===

// v9.0: settings:save/settings:load entfernt — ungenutzt, und settings:load gab
// die Passwörter der Alt-Einstellungen unredigiert an den Renderer.

// ── Module verdrahten (v9.0) ────────────────────────────────────────────────
// Steht am Ende, damit alle Konstanten und Funktionen dieser Datei schon
// existieren. IPC-Aufrufe und app.whenReady() laufen erst danach.
aiModule.init({ AI_SECRET_KEYS, getMainWindow: () => mainWindow, networkErrorMessage, secretBox, store: sharedStore });
calendarModule.init({ addLogEntry, getAccountById, getSmtpTransporterForAccount, gid, graphRequest, saveToSentFolder, store: sharedStore });
rulesModule.init({ SNOOZE_KEY, addLogEntry, getAccountById, gid, graphRequest, store: sharedStore, withImapAccount });
schedulerModule.init({ addLogEntry, getAccountById, getMainWindow: () => mainWindow, sendGraphMail, sendSmtpMail, showNotification, store: sharedStore });
translationModule.init({ TRANSLATION_SECRET_KEYS, networkErrorMessage, secretBox, store: sharedStore });
logbookModule.init({ store: sharedStore });
contactsModule.init({ store: sharedStore });
graphModule.init({ addLogEntry, getAccountById, learnContactsFromEmails, learnContactsFromSend, runRulesOnFetchedEmails, secretBox, store: sharedStore });
smtpModule.init({ SECRETS_LOCKED_MESSAGE, getAccountById, learnContactsFromSend, saveToSentFolder, store: sharedStore, storedAccountPart });
imapModule.init({ SECRETS_LOCKED_MESSAGE, addLogEntry, extractListUnsubscribe, getAccountById, getCachedAccounts, getMainWindow: () => mainWindow, learnContactsFromEmails, runRulesOnFetchedEmails, showNotification, store: sharedStore, withOwnInvitationReply });
searchModule.init({ store: sharedStore });
updaterModule.init({ GITHUB_REPO, getMainWindow: () => mainWindow, store: sharedStore });
profileModule.init({ getMainWindow: () => mainWindow, imapPool, invalidateAccountsCache, invalidateGraphTokenCache, secretBox, store: sharedStore });
attachmentsModule.init({ getMainWindow: () => mainWindow, store: sharedStore });
unsubscribeModule.init({ getAccountById, getMainWindow: () => mainWindow, sendGraphMail, sendSmtpMail });
mailtoModule.init({ addLogEntry, getMainWindow: () => mainWindow });
iconsModule.init({ getMainWindow: () => mainWindow, store: sharedStore });
notificationsModule.init({ addLogEntry, getMainWindow: () => mainWindow, getNotificationIconPath, store: sharedStore });
