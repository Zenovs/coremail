'use strict';

// Microsoft Exchange / Microsoft 365 über die Graph-API (v2.9.0): Anmeldung
// per MSAL (Token-Cache im Schlüsselbund), Mails, Ordner, Senden,
// Papierkorb/Archiv und Meeting-Einladungen.

const { ipcMain, shell } = require('electron');
const security = require('../lib/security');
const { extractInvitation, normalizeAttachments } = require('../lib/pure');

// Gemeinsame Abhängigkeiten aus main.js — gesetzt durch init()
let getAccountById, learnContactsFromEmails, learnContactsFromSend, runRulesOnFetchedEmails, secretBox, store;

function init(ctx) {
  ({ getAccountById, learnContactsFromEmails, learnContactsFromSend, runRulesOnFetchedEmails, secretBox, store } = ctx);
}

// ============================================================
// MICROSOFT EXCHANGE / MICROSOFT 365 via Graph API (v2.9.0)
// ============================================================

const msalInstances = {}; // clientId → PublicClientApplication

const MS_GRAPH_SCOPES = [
  'https://graph.microsoft.com/Mail.ReadWrite',
  'https://graph.microsoft.com/Mail.Send',
  'https://graph.microsoft.com/User.Read',
  'https://graph.microsoft.com/Calendars.ReadWrite',
  'offline_access'
];

const GRAPH_FOLDER_MAP = {
  'INBOX': 'inbox',
  'Sent': 'sentitems',
  'Drafts': 'drafts',
  'Deleted': 'deleteditems',
  'Trash': 'deleteditems',
  'Junk': 'junkemail',
  'Spam': 'junkemail',
  'Archive': 'archive'
};

function getMsalApp(clientId, tenantId) {
  const instanceKey = tenantId ? `${clientId}_${tenantId}` : clientId;
  if (!msalInstances[instanceKey]) {
    const msal = require('@azure/msal-node');
    const authority = tenantId
      ? `https://login.microsoftonline.com/${tenantId}`
      : 'https://login.microsoftonline.com/common';
    msalInstances[instanceKey] = new msal.PublicClientApplication({
      auth: { clientId, authority },
      system: {
        loggerOptions: {
          loggerCallback: () => {},
          piiLoggingEnabled: false,
          logLevel: 3
        }
      }
    });
  }
  return msalInstances[instanceKey];
}

// v6.8.1: In-Memory-Token-Cache — vorher liefen deserialize + acquireTokenSilent
// + ein synchroner verschlüsselter store.set bei JEDEM Graph-Request (jedes
// Mail-Öffnen, jeder Poll). Der Token ist ~1h gültig; solange er frisch ist,
// braucht es weder MSAL noch Disk.
const graphTokenCache = new Map();      // accountId → { token, expiresOn(ms) }
const msalCacheLoaded = new Set();      // accountId — Disk-Cache nur einmal laden
const msalCacheLastWritten = new Map(); // accountId → zuletzt geschriebener Serialize-String

function invalidateGraphTokenCache(accountId) {
  graphTokenCache.delete(accountId);
  msalCacheLoaded.delete(accountId);
  msalCacheLastWritten.delete(accountId);
}

