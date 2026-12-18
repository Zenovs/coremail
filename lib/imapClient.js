'use strict';

// v9.0: IMAP über ImapFlow statt imap-simple/node-imap.
//
// Warum der Wechsel:
//   - node-imap (seit 2017 ohne Release) erzwang STARTTLS nicht: «autotls»
//     lief weiter im Klartext, wenn ein Angreifer die STARTTLS-Fähigkeit aus
//     der Begrüssung strich — samt Passwort. ImapFlow bricht mit
//     doSTARTTLS: true ab, bevor ein LOGIN gesendet wird.
//   - Löschen setzte \Deleted und schickte ein nacktes EXPUNGE — das räumte
//     auch fremde, von anderen Clients markierte Mails mit ab. ImapFlow nutzt
//     UID EXPUNGE (UIDPLUS) und MOVE, wo der Server es kann.
//   - Ordnernamen, Namespaces (INBOX.-Präfix bei Dovecot) und
//     SPECIAL-USE-Erkennung übernimmt die Bibliothek.
//
// Dieses Modul kennt keine Electron- oder Store-APIs: Verbindungsaufbau,
// Pool und reine Abbildungsfunktionen, damit es ohne App testbar bleibt.

const { ImapFlow } = require('imapflow');
const security = require('./security');

const DEFAULT_TIMEOUTS = Object.freeze({
  connectionTimeout: 30_000, // DNS + TCP + TLS
  greetingTimeout: 16_000,
  socketTimeout: 5 * 60_000
});

// ── Verbindungsoptionen ──────────────────────────────────────────────────────

// settings: { host, port, tls, allowInsecureTLS, user, pass }
function imapFlowOptions(settings = {}, overrides = {}) {
  const { host, user, pass } = settings;
  const sec = security.imapTransportSecurity(settings);
  /** @type {import('imapflow').ImapFlowOptions} */
  const options = {
    host,
    port: sec.port,
    secure: sec.implicitTls,
    auth: { user: user || '', pass: pass || '' },
    tls: { rejectUnauthorized: sec.rejectUnauthorized },
    logger: false,
    // Kein automatisches IDLE: Verbindungen im Pool sollen nach dem Abruf
    // ruhen, nicht dauerhaft einen Ordner beobachten.
    disableAutoIdle: true,
    ...DEFAULT_TIMEOUTS,
    ...overrides
  };
  // Ohne TLS-Port ist STARTTLS Pflicht — ausser zu localhost (lokale Bridges
  // wie Proton Bridge sprechen oft nur Klartext).
  if (!sec.implicitTls && sec.requireStartTls) options.doSTARTTLS = true;
  return options;
}

function closeQuietly(client) {
  if (!client) return;
  try { client.close(); } catch (_) { /* schon zu */ }
}

// Sauber abmelden, aber nie länger als ms warten.
async function logoutQuietly(client, ms = 3000) {
  if (!client) return;
  let timer;
  try {
    await Promise.race([
      client.logout(),
      new Promise((resolve) => { timer = setTimeout(resolve, ms); })
    ]);
  } catch (_) {
    // Verbindung schon weg — egal
  } finally {
    clearTimeout(timer);
    closeQuietly(client);
  }
}

async function openImap(settings, overrides = {}, { ImapFlowClass = ImapFlow } = {}) {
  const client = new ImapFlowClass(imapFlowOptions(settings, overrides));
  // Socket-Fehler kommen als 'error'-Event. Ohne Listener wäre das ein
  // Absturz des Main-Prozesses; die laufende Operation scheitert ohnehin.
  client.on('error', (err) => { /** @type {any} */ (client).lastError = err; });
  try {
    await client.connect();
  } catch (err) {
    closeQuietly(client);
    throw err;
  }
  return client;
}

// ── Fehler ───────────────────────────────────────────────────────────────────

const CONNECTION_ERROR_CODES = new Set([
  'NoConnection', 'EConnectionClosed', 'StateLogout', 'ETIMEOUT',
  'CONNECT_TIMEOUT', 'GREETING_TIMEOUT', 'UPGRADE_TIMEOUT',
  'ECONNRESET', 'EPIPE', 'ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH'
]);

function isConnectionError(err) {
  return !!err && (CONNECTION_ERROR_CODES.has(err.code) || err.timedOut === true);
}

