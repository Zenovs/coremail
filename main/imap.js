'use strict';

// IMAP über ImapFlow (v9.0): Verbindungspool, Abruf von Listen und Mails,
// Flags, Verschieben, Papierkorb/Archiv, Ordnerverwaltung, globale Suche
// und die Kopie gesendeter Mails im Gesendet-Ordner.

const { app, ipcMain } = require('electron');
const imapClient = require('../lib/imapClient');
const nodemailer = require('nodemailer');
const security = require('../lib/security');
const { extractInvitation, normalizeAttachments } = require('../lib/pure');
const { simpleParser } = require('mailparser');

// mailparser liefert To/Cc als Array, wenn der Header mehrfach vorkommt —
// dann hat das Feld selbst kein .text und die Adressen gingen verloren.
/** @param {import('mailparser').AddressObject | import('mailparser').AddressObject[] | undefined} field */
function addressText(field) {
  if (Array.isArray(field)) return field.map(a => a.text).filter(Boolean).join(', ');
  return field?.text || '';
}

// Gemeinsame Abhängigkeiten aus main.js — gesetzt durch init()
let SECRETS_LOCKED_MESSAGE, addLogEntry, extractListUnsubscribe, getAccountById, getCachedAccounts, getMainWindow, learnContactsFromEmails, runRulesOnFetchedEmails, showNotification, store, withOwnInvitationReply;

function init(ctx) {
  ({ SECRETS_LOCKED_MESSAGE, addLogEntry, extractListUnsubscribe, getAccountById, getCachedAccounts, getMainWindow, learnContactsFromEmails, runRulesOnFetchedEmails, showNotification, store, withOwnInvitationReply } = ctx);
}

// v2.0.0 / v9.0: IMAP über ImapFlow (lib/imapClient.js). Verschlüsselung nach
// security.imapTransportSecurity — ohne TLS-Port ist STARTTLS Pflicht
// (Klartext nur zu localhost).
function imapSettingsForAccount(account) {
  if (!account?.imap?.host) throw new Error('Für dieses Konto ist kein IMAP-Server eingerichtet');
  if (account._secretsLocked && !account.imap.password) throw new Error(SECRETS_LOCKED_MESSAGE);
  return {
    host: account.imap.host,
    port: account.imap.port,
    tls: account.imap.tls,
    allowInsecureTLS: account.allowInsecureTLS,
    user: account.imap.username,
    pass: account.imap.password
  };
}

// ── IMAP-Verbindungspool ─────────────────────────────────────────────────────
// Eine ruhende Verbindung pro Konto (5 Min.) spart Verbindungsaufbau, TLS und
// Login (typisch 1–3s) bei jedem Abruf. Details in lib/imapClient.js.
const imapPool = imapClient.createImapPool({ log: (msg) => console.log(msg) });
app.on('before-quit', () => imapPool.closeAll());

// fn(client) in einer IMAP-Sitzung des Kontos ausführen.
// options.pooled (Standard true): Pool-Verbindung, sonst eine eigene.
// options.timeoutMs: Gesamtbudget inkl. Verbindungsaufbau.
async function withImapAccount(account, fn, options = {}) {
  return imapClient.runImapSession(
    { pool: imapPool, key: account.id, settings: imapSettingsForAccount(account) },
    fn,
    options
  );
}

// Listeneintrag für den Renderer (Felder wie vor v9.0)
function imapListEntry(msg) {
  const { cc, flagged, ...entry } = imapClient.summarizeMessage(msg);
  return { ...entry, preview: '' };
}

