// ─── Sicherheits-Helfer für die IPC-Grenze (v9.0) ──────────────────────────
//
// Alles, was der Renderer an den Main-Prozess schickt, gilt als nicht
// vertrauenswürdig: Eine XSS im Renderer hätte sonst über electronAPI Dateien
// geschrieben und gestartet, lokale Dateien per Mail verschickt oder
// Passwörter ausgelesen. Diese Funktionen sind pur (ausser safeLookup) und in
// tests/security.test.js getestet.
const net = require('net');
const dns = require('dns');
const https = require('https');
const path = require('path');
const { parseMailtoUrl } = require('./pure');

// ── Netzwerk: interne Adressen erkennen (SSRF-Schutz) ─────────────────────
function ipv4ToInt(ip) {
  return ip.split('.').reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
}

const PRIVATE_V4 = /** @type {Array<[string, number]>} */ ([
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4]
]).map(([base, bits]) => ({ base: ipv4ToInt(base), mask: bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0 }));

function isPrivateIPv4(ip) {
  const n = ipv4ToInt(ip);
  return PRIVATE_V4.some(({ base, mask }) => ((n & mask) >>> 0) === base);
}

function isPrivateAddress(ip) {
  const family = net.isIP(String(ip || ''));
  if (family === 4) return isPrivateIPv4(ip);
  if (family !== 6) return true; // Unbekanntes Format → sicherheitshalber blockieren
  const lower = ip.toLowerCase();
  // IPv4-mapped (::ffff:10.0.0.1) und NAT64 (64:ff9b::a.b.c.d)
  const embedded = lower.match(/^(?:::ffff:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/);
  if (embedded) return isPrivateIPv4(embedded[1]);
  if (lower === '::' || lower === '::1') return true;
  const first = parseInt(lower.split(':')[0] || '0', 16);
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 Unique Local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 Link-Local
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 Multicast
  if (lower.startsWith('2001:db8:') || lower.startsWith('2001:0db8:')) return true; // Doku
  return false;
}

// DNS-Lookup, der nur öffentliche Adressen liefert. Als `lookup` eines
// http(s).Agent geprüft beim Verbindungsaufbau selbst — ein Hostname, der auf
// 127.0.0.1 zeigt, oder DNS-Rebinding zwischen Prüfung und Abruf greift nicht.
/**
 * @param {string} hostname
 * @param {import('dns').LookupOptions | Function} options
 * @param {Function} [callback]
 */
function safeLookup(hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  const opts = /** @type {import('dns').LookupOptions} */ (options);
  dns.lookup(hostname, { ...opts, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const blocked = addresses.find(a => isPrivateAddress(a.address));
    if (blocked) {
      /** @type {NodeJS.ErrnoException} */
      const e = new Error(`Verbindung zu interner Adresse blockiert (${hostname})`);
      e.code = 'EBLOCKEDADDRESS';
      return callback(e);
    }
    if (opts.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
}

// One-Click-Abmeldung (RFC 8058): POST nur an öffentliche Adressen (geprüft
// beim Verbindungsaufbau) und ohne Weiterleitungen — ein 307 hätte den POST
// sonst an ein internes Ziel umgeleitet.
const publicOnlyHttpsAgent = new https.Agent({ lookup: safeLookup });

function postOneClickUnsubscribe(url, { timeoutMs = 15000, agent = publicOnlyHttpsAgent } = {}) {
  return new Promise((resolve, reject) => {
    let target;
    try { target = new URL(String(url)); } catch (e) { return reject(new Error('Ungültige Abmelde-URL')); }
    if (target.protocol !== 'https:') return reject(new Error('Abmeldung nur über https'));
    const body = 'List-Unsubscribe=One-Click';
    const req = https.request(target, {
      method: 'POST',
      agent,
      timeout: timeoutMs,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
        'User-Agent': 'CoreMail-Desktop'
      }
    }, (res) => {
      res.resume();
      resolve({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300 });
    });
    req.on('timeout', () => req.destroy(new Error('Zeitüberschreitung bei der Abmeldung')));
    req.on('error', reject);
    req.end(body);
  });
}

// ── Transportverschlüsselung (IMAP/SMTP) ───────────────────────────────────
// Klartext-Logins nur noch zu localhost (z.B. Proton Bridge, lokale Relays).
// Sonst gilt: TLS ab Verbindungsbeginn oder STARTTLS als PFLICHT — vorher
// reichte ein Server ohne STARTTLS-Angebot (oder ein Angreifer, der es aus
// der Antwort streicht), damit das Passwort im Klartext übers Netz ging.
// Standard-Ports legen die Art fest (465/993 = TLS, 587/25/143 = STARTTLS),
// auch wenn die Checkbox im Konto falsch gesetzt ist; sonst zählt die Checkbox.
function isLoopbackHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/**
 * @param {{ host?: string, port?: number | string, secure?: boolean, allowInsecureTLS?: boolean }} [account]
 */
function smtpTransportSecurity({ host, port, secure, allowInsecureTLS } = {}) {
  const p = parseInt(String(port), 10) || 587;
  let implicitTls;
  if (p === 465) implicitTls = true;
  else if (p === 587 || p === 25) implicitTls = false;
  else implicitTls = secure === true || (secure !== false && secure !== undefined && secure !== null);
  return {
    port: p,
    secure: implicitTls,
    requireTLS: !implicitTls && !isLoopbackHost(host),
    ignoreTLS: false,
    tls: { rejectUnauthorized: allowInsecureTLS !== true }
  };
}

/**
 * @param {{ host?: string, port?: number | string, tls?: boolean, allowInsecureTLS?: boolean }} [account]
 */
function imapTransportSecurity({ host, port, tls, allowInsecureTLS } = {}) {
  const p = parseInt(String(port), 10) || 993;
  let implicitTls;
  if (p === 993) implicitTls = true;
  else if (p === 143) implicitTls = false;
  else implicitTls = tls !== false;
  return {
    port: p,
    implicitTls,
    requireStartTls: !implicitTls && !isLoopbackHost(host),
    rejectUnauthorized: allowInsecureTLS !== true
  };
}

// Verständliche Meldung, wenn der Server keine Verschlüsselung anbietet
function describeTransportError(error) {
  const msg = String((error && error.message) || error || '');
  if ((error && error.code === 'ETLS') || /STARTTLS|initiating TLS|Logging in is disabled/i.test(msg)) {
    return 'Der Server bietet keine verschlüsselte Verbindung (STARTTLS) an — CoreMail sendet Passwörter nicht im Klartext. Bitte SSL/TLS bzw. den Port 465/993 verwenden. (' + msg + ')';
  }
  return msg;
}

// ── Anhänge: Dateinamen, gefährliche Typen ─────────────────────────────────
// Bidi-Steuerzeichen (RTLO: «rechnung‮fdp.exe» sieht aus wie «rechnungexe.pdf»)
// und Steuerzeichen entfernen; nur der Basisname zählt (kein ../).
const BIDI_AND_CONTROL = /[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069\u061c]/g;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

function sanitizeAttachmentFilename(name) {
  let clean = String(name || '').replace(BIDI_AND_CONTROL, '');
  clean = path.basename(clean.replace(/\\/g, '/'));
  clean = clean.replace(/[<>:"/\\|?*]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '');
  if (WINDOWS_RESERVED.test(clean)) clean = '_' + clean;
  if (clean.length > 200) {
    const ext = path.extname(clean).slice(0, 20);
    clean = clean.slice(0, 200 - ext.length) + ext;
  }
  return clean || 'anhang';
}

// «datei.pdf» → «datei (1).pdf», «datei (2).pdf» … solange der Name existiert
function uniqueFilename(filename, exists) {
  if (!exists(filename)) return filename;
  const ext = path.extname(filename);
  const stem = filename.slice(0, filename.length - ext.length);
  for (let i = 1; i < 1000; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!exists(candidate)) return candidate;
  }
  return `${stem} (${Date.now()})${ext}`;
}

// Dateitypen, die beim Öffnen Code ausführen (direkt, per Interpreter, als
// Makro oder indem sie ein Laufwerk mit Programmen einhängen)
const DANGEROUS_EXTENSIONS = new Set([
  // Windows
  'exe', 'com', 'scr', 'pif', 'bat', 'cmd', 'msi', 'msp', 'mst', 'ps1', 'ps1xml', 'psm1', 'psd1',
  'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'wsc', 'hta', 'cpl', 'msc', 'lnk', 'url', 'reg', 'inf',
  'scf', 'chm', 'appx', 'appxbundle', 'msix', 'msixbundle', 'application', 'gadget',
  'settingcontent-ms', 'library-ms', 'searchconnector-ms', 'xll', 'iqy', 'slk',
  // Laufwerks-Images (umgehen Mark-of-the-Web)
  'iso', 'img', 'vhd', 'vhdx',
  // macOS
  'app', 'command', 'pkg', 'mpkg', 'dmg', 'workflow', 'action', 'terminal', 'tool', 'scpt', 'applescript',
  // Linux / plattformübergreifend
  'sh', 'bash', 'zsh', 'csh', 'ksh', 'fish', 'run', 'bin', 'desktop', 'appimage', 'deb', 'rpm', 'snap', 'flatpakref',
  'jar', 'jnlp', 'py', 'pyw', 'pyz', 'pl', 'rb', 'php',
  // Office mit Makros
  'docm', 'dotm', 'xlsm', 'xltm', 'xlam', 'pptm', 'potm', 'ppam', 'ppsm', 'sldm'
]);

function isDangerousFile(filename) {
  const ext = path.extname(String(filename || '')).slice(1).toLowerCase();
  return DANGEROUS_EXTENSIONS.has(ext);
}

// ── Ausgehende Mails: nur bekannte Felder als Strings ──────────────────────
// nodemailer interpretiert in Anhängen `path` (lokale Datei lesen) und `href`
// (URL abrufen), ebenso html/text als Objekt { path }. Aus dem Renderer kommen
// deshalb nur Strings und Base64-Inhalt durch.
const BASE64_RE = /^[A-Za-z0-9+/\r\n]*={0,2}[\r\n]*$/;
const str = (value, max = 1_000_000) => (typeof value === 'string' ? value.slice(0, max) : undefined);
const headerValue = (value) => (typeof value === 'string' ? value.replace(/[\r\n]+/g, ' ').trim().slice(0, 4000) : undefined);

function sanitizeOutgoingAttachments(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter(a => a && typeof a.content === 'string' && BASE64_RE.test(a.content))
    .map(a => ({
      filename: sanitizeAttachmentFilename(a.filename),
      content: a.content,
      contentType: typeof a.contentType === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(a.contentType)
        ? a.contentType : 'application/octet-stream',
      encoding: 'base64',
      ...(typeof a.cid === 'string' && /^[\w.@-]{1,200}$/.test(a.cid) ? { cid: a.cid } : {})
    }));
}

function sanitizeOutgoingMail(data) {
  const d = data && typeof data === 'object' ? data : {};
  return {
    to: headerValue(d.to) || '',
    cc: headerValue(d.cc) || undefined,
    bcc: headerValue(d.bcc) || undefined,
    subject: headerValue(d.subject) || '',
    text: str(d.text, 5_000_000) || '',
    html: str(d.html, 25_000_000) || undefined,
    fromName: typeof d.fromName === 'string' ? d.fromName.replace(/["\\\r\n]/g, '').trim().slice(0, 200) : undefined,
    inReplyTo: headerValue(d.inReplyTo),
    references: headerValue(d.references),
    attachments: sanitizeOutgoingAttachments(d.attachments)
  };
}

// ── List-Unsubscribe per mailto ────────────────────────────────────────────
// Genau EIN Empfänger, kein CC/BCC: Ein Absender konnte sonst über «Abmelden»
// Mails vom Konto des Nutzers an beliebige Adressen schicken.
function parseUnsubscribeMailto(mailto) {
  const parsed = parseMailtoUrl(mailto);
  if (!parsed || parsed.to.length !== 1 || parsed.cc.length || parsed.bcc.length) return null;
  return {
    to: parsed.to[0],
    subject: (parsed.subject || 'unsubscribe').slice(0, 200),
    body: (parsed.body || '').slice(0, 1000)
  };
}

// ── Geheimnisse nicht an den Renderer geben ────────────────────────────────
// Der Renderer sieht nur, OB ein Passwort/Key gespeichert ist. Kommt beim
// Speichern ein leeres Feld zurück, bleibt der gespeicherte Wert erhalten.
function redactAccount(account) {
  if (!account || typeof account !== 'object') return account;
  const copy = { ...account };
  for (const part of ['imap', 'smtp']) {
    if (copy[part] && typeof copy[part] === 'object') {
      const { password, ...rest } = copy[part];
      copy[part] = { ...rest, password: '', passwordSet: !!password };
    }
  }
  return copy;
}

function mergeAccountSecrets(incoming, stored) {
  if (!incoming || typeof incoming !== 'object') return incoming;
  const merged = { ...incoming };
  for (const part of ['imap', 'smtp']) {
    if (!merged[part] || typeof merged[part] !== 'object') continue;
    const { passwordSet, passwordFromImap, ...rest } = merged[part];
    const next = { ...rest };
    if (typeof next.password !== 'string' || next.password === '') {
      const fromImap = part === 'smtp' && passwordFromImap ? merged.imap?.password : undefined;
      next.password = fromImap || stored?.[part]?.password || '';
    }
    merged[part] = next;
  }
  return merged;
}

// Konto-Formular für Verbindungstests: leeres Passwort → gespeichertes nehmen
function resolveTestPassword(settings, storedPart) {
  if (typeof settings?.password === 'string' && settings.password !== '') return settings.password;
  return storedPart?.password || '';
}

function redactKeys(obj, keys) {
  if (!obj || typeof obj !== 'object') return obj;
  const copy = { ...obj };
  for (const key of keys) {
    copy[`${key}Set`] = !!copy[key];
    copy[key] = '';
  }
  return copy;
}

// null = bewusst löschen, '' / fehlend = gespeicherten Wert behalten
function mergeKeys(incoming, stored, keys) {
  const merged = { ...(incoming || {}) };
  for (const key of keys) {
    delete merged[`${key}Set`];
    if (merged[key] === null) merged[key] = '';
    else if (typeof merged[key] !== 'string' || merged[key] === '') merged[key] = stored?.[key] || '';
  }
  return merged;
}

module.exports = {
  isPrivateAddress, safeLookup, postOneClickUnsubscribe,
  isLoopbackHost, smtpTransportSecurity, imapTransportSecurity, describeTransportError,
  sanitizeAttachmentFilename, uniqueFilename, isDangerousFile, DANGEROUS_EXTENSIONS,
  sanitizeOutgoingAttachments, sanitizeOutgoingMail,
  parseUnsubscribeMailto,
  redactAccount, mergeAccountSecrets, resolveTestPassword, redactKeys, mergeKeys
};
