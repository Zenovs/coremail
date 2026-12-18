'use strict';

// Lokale Suche: Volltextindex (SQLite + FTS5, v6.3.0) aller abgerufenen Mails
// und der schnelle Vorschlags-Cache für das Suchfeld.

const { app, ipcMain } = require('electron');
const path = require('path');

// Gemeinsame Abhängigkeiten aus main.js — gesetzt durch init()
let store;

function init(ctx) {
  ({ store } = ctx);
}

// ============ FULL-TEXT-SEARCH-INDEX (SQLite + FTS5, v6.3.0) ============
// Lokaler Index aller bereits abgerufenen Mails. Sucht in <50ms, auch offline.
// Lazy-Loading: better-sqlite3 wird nur geladen wenn verfügbar; ohne fällt
// die Suche transparent auf den bisherigen IMAP-Server-Search zurück.
let searchDb = null;
let searchDbAvailable = false;

function initSearchIndex() {
  try {
    const Database = require('better-sqlite3');
    const dbPath = path.join(app.getPath('userData'), 'coremail-search.db');
    searchDb = new Database(dbPath);
    searchDb.pragma('journal_mode = WAL');
    searchDb.pragma('synchronous = NORMAL');

    // Haupt-Tabelle: Mail-Metadaten + Suchfelder
    searchDb.exec(`
      CREATE TABLE IF NOT EXISTS emails (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id TEXT NOT NULL,
        folder TEXT NOT NULL,
        uid TEXT NOT NULL,
        message_id TEXT,
        subject TEXT,
        from_addr TEXT,
        to_addr TEXT,
        cc_addr TEXT,
        date INTEGER,
        body TEXT,
        has_attachments INTEGER DEFAULT 0,
        seen INTEGER DEFAULT 0,
        UNIQUE(account_id, folder, uid)
      );
      CREATE INDEX IF NOT EXISTS idx_emails_date ON emails(date DESC);
      CREATE INDEX IF NOT EXISTS idx_emails_account ON emails(account_id, folder);

      CREATE VIRTUAL TABLE IF NOT EXISTS emails_fts USING fts5(
        subject, from_addr, to_addr, body,
        content='emails', content_rowid='id',
        tokenize='unicode61 remove_diacritics 2'
      );

      CREATE TRIGGER IF NOT EXISTS emails_ai AFTER INSERT ON emails BEGIN
        INSERT INTO emails_fts(rowid, subject, from_addr, to_addr, body)
        VALUES (new.id, new.subject, new.from_addr, new.to_addr, new.body);
      END;
      CREATE TRIGGER IF NOT EXISTS emails_ad AFTER DELETE ON emails BEGIN
        INSERT INTO emails_fts(emails_fts, rowid, subject, from_addr, to_addr, body)
        VALUES ('delete', old.id, old.subject, old.from_addr, old.to_addr, old.body);
      END;
      CREATE TRIGGER IF NOT EXISTS emails_au AFTER UPDATE ON emails BEGIN
        INSERT INTO emails_fts(emails_fts, rowid, subject, from_addr, to_addr, body)
        VALUES ('delete', old.id, old.subject, old.from_addr, old.to_addr, old.body);
        INSERT INTO emails_fts(rowid, subject, from_addr, to_addr, body)
        VALUES (new.id, new.subject, new.from_addr, new.to_addr, new.body);
      END;
    `);

    searchDbAvailable = true;
    console.log('[Search] FTS5-Index initialisiert:', dbPath);
  } catch (e) {
    searchDbAvailable = false;
    console.warn('[Search] better-sqlite3 nicht verfügbar — Volltextsuche fällt auf Server-Suche zurück:', e.message);
  }
}