// v6.13.1: Gesendete Mail als Kopie in den IMAP-Gesendet-Ordner schreiben.
//
// Lag vorher inline in smtp:sendForAccount — mit zwei Fehlern, die vor allem
// Weiterleitungen trafen, weil nur die die Originalanhänge mitschleppen:
//   1. ein fixes 15s-Timeout über Connect + Login + LIST + APPEND. Eine
//      Antwort ist ein paar KB und durch, bevor der Timer läuft; eine
//      Weiterleitung mit 3 MB Anhang lief regelmässig hinein.
//   2. `newline: 'unix'` — RFC 3501 verlangt CRLF im APPEND-Literal; strenge
//      Server (Exchange, Cyrus) quittieren LF-Zeilenenden mit BAD.
// Beides scheiterte lautlos (nur console.error), darum landet ein Fehlschlag
// jetzt auch im Logbuch.
async function saveToSentFolder(account, mailOptions, context = '', messageId = null) {
  try {
    if (!account?.imap?.host) return; // Konto ohne IMAP — nichts zu tun

    const streamTransport = nodemailer.createTransport({ streamTransport: true, newline: 'windows', disableFileAccess: true, disableUrlAccess: true });
    // Message-ID der tatsächlich versendeten Mail übernehmen. Ohne das erzeugt
    // dieser zweite Build eine neue — die Kopie im Gesendet-Ordner gehörte dann
    // aus Sicht jedes Clients zu einer anderen Nachricht als die zugestellte,
    // und Threading/Undo/Snooze (Suche per Message-ID) griffen ins Leere.
    const info = await streamTransport.sendMail(messageId ? { ...mailOptions, messageId } : mailOptions);
    const chunks = [];
    // streamTransport ohne buffer:true liefert immer einen Stream
    const stream = /** @type {import('stream').Readable} */ (info.message);
    await new Promise((resolve, reject) => {
      stream.on('data', c => chunks.push(c));
      stream.on('end', resolve);
      stream.on('error', reject);
    });
    // Einzelne LF im Body (der Editor liefert Unix-Umbrüche) auf CRLF ziehen —
    // `newline: 'windows'` deckt nur die Struktur ab, nicht den Nutztext.
    const rawMessage = Buffer.from(
      Buffer.concat(chunks).toString('latin1').replace(/\r?\n/g, '\r\n'),
      'latin1'
    );

    // Timeout mit der Nachrichtengrösse skalieren: 30s Grundbudget für
    // Connect/Login/LIST, plus 20s pro MB Upload, gedeckelt bei 5 Minuten.
    const megabytes = rawMessage.length / (1024 * 1024);
    const timeoutMs = Math.min(300_000, 30_000 + Math.ceil(megabytes) * 20_000);

    await withImapAccount(account, async (client) => {
      const sentFolder = imapClient.findSentFolder(await client.list());
      if (!sentFolder) throw new Error('Kein Gesendet-Ordner auf dem Server gefunden');
      // Ohne Datum stempelt der Server die aktuelle Zeit — für soeben
      // gesendete Mails genau richtig.
      await client.append(sentFolder, rawMessage, ['\\Seen']);
    }, {
      // Eigene Verbindung: ein grosser Upload soll den Pool nicht blockieren
      pooled: false,
      timeoutMs,
      timeoutMessage: `IMAP-APPEND-Timeout nach ${Math.round(timeoutMs / 1000)}s (${megabytes.toFixed(1)} MB)`
    });
  } catch (err) {
    const message = imapClient.imapErrorMessage(err);
    console.error('[Sent] Kopie im Gesendet-Ordner fehlgeschlagen:', message);
    addLogEntry('error', 'Mail gesendet, aber nicht im Gesendet-Ordner gespeichert',
      `${context ? context + ' — ' : ''}${message}`);
  }
}

// === IMAP OPERATIONS ===

// v9.0: Beim Bearbeiten eines Kontos schickt das Formular ein leeres Passwort
// (der Renderer kennt es nicht) — dann das gespeicherte verwenden.
const storedAccountPart = (accountId, part) => (accountId ? getAccountById(accountId)?.[part] : undefined);

ipcMain.handle('imap:test', async (event, settings) => {
  let client;
  try {
    client = await imapClient.openImap({
      host: settings.host,
      port: settings.port,
      tls: settings.tls,
      allowInsecureTLS: settings.allowInsecureTLS,
      user: settings.username,
      pass: security.resolveTestPassword(settings, storedAccountPart(settings.accountId, 'imap'))
    }, { connectionTimeout: 15_000, greetingTimeout: 10_000 });
    return { success: true, message: 'Verbindung erfolgreich!' };
  } catch (error) {
    return { success: false, error: imapClient.imapErrorMessage(error) };
  } finally {
    imapClient.logoutQuietly(client);
  }
});