async function getGraphAccessToken(accountId) {
  const mem = graphTokenCache.get(accountId);
  if (mem && mem.expiresOn - Date.now() > 5 * 60 * 1000) {
    return mem.token;
  }

  const account = getAccountById(accountId);
  if (!account || account.type !== 'microsoft') throw new Error('Kein Microsoft-Konto');

  const clientId = account.microsoft.clientId;
  const tenantId = account.microsoft.tenantId || null;
  const pca = getMsalApp(clientId, tenantId);

  // Restore token cache from store (einmal pro Session/Invalidierung)
  const cacheKey = `msalCache_${accountId}`;
  if (!msalCacheLoaded.has(accountId)) {
    const cachedData = secretBox.open(store.get(cacheKey, '')).value;
    if (cachedData) {
      pca.getTokenCache().deserialize(cachedData);
      msalCacheLastWritten.set(accountId, cachedData);
    }
    msalCacheLoaded.add(accountId);
  }

  const msalAccounts = await pca.getTokenCache().getAllAccounts();
  if (msalAccounts.length === 0) {
    invalidateGraphTokenCache(accountId);
    throw new Error('TOKEN_EXPIRED');
  }

  // When multiple M365 accounts share the same clientId, the MSAL instance cache
  // accumulates all their tokens. Pick the account matching this CoreMail account's
  // email to avoid always fetching mail for the first account in the cache.
  const accountEmail = (account.microsoft?.email || account.email || '').toLowerCase();
  const msalAccount = accountEmail
    ? (msalAccounts.find(a => (a.username || '').toLowerCase() === accountEmail) || msalAccounts[0])
    : msalAccounts[0];

  try {
    const result = await pca.acquireTokenSilent({
      scopes: MS_GRAPH_SCOPES,
      account: msalAccount
    });
    graphTokenCache.set(accountId, {
      token: result.accessToken,
      expiresOn: result.expiresOn ? new Date(result.expiresOn).getTime() : Date.now() + 30 * 60 * 1000
    });
    // Nur auf Disk schreiben, wenn sich der MSAL-Cache tatsächlich geändert
    // hat (z.B. Refresh-Token rotiert) — sonst wäre es derselbe Blob.
    const serialized = pca.getTokenCache().serialize();
    if (serialized !== msalCacheLastWritten.get(accountId)) {
      store.set(cacheKey, secretBox.seal(serialized));
      msalCacheLastWritten.set(accountId, serialized);
    }
    return result.accessToken;
  } catch (err) {
    // Silent token failed: scope consent needed (AADSTS65001) or token truly expired
    // Surface as TOKEN_EXPIRED so the UI shows the re-login prompt
    console.log('[MSAL] Silent token failed:', err.message);
    invalidateGraphTokenCache(accountId);
    throw new Error('TOKEN_EXPIRED');
  }
}

// v9.0: IDs aus dem Renderer als einzelnes Pfadsegment kodieren — sonst
// erreichte ein «../» oder «?» beliebige Graph-Endpunkte im Token-Scope.
const gid = (value) => encodeURIComponent(String(value ?? ''));
const gint = (value, fallback, max) => Math.min(Math.max(parseInt(value, 10) || fallback, 0), max);

async function graphRequest(accountId, method, apiPath, body, extraHeaders = {}, _retryCount = 0) {
  const token = await getGraphAccessToken(accountId);

  const opts = {
    method,
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      ...extraHeaders
    }
  };
  if (body !== undefined) opts.body = JSON.stringify(body);

  const resp = await fetch(`https://graph.microsoft.com/v1.0${apiPath}`, opts);

  if (resp.status === 204 || resp.status === 202) return null; // No content

  // Retry on 429 (rate limit) or 503 (service unavailable), up to 3 times
  if ((resp.status === 429 || resp.status === 503) && _retryCount < 3) {
    const retryAfter = parseInt(resp.headers.get('Retry-After') || '0', 10);
    const backoff = retryAfter > 0 ? retryAfter * 1000 : Math.min(1000 * Math.pow(2, _retryCount), 16000);
    console.warn(`[Graph] ${resp.status} on ${apiPath} — retry ${_retryCount + 1}/3 after ${backoff}ms`);
    await new Promise(r => setTimeout(r, backoff));
    return graphRequest(accountId, method, apiPath, body, extraHeaders, _retryCount + 1);
  }

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`Graph ${resp.status}: ${errText.slice(0, 200)}`);
  }
  const text = await resp.text();
  if (!text) return null;
  return JSON.parse(text);
}

function normalizeGraphEmail(msg) {
  const fromName = msg.from?.emailAddress?.name || '';
  const fromAddr = msg.from?.emailAddress?.address || '';
  return {
    uid: msg.id,
    subject: msg.subject || '(Kein Betreff)',
    from: fromName ? `${fromName} <${fromAddr}>` : fromAddr,
    fromName,
    to: (msg.toRecipients || []).map(r => r.emailAddress?.address).filter(Boolean).join(', '),
    date: msg.receivedDateTime || new Date().toISOString(),
    seen: msg.isRead === true,
    hasAttachments: msg.hasAttachments === true,
    preview: msg.bodyPreview ? msg.bodyPreview.substring(0, 80).trim() : '',
    flags: msg.isRead ? ['\\Seen'] : []
  };
}