// ImapFlow meldet Serverantworten als «Command failed» — der eigentliche
// Grund steht in responseText.
function imapErrorMessage(err) {
  if (!err) return 'Unbekannter IMAP-Fehler';
  if (err.authenticationFailed) {
    return `Anmeldung fehlgeschlagen${err.responseText ? `: ${err.responseText}` : ' — Benutzername oder Passwort falsch'}`;
  }
  if (err.tlsFailed) return security.describeTransportError(err);
  const base = err.responseText || err.message || String(err);
  if (err.code === 'CONNECT_TIMEOUT' || err.code === 'GREETING_TIMEOUT') return `Server antwortet nicht (${base})`;
  if (err.code === 'ECONNREFUSED') return `Verbindung abgelehnt (${base})`;
  if (err.code === 'ENOTFOUND') return `Server nicht gefunden (${base})`;
  return security.describeTransportError({ ...err, message: base });
}

function withTimeout(promise, ms, message) {
  if (!ms || ms <= 0) return promise;
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        /** @type {Error & { timedOut?: boolean }} */
        const err = new Error(message || `IMAP-Timeout nach ${Math.round(ms / 1000)}s`);
        err.timedOut = true;
        reject(err);
      }, ms);
    })
  ]).finally(() => clearTimeout(timer));
}

// ── Pool ─────────────────────────────────────────────────────────────────────
// Eine ruhende Verbindung pro Konto spart TCP-, TLS- und Login-Runde (1–3s)
// bei jedem Abruf. Ist sie gerade belegt, bekommt der zweite Aufrufer eine
// eigene Überlauf-Verbindung, die nach Gebrauch geschlossen wird.
/**
 * @param {{ open?: typeof openImap, idleTtlMs?: number, sweepMs?: number, log?: (msg: string) => void }} [options]
 */
function createImapPool({ open = openImap, idleTtlMs = 5 * 60_000, sweepMs = 60_000, log = () => {} } = {}) {
  const entries = new Map(); // key → { client, busy, lastUsed, retired }
  let sweepTimer = null;

  function ensureSweep() {
    if (sweepTimer || !sweepMs) return;
    sweepTimer = setInterval(() => {
      const now = Date.now();
      for (const [key, entry] of entries) {
        if (!entry.busy && now - entry.lastUsed > idleTtlMs) {
          entries.delete(key);
          logoutQuietly(entry.client);
          log(`[IMAPPool] Ruhende Verbindung geschlossen: ${key}`);
        }
      }
      if (entries.size === 0) { clearInterval(sweepTimer); sweepTimer = null; }
    }, sweepMs);
    if (typeof sweepTimer.unref === 'function') sweepTimer.unref();
  }

  function lease(key, client, { pooled, reused }) {
    let released = false;
    return {
      client,
      reused,
      release(destroy = false) {
        if (released) return;
        released = true;
        if (!pooled) { logoutQuietly(client); return; }
        const entry = entries.get(key);
        if (!entry || entry.client !== client) { closeQuietly(client); return; }
        if (destroy || entry.retired || !client.usable) {
          entries.delete(key);
          closeQuietly(client);
          return;
        }
        entry.busy = false;
        entry.lastUsed = Date.now();
      }
    };
  }

  async function acquire(key, settings, { allowReuse = true } = {}) {
    const existing = entries.get(key);
    if (existing && !existing.busy) {
      if (allowReuse && existing.client.usable && !existing.retired) {
        existing.busy = true;
        existing.lastUsed = Date.now();
        return lease(key, existing.client, { pooled: true, reused: true });
      }
      entries.delete(key);
      closeQuietly(existing.client);
    }
    const client = await open(settings);
    const current = entries.get(key);
    if (current) {
      // Slot belegt (paralleler Abruf) — Überlauf, nicht registrieren
      return lease(key, client, { pooled: false, reused: false });
    }
    entries.set(key, { client, busy: true, lastUsed: Date.now(), retired: false });
    client.on('close', () => {
      if (entries.get(key)?.client === client) entries.delete(key);
    });
    ensureSweep();
    return lease(key, client, { pooled: true, reused: false });
  }

  // Konto entfernt oder Zugangsdaten geändert: nicht mehr wiederverwenden.
  function drop(key) {
    const entry = entries.get(key);
    if (!entry) return;
    if (entry.busy) { entry.retired = true; return; }
    entries.delete(key);
    logoutQuietly(entry.client);
  }

  function closeAll() {
    if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
    for (const [, entry] of entries) closeQuietly(entry.client);
    entries.clear();
  }

  return {
    acquire,
    drop,
    closeAll,
    has: (key) => entries.has(key),
    keys: () => [...entries.keys()],
    get size() { return entries.size; }
  };
}