// Neue ungelesene Mails melden (einzeln oder gebündelt)
function notifyNewImapMail(accountId, emails, unreadCount) {
  const previousUnread = store.get(`unreadCount_${accountId}`, 0);
  const settings = store.get('appSettings', {});
  if (settings.notificationsEnabled !== false && unreadCount > previousUnread) {
    const newCount = unreadCount - previousUnread;
    const newEmails = emails.filter(e => !e.seen).slice(0, newCount);
    const focusApp = () => { if (getMainWindow()) { getMainWindow().show(); getMainWindow().focus(); } };

    if (newCount > 5) {
      // Gebündelte Benachrichtigung
      showNotification(
        `${newCount} neue E-Mails`,
        newEmails.slice(0, 3).map(e => `• ${e.fromName}: ${e.subject}`).join('\n') +
          (newCount > 3 ? `\n• … und ${newCount - 3} weitere` : ''),
        focusApp
      );
    } else {
      // Einzelne Benachrichtigung pro Mail
      for (const email of newEmails) {
        showNotification(
          `Neue E-Mail von ${email.fromName}`,
          email.subject,
          () => {
            focusApp();
            getMainWindow().webContents.send('email:open', { accountId, uid: email.uid });
          }
        );
      }
    }
  }

  // Nur bei Änderung schreiben — store.set schreibt die komplette
  // verschlüsselte Config synchron, und das hier läuft bei jedem Poll.
  if (unreadCount !== previousUnread) {
    store.set(`unreadCount_${accountId}`, unreadCount);
  }
}

// Fetch emails for specific account (v1.10.0: OAuth2 support)
// v2.3.1: limit 0 = alle Mails
ipcMain.handle('imap:fetchEmailsForAccount', async (event, accountId, options = {}) => {
  const account = getAccountById(accountId);
  if (!account) {
    return { success: false, error: 'Konto nicht gefunden' };
  }

  const { folder = 'INBOX', limit = 0, offset = 0 } = options;

  try {
    return await withImapAccount(account, (client) => imapClient.withMailbox(client, folder, async (mailbox) => {
      // Erst die UID-Liste holen (nur Zahlen, billig), dann Envelope und
      // Struktur nur für die angefragte Seite.
      const allUids = mailbox.exists ? ((await client.search({ all: true }, { uid: true })) || []) : [];
      allUids.sort((a, b) => b - a); // neueste zuerst (höhere UID = neuer)
      const totalCount = allUids.length;
      const pageUids = limit > 0 ? allUids.slice(offset, offset + limit) : allUids.slice(offset);

      let messages = [];
      if (pageUids.length > 0) {
        const range = pageUids.length === totalCount ? '1:*' : pageUids;
        messages = await client.fetchAll(range, imapClient.LIST_FETCH_QUERY, { uid: true });
        messages.sort((a, b) => b.uid - a.uid);
      }

      const emails = messages.map(imapListEntry);
      const unreadCount = emails.filter(e => !e.seen).length;
      notifyNewImapMail(accountId, emails, unreadCount);

      // v6.9.0: Absender fürs Adress-Autocomplete merken
      learnContactsFromEmails(emails);

      // v6.6.0: Mail-Regeln auf neue Mails anwenden (markRead/move/delete/snooze).
      // Verschobene/gelöschte Mails werden aus emails entfernt — der Renderer
      // sieht sie also gar nicht erst.
      const filtered = await runRulesOnFetchedEmails(account, folder, emails, 'imap', client);

      return {
        success: true,
        emails: filtered,
        unreadCount,
        total: totalCount,
        hasMore: limit > 0 ? (offset + limit < totalCount) : false
      };
    }));
  } catch (error) {
    console.error('IMAP Fehler:', error);
    return { success: false, error: imapClient.imapErrorMessage(error) };
  }
});