// --- IPC: Microsoft OAuth2 Login ---
ipcMain.handle('msauth:startLogin', async (event, { clientId }) => {
  try {
    const msal = require('@azure/msal-node');
    // Fresh instance for login (avoids stale cache issues)
    const pca = new msal.PublicClientApplication({
      auth: {
        clientId,
        authority: 'https://login.microsoftonline.com/common'
      }
    });

    const result = await pca.acquireTokenInteractive({
      scopes: MS_GRAPH_SCOPES,
      openBrowser: async (authUrl) => {
        await shell.openExternal(authUrl);
      },
      successTemplate: '<html><head><meta charset="utf-8"></head><body style="font-family:sans-serif;text-align:center;padding:40px;background:#0d1117;color:#e6edf3"><h2 style="color:#3fb950">✅ Anmeldung erfolgreich!</h2><p>Du kannst dieses Fenster schließen und zu CoreMail zurückkehren.</p></body></html>',
      errorTemplate: '<html><head><meta charset="utf-8"></head><body style="font-family:sans-serif;text-align:center;padding:40px;background:#0d1117;color:#e6edf3"><h2 style="color:#f85149">❌ Anmeldung fehlgeschlagen</h2><p>{error}</p></body></html>'
    });

    // Fetch display name and email via Graph
    const userResp = await fetch('https://graph.microsoft.com/v1.0/me?$select=displayName,mail,userPrincipalName', {
      headers: { 'Authorization': `Bearer ${result.accessToken}` }
    });
    /** @type {{ mail?: string, userPrincipalName?: string, displayName?: string }} */
    const userInfo = await userResp.json();
    const email = userInfo.mail || userInfo.userPrincipalName || result.account.username || '';
    const displayName = userInfo.displayName || email;

    // Temporary ID used until account is saved; caller replaces with final ID
    const tempId = `ms_${Date.now()}`;
    store.set(`msalCache_${tempId}`, secretBox.seal(pca.getTokenCache().serialize()));

    const tenantId = result.account?.tenantId || /** @type {{ tid?: string }} */ (result.idTokenClaims)?.tid || null;
    return { success: true, email, displayName, tempId, clientId, tenantId };
  } catch (error) {
    console.error('[MSAuth] Login error:', error.message);
    return { success: false, error: error.message };
  }
});

// --- IPC: Re-login (token refresh after expiry) ---
ipcMain.handle('msauth:relogin', async (event, accountId) => {
  try {
    const account = getAccountById(accountId);
    if (!account?.microsoft?.clientId) return { success: false, error: 'Kein Microsoft-Konto' };

    const msal = require('@azure/msal-node');
    const reloginTenantId = account.microsoft.tenantId || null;
    const reloginAuthority = reloginTenantId
      ? `https://login.microsoftonline.com/${reloginTenantId}`
      : 'https://login.microsoftonline.com/common';
    const pca = new msal.PublicClientApplication({
      auth: { clientId: account.microsoft.clientId, authority: reloginAuthority }
    });

    const result = await pca.acquireTokenInteractive({
      scopes: MS_GRAPH_SCOPES,
      openBrowser: async (authUrl) => { await shell.openExternal(authUrl); },
      successTemplate: '<html><head><meta charset="utf-8"></head><body style="font-family:sans-serif;text-align:center;padding:40px;background:#0d1117;color:#e6edf3"><h2 style="color:#3fb950">✅ Erneut angemeldet!</h2><p>Du kannst dieses Fenster schließen.</p></body></html>',
      errorTemplate: '<html><head><meta charset="utf-8"></head><body style="font-family:sans-serif;text-align:center;padding:40px;background:#0d1117;color:#e6edf3"><h2 style="color:#f85149">❌ Fehler</h2><p>{error}</p></body></html>'
    });

    store.set(`msalCache_${accountId}`, secretBox.seal(pca.getTokenCache().serialize()));
    const reloginInstanceKey = reloginTenantId ? `${account.microsoft.clientId}_${reloginTenantId}` : account.microsoft.clientId;
    msalInstances[reloginInstanceKey] = pca; // update cached instance
    invalidateGraphTokenCache(accountId); // frischen Cache beim nächsten Request laden
    return { success: true };
  } catch (error) {
    console.error('[MSAuth] Relogin error:', error.message);
    return { success: false, error: error.message };
  }
});