// Stripped-down Body extrahieren für den Index (HTML → Text, Limit 50 KB pro Mail)
function htmlToSearchText(html) {
  if (!html) return '';
  const noScripts = String(html).replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  const noTags = noScripts.replace(/<[^>]+>/g, ' ');
  const decoded = noTags.replace(/&[a-z]+;/gi, ' ').replace(/&#\d+;/g, ' ');
  return decoded.replace(/\s+/g, ' ').trim().slice(0, 50000);
}

let indexEmailStmt = null; // einmal vorbereitet — prepare() pro Mail ist beim Batch-Indexieren unnötiger Parse-Aufwand

function indexEmailInSearch({ accountId, folder, uid, messageId, subject, from, to, cc, date, body, html, hasAttachments, seen }) {
  if (!searchDbAvailable || !searchDb) return false;
  try {
    const bodyText = (body && String(body).trim().length) ? String(body).slice(0, 50000) : htmlToSearchText(html);
    if (!indexEmailStmt) {
      indexEmailStmt = searchDb.prepare(`
      INSERT INTO emails (account_id, folder, uid, message_id, subject, from_addr, to_addr, cc_addr, date, body, has_attachments, seen)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, folder, uid) DO UPDATE SET
        subject=excluded.subject,
        from_addr=excluded.from_addr,
        to_addr=excluded.to_addr,
        cc_addr=excluded.cc_addr,
        date=excluded.date,
        body=excluded.body,
        has_attachments=excluded.has_attachments,
        seen=excluded.seen
    `);
    }
    indexEmailStmt.run(
      String(accountId), String(folder), String(uid), messageId || null,
      subject || '', from || '', to || '', cc || '',
      date ? new Date(date).getTime() : 0,
      bodyText, hasAttachments ? 1 : 0, seen ? 1 : 0
    );
    return true;
  } catch (e) {
    console.warn('[Search] indexEmail-Fehler:', e.message);
    return false;
  }
}

function searchEmailsFTS({ query, accountIds = [], limit = 50 }) {
  if (!searchDbAvailable || !searchDb) return { success: false, error: 'Search-Index nicht verfügbar' };
  try {
    // Sanitize Query für FTS5: Sonderzeichen die FTS5 als Operatoren liest in Quotes setzen.
    const safeQuery = query.trim().split(/\s+/).map(token => {
      // Numerisch oder simples Wort: belassen (erlaubt Prefix-Matches mit *)
      if (/^[a-zA-Z0-9äöüÄÖÜß]+$/.test(token)) return token + '*';
      // Sonst quoten (alles im Token wird als Phrase gesucht)
      return '"' + token.replace(/"/g, '""') + '"';
    }).join(' ');

    let sql = `
      SELECT e.account_id, e.folder, e.uid, e.message_id, e.subject, e.from_addr, e.to_addr, e.date, e.has_attachments, e.seen,
             snippet(emails_fts, 3, '<mark>', '</mark>', '…', 12) AS snippet,
             rank
      FROM emails_fts
      JOIN emails e ON e.id = emails_fts.rowid
      WHERE emails_fts MATCH ?
    `;
    const params = [safeQuery];
    if (accountIds.length > 0) {
      sql += ` AND e.account_id IN (${accountIds.map(() => '?').join(',')})`;
      params.push(...accountIds);
    }
    sql += ` ORDER BY rank LIMIT ?`;
    params.push(limit);

    const rows = searchDb.prepare(sql).all(...params);
    return {
      success: true,
      results: rows.map(r => ({
        accountId: r.account_id,
        folder: r.folder,
        uid: r.uid,
        messageId: r.message_id,
        subject: r.subject,
        from: r.from_addr,
        to: r.to_addr,
        date: r.date ? new Date(r.date).toISOString() : null,
        hasAttachments: !!r.has_attachments,
        seen: !!r.seen,
        snippet: r.snippet
      }))
    };
  } catch (e) {
    console.error('[Search] FTS-Query-Fehler:', e.message);
    return { success: false, error: e.message };
  }
}

// === FULL-TEXT-SEARCH (FTS5, v6.3.0) ===
// Schnelle lokale Suche über bereits indexierte Mails.
// Index wird live beim Mail-Abruf gefüllt (über search:indexEmail aus dem Renderer).
ipcMain.handle('search:fts', async (event, params) => {
  return searchEmailsFTS({
    query: params?.query || '',
    accountIds: params?.accountIds || [],
    limit: params?.limit || 50
  });
});

ipcMain.handle('search:indexEmail', async (event, payload) => {
  const ok = indexEmailInSearch(payload || {});
  return { success: ok };
});

ipcMain.handle('search:indexBatch', async (event, payloads) => {
  if (!searchDbAvailable || !searchDb) return { success: false, count: 0 };
  let count = 0;
  const txn = searchDb.transaction((items) => {
    for (const it of items) {
      if (indexEmailInSearch(it)) count++;
    }
  });
  try {
    txn(payloads || []);
    return { success: true, count };
  } catch (e) {
    return { success: false, count, error: e.message };
  }
});

ipcMain.handle('search:stats', async () => {
  if (!searchDbAvailable || !searchDb) return { success: false, available: false };
  try {
    const total = searchDb.prepare('SELECT COUNT(*) as c FROM emails').get().c;
    const accounts = searchDb.prepare('SELECT account_id, COUNT(*) as c FROM emails GROUP BY account_id').all();
    return { success: true, available: true, total, accounts };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('search:clearIndex', async () => {
  if (!searchDbAvailable || !searchDb) return { success: false };
  try {
    searchDb.exec('DELETE FROM emails');
    return { success: true };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// Quick-Search-Cache in-memory — vorher wurde bei jedem Konto-Fetch die
// komplette verschlüsselte Config gelesen und synchron neu geschrieben.
let quickCacheMem = null;
let quickCacheFlushTimer = null;
function getQuickCache() {
  if (!quickCacheMem) quickCacheMem = store.get('emailCache', []);
  return quickCacheMem;
}
function flushQuickCache() {
  if (quickCacheFlushTimer) { clearTimeout(quickCacheFlushTimer); quickCacheFlushTimer = null; }
  if (quickCacheMem) store.set('emailCache', quickCacheMem);
}
app.on('before-quit', flushQuickCache);

// Quick search - Search in local cache first (faster)
ipcMain.handle('search:quickSearch', async (event, { query, limit = 20 }) => {
  if (!query || query.trim().length < 2) {
    return { success: true, suggestions: [] };
  }

  const searchTerm = query.toLowerCase().trim();
  const cachedEmails = getQuickCache();
  
  // Search in cached emails
  const suggestions = cachedEmails
    .filter(email => {
      const subject = (email.subject || '').toLowerCase();
      const from = (email.from || '').toLowerCase();
      return subject.includes(searchTerm) || from.includes(searchTerm);
    })
    .slice(0, limit)
    .map(email => ({
      uid: email.uid,
      accountId: email.accountId,
      subject: email.subject,
      from: email.from,
      date: email.date
    }));
  
  return { success: true, suggestions };
});

// Cache emails for quick search
ipcMain.handle('search:updateCache', async (event, { accountId, emails }) => {
  try {
    const cache = getQuickCache();

    // Remove old entries for this account
    const filtered = cache.filter(e => e.accountId !== accountId);

    // Add new entries
    const newEntries = emails.map(e => ({
      ...e,
      accountId,
      cachedAt: new Date().toISOString()
    }));

    // Keep cache manageable (max 1000 entries)
    quickCacheMem = [...newEntries, ...filtered].slice(0, 1000);
    if (!quickCacheFlushTimer) quickCacheFlushTimer = setTimeout(flushQuickCache, 5000);

    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

module.exports = { init, initSearchIndex };