// Fetch single email for specific account
// v1.10.0: OAuth2 support for single email fetch
ipcMain.handle('imap:fetchEmailForAccount', async (event, accountId, uid, folder = 'INBOX') => {
  const account = getAccountById(accountId);
  if (!account) return { success: false, error: 'Konto nicht gefunden' };

  try {
    const messageUid = imapClient.toUid(uid);
    // v8.3.1: ImapFlow lädt die Quelle per BODY.PEEK[] — das Öffnen darf die
    // Mail NICHT als gelesen markieren; das entscheidet allein die
    // Einstellung «Als gelesen markieren» im Renderer.
    const message = await withImapAccount(account, (client) => imapClient.withMailbox(client, folder, () =>
      client.fetchOne(String(messageUid), { uid: true, flags: true, source: true }, { uid: true })
    ));
    if (!message || !message.source) return { success: false, error: 'E-Mail nicht gefunden' };

    const parsed = await simpleParser(message.source);
    const seenFlag = imapClient.hasFlag(message, '\\Seen');

    // v7.2.0: Kalenderteile haben oft keinen Dateinamen — normalizeAttachments
    // vergibt einen und markiert sie, damit der Renderer sie als Einladung zeigt.
    const attachments = normalizeAttachments(parsed.attachments.map(att => ({
      filename: att.filename,
      contentType: att.contentType,
      size: att.size,
      content: att.content.toString('base64')
    })));

    return {
      success: true,
      email: {
        uid,
        subject: parsed.subject || '(Kein Betreff)',
        from: parsed.from?.text || 'Unbekannt',
        to: addressText(parsed.to),
        cc: addressText(parsed.cc),
        // v6.11.0: für Undo/Snooze (Suche per Message-ID)
        messageId: parsed.messageId || null,
        date: parsed.date || new Date(),
        html: parsed.html || null,
        text: parsed.text || '',
        seen: seenFlag,
        listUnsubscribe: extractListUnsubscribe(parsed),
        attachments,
        // v7.2.0: Meeting-Einladung (text/calendar) ausgewertet mitliefern
        // v8.1: inkl. eigener, bereits gesendeter Antwort (myResponse)
        invitation: withOwnInvitationReply(accountId, extractInvitation(attachments, parsed))
      }
    };
  } catch (error) {
    console.error('IMAP Fehler:', error);
    return { success: false, error: imapClient.imapErrorMessage(error) };
  }
});

// v9.0: Legacy-Kanäle imap:fetchEmails/imap:fetchEmail entfernt (ungenutzt).

// ============ NEW v1.8.0 IMAP OPERATIONS ============

// Endgültig löschen
// v9.0: UID EXPUNGE (UIDPLUS) — entfernt nur diese Mail. Vorher räumte ein
// nacktes EXPUNGE alles ab, was irgendein Client mit \Deleted markiert hatte.
ipcMain.handle('imap:deleteEmail', async (event, accountId, uid, folder = 'INBOX') => {
  const account = getAccountById(accountId);
  if (!account) {
    return { success: false, error: 'Konto nicht gefunden' };
  }

  try {
    const messageUid = imapClient.toUid(uid);
    // 15s max — hängende Server dürfen die UI nicht einfrieren
    await withImapAccount(account, (client) => imapClient.withMailbox(client, folder, () =>
      client.messageDelete(String(messageUid), { uid: true })
    ), { timeoutMs: 15_000, timeoutMessage: 'IMAP-Löschen: Timeout nach 15s' });
    return { success: true, message: 'E-Mail gelöscht' };
  } catch (error) {
    console.error('IMAP Delete Fehler:', error);
    return { success: false, error: imapClient.imapErrorMessage(error) };
  }
});

// Mark email as read/unread
ipcMain.handle('imap:markAsRead', async (event, accountId, uid, isRead = true, folder = 'INBOX') => {
  const account = getAccountById(accountId);
  if (!account) {
    return { success: false, error: 'Konto nicht gefunden' };
  }

  try {
    const messageUid = imapClient.toUid(uid);
    await withImapAccount(account, (client) => imapClient.withMailbox(client, folder, () => (isRead
      ? client.messageFlagsAdd(String(messageUid), ['\\Seen'], { uid: true })
      : client.messageFlagsRemove(String(messageUid), ['\\Seen'], { uid: true }))
    ), { timeoutMs: 20_000, timeoutMessage: 'IMAP: Timeout nach 20s' });
    return { success: true, message: isRead ? 'Als gelesen markiert' : 'Als ungelesen markiert' };
  } catch (error) {
    console.error('IMAP Mark Fehler:', error);
    return { success: false, error: imapClient.imapErrorMessage(error) };
  }
});