// Eigene Verbindung ausserhalb des Pools, mit derselben Lease-Schnittstelle.
async function openLease(settings, open = openImap) {
  const client = await open(settings);
  let released = false;
  return {
    client,
    reused: false,
    release(destroy = false) {
      if (released) return;
      released = true;
      if (destroy) closeQuietly(client);
      else logoutQuietly(client);
    }
  };
}

// Eine IMAP-Sitzung: Verbindung holen, fn(client) ausführen, zurückgeben.
//   - timeoutMs umfasst Verbindungsaufbau UND Arbeit; bei Ablauf wird die
//     Verbindung geschlossen, damit der Vorgang serverseitig nicht weiterläuft.
//   - Scheitert eine wiederverwendete Pool-Verbindung an der Leitung selbst
//     (Server hat sie still beendet), wird einmal frisch verbunden.
/**
 * @template T
 * @param {{ pool: ReturnType<typeof createImapPool>, key: string, settings: object, open?: typeof openImap }} target
 * @param {(client: import('imapflow').ImapFlow) => Promise<T>} fn
 * @param {{ pooled?: boolean, timeoutMs?: number, timeoutMessage?: string }} [options]
 * @returns {Promise<T>}
 */
async function runImapSession({ pool, key, settings, open = openImap }, fn, { pooled = true, timeoutMs = 0, timeoutMessage } = {}) {
  let lastLeaseReused = false;

  const attempt = async (allowReuse) => {
    const state = { lease: null, abandoned: false };
    const work = (async () => {
      const lease = pooled && pool
        ? await pool.acquire(key, settings, { allowReuse })
        : await openLease(settings, open);
      state.lease = lease;
      lastLeaseReused = lease.reused;
      if (state.abandoned) {
        lease.release(true);
        throw new Error('IMAP-Vorgang abgebrochen');
      }
      let failure = null;
      try {
        return await fn(lease.client);
      } catch (err) {
        failure = err;
        throw err;
      } finally {
        lease.release(!!failure && (isConnectionError(failure) || !lease.client.usable));
      }
    })();
    try {
      return await withTimeout(work, timeoutMs, timeoutMessage);
    } catch (err) {
      if (err.timedOut) {
        state.abandoned = true;
        if (state.lease) state.lease.release(true);
      }
      throw err;
    }
  };

  try {
    return await attempt(true);
  } catch (err) {
    if (pooled && pool && lastLeaseReused && !err.timedOut && isConnectionError(err)) {
      return attempt(false);
    }
    throw err;
  }
}

// Mit Ordner-Sperre arbeiten: ImapFlow serialisiert dann SELECT und Befehle.
// Ordner sperren und mit aktuellem Stand öffnen.
// War der Ordner auf dieser (gepoolten) Verbindung schon geöffnet, wählt
// ImapFlow ihn nicht neu aus — «exists» stammt dann vom letzten Befehl.
// IMAP meldet neue Mails nur als Antwort auf einen Befehl: ein NOOP holt sie
// ab, auch solche, die eine andere Verbindung abgelegt hat (Kopie im
// Gesendet-Ordner). Ohne das blieb ein leerer Ordner leer.
async function lockMailbox(client, path) {
  const selectedBefore = client.mailbox;
  const lock = await client.getMailboxLock(path);
  if (selectedBefore && client.mailbox === selectedBefore) {
    try {
      await client.noop();
    } catch (err) {
      lock.release();
      throw err;
    }
  }
  return lock;
}

async function withMailbox(client, path, fn) {
  const lock = await lockMailbox(client, path);
  try {
    return await fn(client.mailbox);
  } finally {
    lock.release();
  }
}

// ── UIDs ─────────────────────────────────────────────────────────────────────
// Der Renderer liefert UIDs als Zahl oder String. Nur echte positive Ganzzahlen
// annehmen — ein «1:*» würde sonst als Bereich ALLE Mails treffen.
function toUid(value) {
  const n = typeof value === 'number' ? value : (/^\d+$/.test(String(value ?? '').trim()) ? Number(String(value).trim()) : NaN);
  if (!Number.isSafeInteger(n) || n < 1 || n > 0xFFFFFFFF) throw new Error('Ungültige Mail-ID');
  return n;
}

// ── Adressen & Nachrichten ───────────────────────────────────────────────────