// --- IPC: Logout (clear tokens) ---
ipcMain.handle('msauth:logout', async (event, accountId) => {
  try {
    const account = getAccountById(accountId);
    if (account?.microsoft?.clientId) delete msalInstances[account.microsoft.clientId];
    store.delete(`msalCache_${accountId}`);
    invalidateGraphTokenCache(accountId);
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// --- IPC: Graph – Fetch emails from folder ---
ipcMain.handle('graph:fetchEmails', async (event, accountId, { folder = 'INBOX', limit = 50, skip = 0 } = {}) => {
  try {
    const graphFolder = GRAPH_FOLDER_MAP[folder] || folder;
    const select = 'id,subject,from,toRecipients,ccRecipients,receivedDateTime,isRead,hasAttachments,bodyPreview';
    const data = await graphRequest(
      accountId, 'GET',
      `/me/mailFolders/${gid(graphFolder)}/messages?$top=${gint(limit, 50, 1000)}&$skip=${gint(skip, 0, 1000000)}&$select=${select}&$orderby=receivedDateTime desc`
    );
    const emails = (data?.value || []).map(normalizeGraphEmail);
    // v6.9.0: Absender fürs Adress-Autocomplete merken
    learnContactsFromEmails(emails);
    // v6.6.0: Mail-Regeln auch auf Graph-Konten anwenden
    const account = getAccountById(accountId);
    const filtered = account
      ? await runRulesOnFetchedEmails(account, folder, emails, 'graph')
      : emails;
    return { success: true, emails: filtered, hasMore: !!(data?.['@odata.nextLink']), total: filtered.length };
  } catch (error) {
    console.error('[Graph] fetchEmails:', error.message);
    if (error.message === 'TOKEN_EXPIRED') return { success: false, error: 'TOKEN_EXPIRED', emails: [] };
    return { success: false, error: error.message, emails: [] };
  }
});

// ─── Graph: Meeting-Einladungen (v7.2.0) ────────────────────────────────────
// Exchange wandelt Einladungen in "eventMessage"-Objekte um und entfernt den
// text/calendar-Teil. Die Termindaten stehen am verknüpften Kalendereintrag,
// den Graph per $expand=event mitliefert.

const GRAPH_PARTSTAT = {
  accepted: 'ACCEPTED',
  declined: 'DECLINED',
  tentativelyAccepted: 'TENTATIVE',
  notResponded: 'NEEDS-ACTION',
  none: 'NEEDS-ACTION',
  organizer: 'ACCEPTED'
};

const GRAPH_MESSAGE_METHOD = {
  meetingRequest: 'REQUEST',
  meetingCancelled: 'CANCEL',
  meetingAccepted: 'REPLY',
  meetingTentativelyAccepted: 'REPLY',
  meetingDeclined: 'REPLY'
};

const GRAPH_WEEKDAYS = {
  monday: 'Montag', tuesday: 'Dienstag', wednesday: 'Mittwoch', thursday: 'Donnerstag',
  friday: 'Freitag', saturday: 'Samstag', sunday: 'Sonntag'
};

function describeGraphRecurrence(recurrence) {
  const pattern = recurrence?.pattern;
  if (!pattern) return null;
  const interval = pattern.interval || 1;
  const type = String(pattern.type || '').toLowerCase();
  let text;
  if (type === 'daily')                             text = interval === 1 ? 'Täglich' : `Alle ${interval} Tage`;
  else if (type === 'weekly')                       text = interval === 1 ? 'Wöchentlich' : `Alle ${interval} Wochen`;
  else if (type.includes('monthly'))                text = interval === 1 ? 'Monatlich' : `Alle ${interval} Monate`;
  else if (type.includes('yearly'))                 text = interval === 1 ? 'Jährlich' : `Alle ${interval} Jahre`;
  else return null;

  const days = (pattern.daysOfWeek || []).map(d => GRAPH_WEEKDAYS[String(d).toLowerCase()]).filter(Boolean);
  if (days.length) text += ` am ${days.join(', ')}`;

  const range = recurrence.range || {};
  if (range.type === 'numbered' && range.numberOfOccurrences) text += `, ${range.numberOfOccurrences}×`;
  else if (range.type === 'endDate' && range.endDate) text += `, bis ${String(range.endDate).slice(0, 10).split('-').reverse().join('.')}`;
  return text;
}

// Graph liefert dateTime ohne Zeitzonen-Suffix; mit Prefer-UTC ist es UTC.
function graphDateToIso(slot, isAllDay) {
  const dt = slot?.dateTime || slot?.date;
  if (!dt) return null;
  if (isAllDay) return String(dt).slice(0, 10);
  if (/Z$|[+-]\d{2}:\d{2}$/.test(dt)) return new Date(dt).toISOString();
  return new Date(dt + 'Z').toISOString();
}

// Erkennt eine Einladung, ohne für jede geöffnete Mail eine Zusatzabfrage zu
// riskieren: Graph annotiert abgeleitete Typen mit @odata.type, und Exchange
// setzt zusätzlich den Header `Content-Class: urn:content-classes:calendarmessage`.
// Zwei unabhängige Signale — fehlt eines, greift das andere.
function isGraphMeetingMessage(message) {
  const odataType = String(message?.['@odata.type'] || '').toLowerCase();
  if (odataType.includes('eventmessage')) return true;
  if (message?.meetingMessageType) return true;
  const headers = message?.internetMessageHeaders || [];
  return headers.some(h => /^content-class$/i.test(h?.name || '') && /calendarmessage/i.test(h?.value || ''));
}

async function fetchGraphInvitation(accountId, messageId, message) {
  if (!isGraphMeetingMessage(message)) return null;

  try {
    const detail = await graphRequest(
      accountId, 'GET',
      `/me/messages/${gid(messageId)}?$select=id,meetingMessageType,isOutOfDate&$expand=event`,
      undefined,
      { 'Prefer': 'outlook.timezone="UTC"' }
    );
    const ev = detail?.event;
    if (!ev) return null;

    const method = GRAPH_MESSAGE_METHOD[detail.meetingMessageType] || 'REQUEST';
    const organizer = ev.organizer?.emailAddress || {};

    return {
      source: 'graph',
      method,
      eventId: ev.id || null,
      uid: ev.iCalUId || null,
      sequence: 0,
      status: ev.isCancelled ? 'CANCELLED' : 'CONFIRMED',
      summary: ev.subject || '(Kein Titel)',
      description: ev.bodyPreview || '',
      location: ev.location?.displayName || '',
      url: ev.webLink || null,
      start: graphDateToIso(ev.start, ev.isAllDay),
      end: graphDateToIso(ev.end, ev.isAllDay),
      allDay: ev.isAllDay === true,
      timeZone: ev.start?.timeZone || null,
      organizer: (organizer.address || organizer.name)
        ? { name: organizer.name || organizer.address, email: organizer.address || '', partstat: 'ACCEPTED' }
        : null,
      attendees: (ev.attendees || []).map(a => ({
        name: a.emailAddress?.name || a.emailAddress?.address || '',
        email: a.emailAddress?.address || '',
        partstat: GRAPH_PARTSTAT[a.status?.response] || 'NEEDS-ACTION',
        optional: String(a.type || '').toLowerCase() === 'optional',
        rsvp: true
      })),
      rrule: null,
      recurrence: describeGraphRecurrence(ev.recurrence),
      meetingUrl: ev.onlineMeeting?.joinUrl || (ev.isOnlineMeeting ? ev.onlineMeetingUrl : null) || null,
      isCancelled: method === 'CANCEL' || ev.isCancelled === true,
      isOutOfDate: detail.isOutOfDate === true,
      myResponse: GRAPH_PARTSTAT[ev.responseStatus?.response] || 'NEEDS-ACTION',
      filename: 'einladung.ics'
    };
  } catch (err) {
    console.error('[Einladung] Graph-Termin nicht ladbar:', err.message);
    return null;
  }
}

// --- IPC: Graph – Fetch single email with body ---
ipcMain.handle('graph:fetchEmail', async (event, accountId, messageId) => {
  try {
    // internetMessageHeaders zusätzlich anfragen für List-Unsubscribe-Erkennung
    const data = await graphRequest(
      accountId, 'GET',
      `/me/messages/${gid(messageId)}?$select=id,subject,from,toRecipients,ccRecipients,bccRecipients,receivedDateTime,isRead,hasAttachments,body,internetMessageHeaders&$expand=attachments`
    );

    // List-Unsubscribe aus Graph-internetMessageHeaders extrahieren
    let listUnsubscribe = null;
    try {
      const headers = data.internetMessageHeaders || [];
      const lu = headers.find(h => /^list-unsubscribe$/i.test(h.name));
      const lup = headers.find(h => /^list-unsubscribe-post$/i.test(h.name));
      if (lu?.value) {
        const items = (lu.value.match(/<([^>]+)>/g) || []);
        let mailto = null, http = null;
        for (const it of items) {
          const v = it.slice(1, -1).trim();
          if (v.startsWith('mailto:')) mailto = mailto || v;
          else if (v.startsWith('http://') || v.startsWith('https://')) http = http || v;
        }
        if (mailto || http) {
          listUnsubscribe = { mailto, http, oneClick: !!lup && /one-click/i.test(lup.value) };
        }
      }
    } catch (_) {}

    const attachments = normalizeAttachments((data.attachments || []).map(att => ({
      filename: att.name,
      size: att.size,
      contentType: att.contentType,
      content: att.contentBytes || null,
      id: att.id
    })));

    /** @type {ReturnType<typeof normalizeGraphEmail> & Record<string, any>} */
    const email = {
      ...normalizeGraphEmail(data),
      html: data.body?.contentType?.toLowerCase() === 'html' ? data.body.content : null,
      text: data.body?.contentType?.toLowerCase() === 'text' ? data.body.content : null,
      cc: (data.ccRecipients || []).map(r => r.emailAddress?.address).filter(Boolean).join(', '),
      bcc: (data.bccRecipients || []).map(r => r.emailAddress?.address).filter(Boolean).join(', '),
      listUnsubscribe,
      attachments
    };

    // v7.2.0: Meeting-Einladung. Exchange reicht bei M365-Konten keinen
    // text/calendar-Anhang durch — die Termindaten hängen stattdessen am
    // zugehörigen Kalendereintrag (eventMessage). Darum zuerst der Anhang-Weg
    // (z.B. weitergeleitete .ics), danach der Graph-Weg.
    email.invitation = extractInvitation(attachments, null) || await fetchGraphInvitation(accountId, messageId, data);

    return { success: true, email };
  } catch (error) {
    console.error('[Graph] fetchEmail:', error.message);
    return { success: false, error: error.message };
  }
});

// --- IPC: Graph – Send email ---
// v9.0: ein Graph-Sendeweg für sofortige und zeitversetzte Mails — geplante
// Microsoft-Mails verloren vorher CC, BCC, Anhänge und Threading-Header.
async function sendGraphMail(accountId, emailData) {
  const parseAddrs = (str) => (str || '').split(/[,;]/).map(s => s.trim()).filter(Boolean)
    .map(addr => {
      const match = addr.match(/^(.*?)\s*<([^>]+)>\s*$/);
      if (match) return { emailAddress: { name: match[1].trim(), address: match[2].trim() } };
      return { emailAddress: { address: addr.trim() } };
    });

  // Attachments: Graph /sendMail supports up to 3 MB per file.
  // Files are loaded as base64 in the renderer (FileReader.readAsDataURL → split(',')[1]).
  const GRAPH_ATTACH_LIMIT = 3 * 1024 * 1024; // 3 MB in bytes
  const rawAttachments = emailData.attachments || [];
  const oversized = rawAttachments.filter(a => {
    // base64 string length × 0.75 ≈ byte size
    const approxBytes = (a.content?.length || 0) * 0.75;
    return approxBytes > GRAPH_ATTACH_LIMIT;
  });
  if (oversized.length > 0) {
    throw new Error(`Anhang zu gross für Microsoft 365 (max. 3 MB pro Datei): ${oversized.map(a => a.filename).join(', ')}. Bitte die Datei zuerst in OneDrive hochladen und den Link teilen.`);
  }

  const graphAttachments = rawAttachments.map(a => ({
    '@odata.type': '#microsoft.graph.fileAttachment',
    name: a.filename,
    contentType: a.contentType || 'application/octet-stream',
    contentBytes: a.content, // already base64
  }));

  // Threading headers for replies
  const internetMessageHeaders = [];
  if (emailData.inReplyTo)  internetMessageHeaders.push({ name: 'In-Reply-To', value: emailData.inReplyTo });
  if (emailData.references) internetMessageHeaders.push({ name: 'References',  value: emailData.references });

  const message = {
    subject: emailData.subject || '(Kein Betreff)',
    body: {
      contentType: emailData.html ? 'html' : 'text',
      content: emailData.html || emailData.text || ''
    },
    toRecipients:  parseAddrs(emailData.to),
    ccRecipients:  parseAddrs(emailData.cc),
    bccRecipients: parseAddrs(emailData.bcc),
    ...(graphAttachments.length > 0 && { attachments: graphAttachments }),
    ...(internetMessageHeaders.length > 0 && { internetMessageHeaders }),
  };

  await graphRequest(accountId, 'POST', '/me/sendMail', { message, saveToSentItems: true });
  // v6.9.0: Empfänger fürs Adress-Autocomplete merken
  learnContactsFromSend(emailData);
}

ipcMain.handle('graph:sendEmail', async (event, accountId, emailData) => {
  try {
    await sendGraphMail(accountId, security.sanitizeOutgoingMail(emailData));
    return { success: true };
  } catch (error) {
    console.error('[Graph] sendEmail:', error.message);
    return { success: false, error: error.message };
  }
});

// --- IPC: Graph – Delete email ---
ipcMain.handle('graph:deleteEmail', async (event, accountId, messageId) => {
  try {
    await graphRequest(accountId, 'DELETE', `/me/messages/${gid(messageId)}`);
    return { success: true };
  } catch (error) {
    if (isGraphNotFound(error)) {
      console.warn('[Graph] deleteEmail: Mail nicht mehr vorhanden —', String(messageId).slice(0, 24));
      return { success: true, alreadyGone: true };
    }
    console.error('[Graph] deleteEmail:', error.message);
    return { success: false, error: error.message };
  }
});

// --- IPC: Graph – Mark as read/unread ---
ipcMain.handle('graph:markAsRead', async (event, accountId, messageId, isRead) => {
  try {
    await graphRequest(accountId, 'PATCH', `/me/messages/${gid(messageId)}`, { isRead });
    return { success: true };
  } catch (error) {
    console.error('[Graph] markAsRead:', error.message);
    return { success: false, error: error.message };
  }
});

// --- IPC: Graph – Move email ---
ipcMain.handle('graph:moveEmail', async (event, accountId, messageId, destinationFolderId) => {
  try {
    const result = await graphRequest(accountId, 'POST', `/me/messages/${gid(messageId)}/move`, {
      destinationId: destinationFolderId
    });
    return { success: true, newId: result?.id };
  } catch (error) {
    console.error('[Graph] moveEmail:', error.message);
    return { success: false, error: error.message };
  }
});

// --- IPC: Graph – List mail folders (with 60s TTL cache) ---
const graphFolderCache = new Map(); // accountId → { folders, ts }
const GRAPH_FOLDER_CACHE_TTL = 60_000; // 60 seconds

ipcMain.handle('graph:listFolders', async (event, accountId) => {
  try {
    // Return cached result if still fresh
    const cached = graphFolderCache.get(accountId);
    if (cached && (Date.now() - cached.ts) < GRAPH_FOLDER_CACHE_TTL) {
      return { success: true, folders: cached.folders, fromCache: true };
    }

    // No $select — let Graph return all default fields to avoid tenant-specific issues
    const data = await graphRequest(
      accountId, 'GET',
      `/me/mailFolders?$top=100`
    );
    const topLevel = data?.value || [];
    console.log(`[Graph] listFolders: ${topLevel.length} top-level Ordner gefunden`);

    const mapFolder = (f) => ({
      id: f.id,
      name: f.displayName || f.name || '(Unbekannt)',
      path: f.id,
      wellKnown: f.wellKnownName || null,
      unread: f.unreadItemCount || 0,
      total: f.totalItemCount || 0,
      type: f.wellKnownName || 'folder',
      isHidden: f.isHidden === true,
      childFolderCount: f.childFolderCount || 0,
      children: [],
    });

    // Fetch child folders for all parent folders in parallel
    const foldersWithChildren = await Promise.all(
      topLevel.map(async (f) => {
        const folder = mapFolder(f);
        if (f.childFolderCount > 0) {
          try {
            const childData = await graphRequest(
              accountId, 'GET',
              `/me/mailFolders/${gid(f.id)}/childFolders?$top=100`
            );
            folder.children = (childData?.value || []).map(mapFolder);
          } catch (_) {
            folder.children = [];
          }
        }
        return folder;
      })
    );

    const folderOrder = ['inbox', 'sentitems', 'drafts', 'deleteditems', 'junkemail', 'archive'];
    foldersWithChildren.sort((a, b) => {
      const ai = folderOrder.indexOf(a.wellKnown);
      const bi = folderOrder.indexOf(b.wellKnown);
      if (ai === -1 && bi === -1) return (a.name || '').localeCompare(b.name || '');
      if (ai === -1) return 1;
      if (bi === -1) return -1;
      return ai - bi;
    });

    // Store in cache
    graphFolderCache.set(accountId, { folders: foldersWithChildren, ts: Date.now() });

    return { success: true, folders: foldersWithChildren };
  } catch (error) {
    console.error('[Graph] listFolders Fehler:', error.message);
    if (error.message === 'TOKEN_EXPIRED') return { success: false, error: 'TOKEN_EXPIRED' };
    return { success: false, error: error.message };
  }
});

// v8.2.1: Graph 404 (ErrorItemNotFound) beim Löschen/Verschieben heisst:
// die Mail existiert im Postfach nicht mehr (z.B. auf anderem Gerät gelöscht
// oder bereits verschoben). Das Ziel ist damit erreicht — die UI entfernt sie
// lokal, statt eine Fehlermeldung zu zeigen.
function isGraphNotFound(error) {
  return /^Graph 404\b/.test(error?.message || '') || /ErrorItemNotFound/.test(error?.message || '');
}

// Graph: Papierkorb/Archiv über Well-Known-Folder-Namen — deleteditems bzw.
// archive funktionieren direkt als destinationId beim /move-Aufruf.
ipcMain.handle('graph:trashEmail', async (event, accountId, messageId) => {
  try {
    const result = await graphRequest(accountId, 'POST', `/me/messages/${gid(messageId)}/move`, {
      destinationId: 'deleteditems'
    });
    return { success: true, newId: result?.id, destFolder: 'deleteditems' };
  } catch (error) {
    if (isGraphNotFound(error)) {
      console.warn('[Graph] trashEmail: Mail nicht mehr vorhanden —', String(messageId).slice(0, 24));
      return { success: true, alreadyGone: true };
    }
    console.error('[Graph] trashEmail:', error.message);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('graph:archiveEmail', async (event, accountId, messageId) => {
  try {
    const result = await graphRequest(accountId, 'POST', `/me/messages/${gid(messageId)}/move`, {
      destinationId: 'archive'
    });
    return { success: true, newId: result?.id, destFolder: 'archive' };
  } catch (error) {
    if (isGraphNotFound(error)) {
      console.warn('[Graph] archiveEmail: Mail nicht mehr vorhanden —', String(messageId).slice(0, 24));
      return { success: true, alreadyGone: true };
    }
    console.error('[Graph] archiveEmail:', error.message);
    return { success: false, error: error.message };
  }
});

// ── Graph folder management ───────────────────────────────────────────────────

ipcMain.handle('graph:createFolder', async (event, accountId, folderName, parentId) => {
  try {
    const endpoint = parentId
      ? `/me/mailFolders/${gid(parentId)}/childFolders`
      : `/me/mailFolders`;
    const result = await graphRequest(accountId, 'POST', endpoint, { displayName: folderName });
    return { success: true, folder: result };
  } catch (e) {
    console.error('[Graph] createFolder:', e.message);
    return { success: false, error: e.message };
  }
});

ipcMain.handle('graph:renameFolder', async (event, accountId, folderId, newName) => {
  try {
    await graphRequest(accountId, 'PATCH', `/me/mailFolders/${gid(folderId)}`, { displayName: newName });
    return { success: true };
  } catch (e) {
    console.error('[Graph] renameFolder:', e.message);
    return { success: false, error: e.message };
  }
});

ipcMain.handle('graph:deleteFolder', async (event, accountId, folderId) => {
  try {
    await graphRequest(accountId, 'DELETE', `/me/mailFolders/${gid(folderId)}`);
    return { success: true };
  } catch (e) {
    console.error('[Graph] deleteFolder:', e.message);
    return { success: false, error: e.message };
  }
});

module.exports = { init, invalidateGraphTokenCache, gid, graphRequest, sendGraphMail };