// Mail in einen Ordner verschieben (Ziel wird bei Bedarf angelegt).
// v9.0: MOVE, wo der Server es kann; sonst COPY + UID EXPUNGE nur dieser Mail.
ipcMain.handle('imap:moveEmail', async (event, accountId, uid, sourceFolder, destFolder) => {
  const account = getAccountById(accountId);
  if (!account) {
    return { success: false, error: 'Konto nicht gefunden' };
  }
  if (typeof destFolder !== 'string' || !destFolder.trim()) {
    return { success: false, error: 'Kein Zielordner angegeben' };
  }

  try {
    const messageUid = imapClient.toUid(uid);
    await withImapAccount(account, async (client) => {
      try { await client.mailboxCreate(destFolder); } catch (_) { /* existiert schon */ }
      await imapClient.withMailbox(client, sourceFolder, async () => {
        const moved = await client.messageMove(String(messageUid), destFolder, { uid: true });
        if (!moved) throw new Error('E-Mail nicht gefunden');
      });
    }, { timeoutMs: 30_000, timeoutMessage: 'IMAP-Verschieben: Timeout nach 30s' });
    return { success: true, message: 'E-Mail verschoben' };
  } catch (error) {
    console.error('IMAP Move Fehler:', error);
    return { success: false, error: imapClient.imapErrorMessage(error) };
  }
});

// ── v6.10.0: Papierkorb & Archiv (Outlook-Semantik) ─────────────────────────
// Löschen verschiebt in den Papierkorb statt endgültig zu expungen; Archivieren
// verschiebt in den Archiv-Ordner. Spezialordner werden bevorzugt über
// SPECIAL-USE-Attribute (RFC 6154) erkannt, sonst über übliche Namen
// (imapClient.findSpecialFolder), und bei Bedarf angelegt.
async function moveToSpecialImapFolder(accountId, uid, folder, kind) {
  const account = getAccountById(accountId);
  if (!account) return { success: false, error: 'Konto nicht gefunden' };

  const label = kind === 'trash' ? 'Papierkorb' : 'Archiv';
  try {
    const messageUid = imapClient.toUid(uid);
    return await withImapAccount(account, async (client) => {
      let dest = imapClient.findSpecialFolder(await client.list(), kind);
      if (!dest) {
        // ImapFlow setzt das Namespace-Präfix selbst — Server, die alle
        // Ordner unter INBOX führen (Dovecot), bekommen «INBOX.Trash».
        const base = kind === 'trash' ? 'Trash' : 'Archive';
        try {
          dest = (await client.mailboxCreate(base))?.path || base;
        } catch (_) {
          dest = base;
        }
      }
      if (dest === folder) {
        return { success: false, error: 'E-Mail ist bereits in diesem Ordner' };
      }
      await imapClient.withMailbox(client, folder, async () => {
        const moved = await client.messageMove(String(messageUid), dest, { uid: true });
        if (!moved) throw new Error('E-Mail nicht gefunden');
      });
      return { success: true, destFolder: dest };
    }, { timeoutMs: 20_000, timeoutMessage: `IMAP-${label}-Vorgang: Timeout nach 20s` });
  } catch (error) {
    console.error(`IMAP ${kind} Fehler:`, error);
    return { success: false, error: imapClient.imapErrorMessage(error) };
  }
}

// v6.11.0: Undo für Papierkorb/Archiv — IMAP vergibt beim Verschieben eine
// neue UID, darum wird die Mail per Message-ID-Header im Zielordner gesucht
// und zurückverschoben.
ipcMain.handle('imap:findAndMove', async (event, accountId, fromFolder, toFolder, messageId) => {
  const account = getAccountById(accountId);
  if (!account) return { success: false, error: 'Konto nicht gefunden' };
  if (typeof messageId !== 'string' || !messageId.trim()) {
    return { success: false, error: 'Keine Message-ID — Rückgängig nicht möglich' };
  }

  try {
    return await withImapAccount(account, (client) => imapClient.withMailbox(client, fromFolder, async () => {
      const found = (await client.search({ header: { 'message-id': messageId.trim() } }, { uid: true })) || [];
      if (found.length === 0) {
        return { success: false, error: 'E-Mail im Zielordner nicht gefunden' };
      }
      // Bei Duplikaten die zuletzt eingegangene Kopie nehmen
      await client.messageMove(String(Math.max(...found)), toFolder, { uid: true });
      return { success: true };
    }), { timeoutMs: 20_000, timeoutMessage: 'Rückgängig: Timeout nach 20s' });
  } catch (error) {
    console.error('IMAP findAndMove Fehler:', error);
    return { success: false, error: imapClient.imapErrorMessage(error) };
  }
});