const NEEDS_QUOTES = /[",;<>@()[\]:\\]/;

function formatAddress(addr) {
  if (!addr) return '';
  const address = String(addr.address || '').trim();
  const name = String(addr.name || '').trim();
  if (!name) return address;
  const shownName = NEEDS_QUOTES.test(name) ? `"${name.replace(/(["\\])/g, '\\$1')}"` : name;
  return address ? `${shownName} <${address}>` : shownName;
}

function formatAddressList(list) {
  return (Array.isArray(list) ? list : []).map(formatAddress).filter(Boolean).join(', ');
}

function displayName(addr) {
  const name = String(addr?.name || '').trim();
  if (name) return name;
  const address = String(addr?.address || '').trim();
  return address ? address.split('@')[0] : 'Unbekannt';
}

// Rekursiv über BODYSTRUCTURE: Dateianhänge, auch in multipart/mixed-Tiefe
// (die alte Prüfung sah nur die oberste Ebene und fand fast nie etwas).
function hasAttachmentPart(node, depth = 0) {
  if (!node || depth > 20) return false;
  const disposition = String(node.disposition || '').toLowerCase();
  if (disposition === 'attachment') return true;
  if (Array.isArray(node.childNodes) && node.childNodes.length > 0) {
    return node.childNodes.some((child) => hasAttachmentPart(child, depth + 1));
  }
  if (disposition === 'inline') return false;
  const type = String(node.type || '').toLowerCase();
  if (type === 'text/plain' || type === 'text/html') return false;
  return !!(node.dispositionParameters?.filename || node.parameters?.name);
}

const FLAG_SEEN = '\\Seen';
const FLAG_FLAGGED = '\\Flagged';

function hasFlag(msg, flag) {
  const flags = msg?.flags;
  if (!flags) return false;
  return typeof flags.has === 'function' ? flags.has(flag) : Array.isArray(flags) && flags.includes(flag);
}

// FETCH (envelope, flags, bodyStructure, internalDate) → Listeneintrag
function summarizeMessage(msg) {
  const env = msg.envelope || {};
  const sender = Array.isArray(env.from) ? env.from[0] : null;
  return {
    uid: msg.uid,
    subject: env.subject || '(Kein Betreff)',
    from: formatAddress(sender) || 'Unbekannt',
    fromName: displayName(sender),
    to: formatAddressList(env.to),
    cc: formatAddressList(env.cc),
    messageId: env.messageId || null,
    date: msg.internalDate || env.date || new Date(),
    seen: hasFlag(msg, FLAG_SEEN),
    flagged: hasFlag(msg, FLAG_FLAGGED),
    hasAttachments: hasAttachmentPart(msg.bodyStructure)
  };
}

const LIST_FETCH_QUERY = Object.freeze({ uid: true, flags: true, envelope: true, bodyStructure: true, internalDate: true });

// ── Ordner ───────────────────────────────────────────────────────────────────

// SPECIAL-USE (RFC 6154) — nur vom Server gemeldete Attribute gelten als
// verlässlich. ImapFlow rät zusätzlich über Namen (specialUseSource 'name');
// das fliesst in «type», nicht in «specialUse».
const SPECIAL_USE_TYPES = Object.freeze({
  '\\trash': 'trash',
  '\\sent': 'sent',
  '\\drafts': 'drafts',
  '\\junk': 'spam',
  '\\archive': 'archive'
});

function reportedSpecialUse(entry) {
  if (!entry?.specialUse) return null;
  if (entry.specialUseSource === 'name') return null;
  return SPECIAL_USE_TYPES[String(entry.specialUse).toLowerCase()] || null;
}

function guessedSpecialUse(entry) {
  if (!entry?.specialUse) return null;
  return SPECIAL_USE_TYPES[String(entry.specialUse).toLowerCase()] || null;
}

function folderTypeFor(entry) {
  const nameLower = String(entry.name || '').toLowerCase();
  if (String(entry.path || '').toUpperCase() === 'INBOX' || nameLower === 'inbox') return 'inbox';
  const special = reportedSpecialUse(entry) || guessedSpecialUse(entry);
  if (special) return special;
  if (nameLower.includes('sent') || nameLower.includes('gesendet')) return 'sent';
  if (nameLower.includes('draft') || nameLower.includes('entwu')) return 'drafts';
  if (nameLower.includes('trash') || nameLower.includes('papierkorb') || nameLower.includes('deleted') || nameLower.includes('gelöscht')) return 'trash';
  if (nameLower.includes('spam') || nameLower.includes('junk')) return 'spam';
  if (nameLower.includes('archive') || nameLower.includes('archiv')) return 'archive';
  return 'folder';
}

// LIST-Antwort (flach) → Baum { name, path, type, specialUse, delimiter, children }
function buildFolderTree(list) {
  const nodes = new Map();
  const roots = [];
  for (const entry of list || []) {
    nodes.set(entry.path, {
      name: entry.name,
      path: entry.path,
      type: folderTypeFor(entry),
      specialUse: reportedSpecialUse(entry),
      delimiter: entry.delimiter || '/',
      children: []
    });
  }
  for (const entry of list || []) {
    const node = nodes.get(entry.path);
    const parent = entry.parentPath ? nodes.get(entry.parentPath) : null;
    if (parent && parent !== node) parent.children.push(node);
    else roots.push(node);
  }
  return roots;
}

function folderPaths(list) {
  return (list || [])
    .filter((entry) => !hasFlag(entry, '\\Noselect') && !hasFlag(entry, '\\NonExistent'))
    .map((entry) => entry.path);
}

const SPECIAL_NAMES = Object.freeze({
  trash: ['trash', 'deleted items', 'deleted', 'deleted messages', 'papierkorb', 'gelöschte elemente', 'geloeschte elemente', 'bin', 'corbeille', 'cestino', 'papelera'],
  archive: ['archive', 'archiv', 'archives'],
  sent: ['sent', 'sent items', 'sent mail', 'sent messages', 'gesendet', 'gesendete elemente', 'gesendete objekte']
});

function isTopLevelOrUnderInbox(entry) {
  const parents = Array.isArray(entry.parent) ? entry.parent : [];
  return parents.length === 0 || (parents.length === 1 && parents[0].toUpperCase() === 'INBOX');
}

// Spezialordner finden: zuerst SPECIAL-USE vom Server, sonst übliche Namen —
// aber nur auf oberster Ebene oder direkt unter INBOX. Ein eigener
// Sortierordner «Kunden/Archiv» ist nie der echte Archivordner.
function findSpecialFolder(list, kind) {
  const entries = list || [];
  const byAttribute = entries.find((entry) => reportedSpecialUse(entry) === kind);
  if (byAttribute) return byAttribute.path;
  const names = SPECIAL_NAMES[kind] || [];
  const byName = entries.find((entry) =>
    names.includes(String(entry.name || '').toLowerCase()) && isTopLevelOrUnderInbox(entry));
  return byName ? byName.path : null;
}

// Gesendet-Ordner: hier darf auch ImapFlows Namensheuristik mitreden (sie
// kennt lokalisierte Namen), danach die eigene Liste — auch in der Tiefe
// (z.B. «[Gmail]/Sent Mail»).
function findSentFolder(list) {
  const entries = list || [];
  const special = entries.find((entry) => String(entry.specialUse || '').toLowerCase() === '\\sent');
  if (special) return special.path;
  const lowerNames = SPECIAL_NAMES.sent;
  const byName = entries.find((entry) => lowerNames.includes(String(entry.name || '').toLowerCase()));
  return byName ? byName.path : null;
}

// ── Suche ────────────────────────────────────────────────────────────────────
// Ersetzt die node-imap-Kriterien (verschachtelte OR-Arrays) durch ein
// ImapFlow-Suchobjekt.
function buildSearchQuery(searchTerm, filters = {}) {
  const query = {};
  const term = String(searchTerm || '').trim();
  if (term) {
    query.or = [{ subject: term }, { from: term }, { to: term }, { body: term }];
  }
  const since = filters.dateFrom ? new Date(filters.dateFrom) : null;
  const before = filters.dateTo ? new Date(filters.dateTo) : null;
  if (since && !Number.isNaN(since.getTime())) query.since = since;
  if (before && !Number.isNaN(before.getTime())) query.before = before;
  if (filters.unreadOnly === true) query.seen = false;
  if (filters.flaggedOnly === true) query.flagged = true;
  if (Object.keys(query).length === 0) query.all = true;
  return query;
}

module.exports = {
  DEFAULT_TIMEOUTS,
  LIST_FETCH_QUERY,
  imapFlowOptions,
  openImap,
  closeQuietly,
  logoutQuietly,
  isConnectionError,
  imapErrorMessage,
  withTimeout,
  createImapPool,
  openLease,
  runImapSession,
  lockMailbox,
  withMailbox,
  toUid,
  formatAddress,
  formatAddressList,
  displayName,
  hasAttachmentPart,
  hasFlag,
  summarizeMessage,
  buildFolderTree,
  folderPaths,
  findSpecialFolder,
  findSentFolder,
  buildSearchQuery
};
