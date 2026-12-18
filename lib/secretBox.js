// ─── Geheimnisse einzeln versiegeln (Linux, v9.0) ────────────────────────────
//
// macOS/Windows verschlüsseln die ganze Config mit dem OS-Schlüsselbund
// (safeStorage v2, main.js). Unter Linux bleibt die Config beim ableitbaren
// Schlüssel, weil der Schlüsselbund dort unzuverlässig ist: die Umstellung der
// GANZEN Config (v6.2.0) hat Konten zerstört (Postmortem v6.3.1).
//
// Darum hier nur die Geheimnisse selbst — Passwörter, Microsoft-Token-Cache,
// API-Keys — einzeln mit safeStorage versiegelt, und nur bei einem echten
// Schlüsselbund (libsecret/KWallet, nicht «basic_text»). Gibt der
// Schlüsselbund den Schlüssel später nicht her, bleibt der versiegelte Wert
// unangetastet gespeichert; Konten, Einstellungen und Regeln bleiben intakt,
// schlimmstenfalls muss ein Passwort neu eingegeben werden.

const SEALED_PREFIX = 'cmss1:';
const STRONG_LINUX_BACKENDS = new Set(['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6']);
const ACCOUNT_SECRET_PARTS = ['imap', 'smtp'];

function isSealed(value) {
  return typeof value === 'string' && value.startsWith(SEALED_PREFIX);
}

function createSecretBox({ safeStorage, platform = process.platform }) {
  function canSeal() {
    if (platform !== 'linux' || !safeStorage) return false;
    try {
      if (!safeStorage.isEncryptionAvailable()) return false;
      const backend = typeof safeStorage.getSelectedStorageBackend === 'function'
        ? safeStorage.getSelectedStorageBackend()
        : 'unknown';
      return STRONG_LINUX_BACKENDS.has(backend);
    } catch (_) {
      return false;
    }
  }

  function decrypt(sealed) {
    return safeStorage.decryptString(Buffer.from(sealed.slice(SEALED_PREFIX.length), 'base64'));
  }

  // Versiegelt nur, was sich nachweislich wieder öffnen lässt; sonst bleibt
  // der Wert wie bisher (lieber schwächer geschützt als verloren).
  function seal(value) {
    if (typeof value !== 'string' || value === '' || isSealed(value) || !canSeal()) return value;
    try {
      const sealed = SEALED_PREFIX + safeStorage.encryptString(value).toString('base64');
      return decrypt(sealed) === value ? sealed : value;
    } catch (_) {
      return value;
    }
  }

  // { value, locked } — locked: versiegelt, aber gerade nicht zu öffnen.
  function open(value) {
    if (!isSealed(value)) return { value, locked: false };
    try {
      return { value: decrypt(value), locked: false };
    } catch (_) {
      return { value: '', locked: true };
    }
  }

  function sealFields(obj, keys) {
    if (!obj || typeof obj !== 'object') return obj;
    const copy = { ...obj };
    for (const key of keys) copy[key] = seal(copy[key]);
    return copy;
  }

  // Geöffnete Kopie; gesperrte Felder sind leer und als <key>Locked markiert.
  function openFields(obj, keys) {
    if (!obj || typeof obj !== 'object') return obj;
    const copy = { ...obj };
    for (const key of keys) {
      const { value, locked } = open(copy[key]);
      copy[key] = value;
      if (locked) copy[`${key}Locked`] = true;
    }
    return copy;
  }

  function sealAccount(account) {
    if (!account || typeof account !== 'object') return account;
    const copy = { ...account };
    for (const part of ACCOUNT_SECRET_PARTS) {
      if (copy[part] && typeof copy[part] === 'object') copy[part] = sealFields(copy[part], ['password']);
    }
    return copy;
  }

  // Für den Gebrauch im Main-Prozess (IMAP/SMTP-Login). _secretsLocked
  // markiert Konten, deren Passwort der Schlüsselbund gerade nicht hergibt.
  function openAccount(account) {
    if (!account || typeof account !== 'object') return account;
    const copy = { ...account };
    for (const part of ACCOUNT_SECRET_PARTS) {
      if (!copy[part] || typeof copy[part] !== 'object') continue;
      const opened = openFields(copy[part], ['password']);
      if (opened.passwordLocked) {
        delete opened.passwordLocked;
        copy._secretsLocked = true;
      }
      copy[part] = opened;
    }
    return copy;
  }

  return { canSeal, isSealed, seal, open, sealFields, openFields, sealAccount, openAccount };
}

module.exports = { createSecretBox, isSealed, SEALED_PREFIX };