ipcMain.handle('imap:trashEmail', async (event, accountId, uid, folder = 'INBOX') => {
  return moveToSpecialImapFolder(accountId, uid, folder, 'trash');
});

ipcMain.handle('imap:archiveEmail', async (event, accountId, uid, folder = 'INBOX') => {
  return moveToSpecialImapFolder(accountId, uid, folder, 'archive');
});

// List folders for account
// v9.0: LIST über ImapFlow → Baum { name, path, type, specialUse, delimiter, children }
ipcMain.handle('imap:listFolders', async (event, accountId) => {
  const account = getAccountById(accountId);
  if (!account) return { success: false, error: 'Konto nicht gefunden' };

  try {
    const list = await withImapAccount(account, (client) => client.list());
    // v6.10.0: SPECIAL-USE-Attribute (RFC 6154) haben Vorrang vor Namensraten —
    // der Renderer stützt die Papierkorb-Semantik nur auf specialUse bzw.
    // exakte Namen, nie auf Substrings (siehe imapClient.buildFolderTree).
    return { success: true, folders: imapClient.buildFolderTree(list) };
  } catch (error) {
    console.error('IMAP Folders Fehler:', error);
    return { success: false, error: imapClient.imapErrorMessage(error) };
  }
});

// ── Folder management (create / rename / delete) ─────────────────────────────

function validFolderName(name) {
  return typeof name === 'string' && name.trim().length > 0 && name.length <= 500;
}

ipcMain.handle('imap:createFolder', async (event, accountId, folderName) => {
  const account = getAccountById(accountId);
  if (!account) return { success: false, error: 'Konto nicht gefunden' };
  if (!validFolderName(folderName)) return { success: false, error: 'Ungültiger Ordnername' };
  try {
    await withImapAccount(account, (client) => client.mailboxCreate(folderName.trim()));
    return { success: true };
  } catch (e) {
    console.error('[IMAP] createFolder:', e.message);
    return { success: false, error: imapClient.imapErrorMessage(e) };
  }
});

// Umbenennen: der Renderer schickt nur den neuen Namen — der Ordner bleibt
// dabei, wo er ist (vorher landete «Kunden/Alt» → «Neu» auf oberster Ebene).
ipcMain.handle('imap:renameFolder', async (event, accountId, oldName, newName) => {
  const account = getAccountById(accountId);
  if (!account) return { success: false, error: 'Konto nicht gefunden' };
  if (!validFolderName(oldName) || !validFolderName(newName)) return { success: false, error: 'Ungültiger Ordnername' };
  try {
    await withImapAccount(account, async (client) => {
      const entry = (await client.list()).find((f) => f.path === oldName);
      const leaf = newName.trim();
      const target = entry?.parentPath && !leaf.includes(entry.delimiter)
        ? `${entry.parentPath}${entry.delimiter}${leaf}`
        : leaf;
      await client.mailboxRename(oldName, target);
    });
    return { success: true };
  } catch (e) {
    console.error('[IMAP] renameFolder:', e.message);
    return { success: false, error: imapClient.imapErrorMessage(e) };
  }
});

ipcMain.handle('imap:deleteFolder', async (event, accountId, folderName) => {
  const account = getAccountById(accountId);
  if (!account) return { success: false, error: 'Konto nicht gefunden' };
  if (!validFolderName(folderName)) return { success: false, error: 'Ungültiger Ordnername' };
  if (folderName.toUpperCase() === 'INBOX') return { success: false, error: 'Der Posteingang kann nicht gelöscht werden' };
  try {
    await withImapAccount(account, (client) => client.mailboxDelete(folderName));
    return { success: true };
  } catch (e) {
    console.error('[IMAP] deleteFolder:', e.message);
    return { success: false, error: imapClient.imapErrorMessage(e) };
  }
});

// Fetch emails from specific folder
// v2.3.1: limit 0 = alle Mails
// v9.0: sortiert weiter nach Eingangsdatum (in Archivordnern weicht die
// UID-Reihenfolge davon ab), lädt aber nur noch für die angefragte Seite
// Envelope und Struktur — vorher die Header des ganzen Ordners.
ipcMain.handle('imap:fetchEmailsFromFolder', async (event, accountId, folder, options = {}) => {
  const account = getAccountById(accountId);
  if (!account) {
    return { success: false, error: 'Konto nicht gefunden' };
  }

  const { limit = 0, offset = 0 } = options;

  try {
    return await withImapAccount(account, async (client) => {
      let lock;
      try {
        lock = await imapClient.lockMailbox(client, folder);
      } catch (err) {
        if (imapClient.isConnectionError(err)) throw err;
        return { success: false, error: `Ordner "${folder}" konnte nicht geöffnet werden` };
      }
      try {
        if (!client.mailbox?.exists) {
          return { success: true, emails: [], folder, total: 0, hasMore: false };
        }
        const dated = await client.fetchAll('1:*', { uid: true, internalDate: true });
        dated.sort((a, b) => new Date(b.internalDate || 0).getTime() - new Date(a.internalDate || 0).getTime());
        const page = limit > 0 ? dated.slice(offset, offset + limit) : dated.slice(offset);

        let messages = [];
        if (page.length > 0) {
          const range = page.length === dated.length ? '1:*' : page.map((m) => m.uid);
          messages = await client.fetchAll(range, imapClient.LIST_FETCH_QUERY, { uid: true });
          const order = new Map(page.map((m, i) => [m.uid, i]));
          messages.sort((a, b) => order.get(a.uid) - order.get(b.uid));
        }

        const emails = messages.map((msg) => {
          const entry = imapListEntry(msg);
          // v6.14.0: Singular bleibt für ältere Cache-Einträge erhalten
          return { ...entry, hasAttachment: entry.hasAttachments };
        });

        return {
          success: true,
          emails,
          folder,
          total: dated.length,
          hasMore: limit > 0 ? (offset + limit < dated.length) : false
        };
      } finally {
        lock.release();
      }
    });
  } catch (error) {
    console.error('IMAP Fetch Folder Fehler:', error);
    return { success: false, error: imapClient.imapErrorMessage(error) };
  }
});



// ============ GLOBAL SEARCH (v1.13.0) ============
// Search emails across all accounts and folders with advanced filters

ipcMain.handle('search:globalSearch', async (event, searchParams) => {
  const {
    query,
    accountIds = [], // Empty = all accounts
    folders = [],    // Empty = all folders
    filters = {}     // Advanced filters
  } = searchParams;

  if (!query || query.trim().length < 2) {
    return { success: false, error: 'Suchbegriff muss mindestens 2 Zeichen haben' };
  }

  const accounts = getCachedAccounts();
  const searchableAccounts = accountIds.length > 0 
    ? accounts.filter(a => accountIds.includes(a.id))
    : accounts;

  if (searchableAccounts.length === 0) {
    return { success: false, error: 'Keine Konten zum Durchsuchen gefunden' };
  }

  const searchTerm = query.toLowerCase().trim();
  const searchQuery = imapClient.buildSearchQuery(searchTerm, filters);

  // Perf: alle Konten parallel (eine eigene IMAP-Verbindung pro Konto)
  const accountResults = await Promise.all(searchableAccounts.map(async (account) => {
    const accountEmails = [];
    if (!account?.imap?.host) return accountEmails; // Microsoft-Konten: keine IMAP-Suche
    try {
      await withImapAccount(account, async (client) => {
        let foldersToSearch = folders.length > 0 ? folders : ['INBOX'];
        if (folders.length === 0 || folders.includes('*')) {
          try {
            foldersToSearch = imapClient.folderPaths(await client.list());
          } catch (e) {
            if (imapClient.isConnectionError(e)) throw e;
            foldersToSearch = ['INBOX'];
          }
        }

        for (const folder of foldersToSearch) {
          try {
            await imapClient.withMailbox(client, folder, async (mailbox) => {
              if (!mailbox?.exists) return;
              const uids = (await client.search(searchQuery, { uid: true })) || [];
              if (uids.length === 0) return;
              // Nur die neuesten 100 Treffer laden (vorher: alle Treffer
              // komplett, inkl. Anhängen). Für die Textsuche reichen die
              // ersten 512 KB der Mail; Anhänge zeigt die BODYSTRUCTURE.
              const newest = uids.sort((a, b) => a - b).slice(-100);
              const messages = await client.fetchAll(newest, GLOBAL_SEARCH_FETCH_QUERY, { uid: true });

              const parsed = await Promise.all(messages.map(async (message) => {
                try {
                  return { message, parsed: await simpleParser(message.source || Buffer.alloc(0)) };
                } catch (e) {
                  return null;
                }
              }));

              for (const entry of parsed) {
                if (!entry) continue;
                const { message, parsed: p } = entry;
                const hasAttachments = imapClient.hasAttachmentPart(message.bodyStructure);
                if (!matchesFilters(p, { hasAttachments }, filters, searchTerm)) continue;
                accountEmails.push({
                  uid: message.uid,
                  accountId: account.id,
                  accountName: account.name,
                  folder,
                  subject: p.subject || '(Kein Betreff)',
                  from: p.from?.text || 'Unbekannt',
                  fromName: p.from?.value?.[0]?.name || p.from?.text?.split('<')[0]?.trim() || 'Unbekannt',
                  fromEmail: p.from?.value?.[0]?.address || '',
                  to: addressText(p.to),
                  date: p.date || message.internalDate || new Date(),
                  seen: imapClient.hasFlag(message, '\\Seen'),
                  flagged: imapClient.hasFlag(message, '\\Flagged'),
                  hasAttachments,
                  preview: p.text ? p.text.substring(0, 200).replace(/\n/g, ' ') + '...' : '',
                  matchedIn: getMatchedFields(p, searchTerm)
                });
              }
            });
          } catch (folderErr) {
            if (imapClient.isConnectionError(folderErr)) throw folderErr;
            console.log(`Could not search folder ${folder}:`, imapClient.imapErrorMessage(folderErr));
          }
        }
      }, { pooled: false });
    } catch (accountErr) {
      console.error(`Search error for account ${account.name}:`, imapClient.imapErrorMessage(accountErr));
    }
    return accountEmails;
  }));

  const results = accountResults.flat();

  // Sort results by date (newest first)
  results.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

  return {
    success: true,
    results: results.slice(0, 200), // Limit total results
    totalFound: results.length,
    searchedAccounts: searchableAccounts.length,
    query: searchTerm
  };
});

const GLOBAL_SEARCH_FETCH_QUERY = Object.freeze({
  uid: true, flags: true, internalDate: true, bodyStructure: true,
  source: { maxLength: 512 * 1024 }
});

// Helper: Check if email matches filters (in-memory filtering)
// meta.hasAttachments kommt aus der BODYSTRUCTURE (der Quelltext ist gekürzt).
function matchesFilters(parsed, meta, filters, searchTerm) {
  if (filters.hasAttachments === true && !meta.hasAttachments) {
    return false;
  }

  // Additional text matching for better precision
  const subject = (parsed.subject || '').toLowerCase();
  const from = (parsed.from?.text || '').toLowerCase();
  const to = addressText(parsed.to).toLowerCase();
  const body = (parsed.text || '').toLowerCase();
  const html = (parsed.html || '').toLowerCase();
  
  // Must match at least one field
  const matchesText = 
    subject.includes(searchTerm) ||
    from.includes(searchTerm) ||
    to.includes(searchTerm) ||
    body.includes(searchTerm) ||
    html.includes(searchTerm);
  
  return matchesText;
}

// Helper: Get which fields matched the search term
function getMatchedFields(parsed, searchTerm) {
  const matched = [];
  
  if ((parsed.subject || '').toLowerCase().includes(searchTerm)) {
    matched.push('subject');
  }
  if ((parsed.from?.text || '').toLowerCase().includes(searchTerm)) {
    matched.push('from');
  }
  if (addressText(parsed.to).toLowerCase().includes(searchTerm)) {
    matched.push('to');
  }
  if ((parsed.text || '').toLowerCase().includes(searchTerm) ||
      (parsed.html || '').toLowerCase().includes(searchTerm)) {
    matched.push('body');
  }
  
  return matched;
}

module.exports = { init, imapPool, withImapAccount, saveToSentFolder, storedAccountPart };
