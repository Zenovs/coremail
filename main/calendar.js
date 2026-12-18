'use strict';

// Kalender (Microsoft 365, v4.4.0) und Meeting-Einladungen (v7.2.0/v8.1):
// Termine lesen/anlegen/ändern, Einladungen per Graph oder iMIP beantworten
// und ins eigene Postfach übernehmen.

const { ipcMain } = require('electron');
const { buildInvitationReply, findOwnAttendee } = require('../lib/pure');

// Gemeinsame Abhängigkeiten aus main.js — gesetzt durch init()
let addLogEntry, getAccountById, getSmtpTransporterForAccount, gid, graphRequest, saveToSentFolder, store;

function init(ctx) {
  ({ addLogEntry, getAccountById, getSmtpTransporterForAccount, gid, graphRequest, saveToSentFolder, store } = ctx);
}

// --- IPC: Kalender (v4.4.0) ---

ipcMain.handle('calendar:getEvents', async (event, accountId, { startDate, endDate } = {}) => {
  try {
    const start = startDate || new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString();
    const end = endDate || new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0, 23, 59, 59).toISOString();
    // 'Prefer: outlook.timezone="UTC"' forces Graph API to return all datetimes in UTC
    // so new Date(dt) always parses correctly regardless of the client's locale.
    const data = await graphRequest(accountId, 'GET',
      `/me/calendarView?startDateTime=${encodeURIComponent(start)}&endDateTime=${encodeURIComponent(end)}&$select=id,subject,start,end,location,isAllDay,organizer,bodyPreview,showAs&$top=100&$orderby=start/dateTime`,
      undefined,
      { 'Prefer': 'outlook.timezone="UTC"' }
    );
    const events = (data?.value || []).map(e => {
      // With Prefer UTC header, dateTime is UTC but may still lack 'Z'.
      // Append 'Z' defensively so Date() always treats it as UTC.
      const toUTC = (dt) => {
        if (!dt) return dt;
        if (/^\d{4}-\d{2}-\d{2}$/.test(dt)) return dt; // all-day date — keep as-is
        return dt.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(dt) ? dt : dt + 'Z';
      };
      return {
        id: e.id,
        title: e.subject || '(Kein Titel)',
        start: toUTC(e.start?.dateTime || e.start?.date),
        startTimeZone: e.start?.timeZone,
        end: toUTC(e.end?.dateTime || e.end?.date),
        endTimeZone: e.end?.timeZone,
        isAllDay: e.isAllDay || false,
        location: e.location?.displayName || '',
        organizer: e.organizer?.emailAddress?.name || e.organizer?.emailAddress?.address || '',
        preview: e.bodyPreview || '',
        showAs: e.showAs || 'busy',
      };
    });
    return { success: true, events };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('calendar:createEvent', async (event, accountId, eventData) => {
  try {
    const body = {
      subject: eventData.title,
      start: { dateTime: eventData.start, timeZone: eventData.timeZone || 'UTC' },
      end: { dateTime: eventData.end, timeZone: eventData.timeZone || 'UTC' },
      isAllDay: eventData.isAllDay || false,
      location: eventData.location ? { displayName: eventData.location } : undefined,
      body: eventData.notes ? { contentType: 'text', content: eventData.notes } : undefined,
    };
    const result = await graphRequest(accountId, 'POST', '/me/events', body);
    return { success: true, eventId: result?.id };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('calendar:updateEvent', async (event, accountId, eventId, eventData) => {
  try {
    const body = {
      subject: eventData.title,
      start: { dateTime: eventData.start, timeZone: eventData.timeZone || 'UTC' },
      end: { dateTime: eventData.end, timeZone: eventData.timeZone || 'UTC' },
      isAllDay: eventData.isAllDay || false,
      location: eventData.location ? { displayName: eventData.location } : undefined,
    };
    await graphRequest(accountId, 'PATCH', `/me/events/${gid(eventId)}`, body);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('calendar:deleteEvent', async (event, accountId, eventId) => {
  try {
    await graphRequest(accountId, 'DELETE', `/me/events/${gid(eventId)}`);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ─── Einladungen beantworten / übernehmen (v7.2.0) ──────────────────────────

// Zu-/Absage für eine M365-Einladung. Graph verlangt die Aktion auf dem
// Kalendereintrag (nicht auf der Mail) — die eventId liefert fetchGraphInvitation.
const GRAPH_RESPONSE_ACTIONS = {
  accept: 'accept',
  decline: 'decline',
  tentative: 'tentativelyAccept'
};

ipcMain.handle('calendar:respondToEvent', async (event, accountId, eventId, response, options = {}) => {
  const action = GRAPH_RESPONSE_ACTIONS[response];
  if (!action) return { success: false, error: `Unbekannte Antwort: ${response}` };
  if (!eventId)  return { success: false, error: 'Kein Termin zur Einladung gefunden' };
  try {
    await graphRequest(accountId, 'POST', `/me/events/${gid(eventId)}/${action}`, {
      comment: options.comment || '',
      sendResponse: options.sendResponse !== false
    });
    return { success: true, response };
  } catch (err) {
    console.error('[Einladung] Antwort fehlgeschlagen:', err.message);
    return { success: false, error: err.message };
  }
});

// ─── Einladung per iMIP beantworten (v8.1) ──────────────────────────────────
//
// IMAP-Konten haben kein Kalender-Backend, das eine Zu-/Absage verbuchen
// könnte. Der Standardweg der Mailwelt ist eine Antwortmail an den Organisator
// mit einem text/calendar-Teil METHOD:REPLY (RFC 5546/6047) — Exchange/Outlook,
// Google Calendar, iCloud und Thunderbird tragen damit den Teilnehmerstatus
// ein. Die gesendete Antwort wird lokal gemerkt, damit die Karte beim
// nächsten Öffnen «Du hast zugesagt» zeigt.

const INVITATION_REPLIES_KEY = 'invitationReplies';
const INVITATION_REPLIES_MAX = 500;

function invitationReplyKey(accountId, uid) {
  return `${accountId}|${uid}`;
}

function getInvitationReply(accountId, uid) {
  if (!accountId || !uid) return null;
  try {
    return store.get(INVITATION_REPLIES_KEY, {})[invitationReplyKey(accountId, uid)] || null;
  } catch (_) { return null; }
}

function rememberInvitationReply(accountId, uid, entry) {
  try {
    const all = store.get(INVITATION_REPLIES_KEY, {});
    all[invitationReplyKey(accountId, uid)] = entry;
    // Nicht unbegrenzt wachsen lassen — älteste Einträge zuerst verwerfen
    const keys = Object.keys(all);
    if (keys.length > INVITATION_REPLIES_MAX) {
      keys.sort((a, b) => (all[a].sentAt || 0) - (all[b].sentAt || 0))
        .slice(0, keys.length - INVITATION_REPLIES_MAX)
        .forEach(k => { delete all[k]; });
    }
    store.set(INVITATION_REPLIES_KEY, all);
  } catch (err) {
    console.error('[Einladung] Antwort konnte nicht gemerkt werden:', err.message);
  }
}

// Geparste Einladung um den eigenen Antwortstatus ergänzen (nur IMAP; bei
// Graph kommt er vom Kalendereintrag). Eine neuere SEQUENCE der Einladung
// macht die alte Antwort ungültig — dann wieder «offen».
function withOwnInvitationReply(accountId, invitation) {
  if (!invitation || invitation.myResponse) return invitation;
  const reply = getInvitationReply(accountId, invitation.uid);
  if (!reply) return invitation;
  if ((invitation.sequence || 0) > (reply.sequence || 0)) return invitation;
  return { ...invitation, myResponse: reply.partstat, myResponseAt: reply.sentAt };
}

// Alle Adressen, unter denen dieses Konto Einladungen empfangen kann
function ownAddressesOf(account) {
  return [
    account?.smtp?.fromEmail, account?.smtp?.username,
    account?.imap?.username, account?.email, account?.microsoft?.email
  ].filter(v => typeof v === 'string' && v.includes('@'));
}

ipcMain.handle('calendar:replyInvitation', async (event, accountId, payload = {}) => {
  const account = getAccountById(accountId);
  if (!account) return { success: false, error: 'Konto nicht gefunden' };
  if (account.type === 'microsoft') return { success: false, error: 'Microsoft-365-Konten antworten über den Kalender (calendar:respondToEvent)' };
  if (!account.smtp?.host) return { success: false, error: 'Für dieses Konto ist kein SMTP-Server eingerichtet' };

  const { invitation, response, messageId, comment } = payload;
  if (!invitation) return { success: false, error: 'Keine Einladung übergeben' };

  try {
    const own = ownAddressesOf(account);
    const me = findOwnAttendee(invitation, own);
    const attendeeEmail = me?.email || account.smtp.fromEmail || account.smtp.username;
    const attendeeName = (me?.name && me.name !== me.email ? me.name : '') || account.displayName || '';
    const reply = buildInvitationReply({
      invitation, response, attendeeEmail, attendeeName,
      comment: typeof comment === 'string' ? comment.slice(0, 500) : ''
    });

    const { transporter, fromEmail } = getSmtpTransporterForAccount(account);
    const orgName = invitation.organizer.name && invitation.organizer.name !== invitation.organizer.email
      ? invitation.organizer.name.replace(/["\\\r\n]/g, '') : '';
    const to = orgName ? `"${orgName}" <${invitation.organizer.email}>` : invitation.organizer.email;
    const who = attendeeName || attendeeEmail;
    const when = invitation.start
      ? new Date(invitation.start).toLocaleString('de-CH', { dateStyle: 'full', timeStyle: invitation.allDay ? undefined : 'short' })
      : '';
    const text = `${who} hat die Einladung «${invitation.summary || '(Kein Titel)'}» ${reply.verb}.`
      + (when ? `\n\nTermin: ${when}` : '')
      + (comment ? `\n\n${comment}` : '')
      + '\n\nDiese Antwort wurde mit CoreMail Desktop gesendet.';
    const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const html = `<p>${esc(who)} hat die Einladung <strong>${esc(invitation.summary || '(Kein Titel)')}</strong> ${esc(reply.verb)}.</p>`
      + (when ? `<p>Termin: ${esc(when)}</p>` : '')
      + (comment ? `<p>${esc(comment).replace(/\n/g, '<br>')}</p>` : '')
      + '<p style="color:#888;font-size:12px">Diese Antwort wurde mit CoreMail Desktop gesendet.</p>';

    const mailOptions = {
      from: fromEmail,
      to,
      subject: reply.subject,
      text,
      html,
      // text/calendar als Alternative (so lesen es Exchange/Google) + .ics-Anhang
      // als Fallback für Clients, die nur Anhänge auswerten
      alternatives: [{
        contentType: `text/calendar; charset=utf-8; method=REPLY`,
        content: reply.ics,
        contentTransferEncoding: 'base64'
      }],
      attachments: [{
        filename: 'antwort.ics',
        contentType: 'application/ics; method=REPLY',
        content: reply.ics
      }],
      ...(messageId && { inReplyTo: messageId, references: messageId })
    };

    const sendInfo = await transporter.sendMail(mailOptions);
    saveToSentFolder(account, mailOptions, reply.subject, sendInfo?.messageId);

    rememberInvitationReply(accountId, invitation.uid, {
      partstat: reply.partstat,
      sequence: invitation.sequence || 0,
      sentAt: Date.now(),
      to: invitation.organizer.email
    });
    addLogEntry('email_sent', `Einladung ${reply.verb}: ${invitation.summary || '(Kein Titel)'}`,
      `An: ${invitation.organizer.email}\nKonto: ${account.name || accountId}`);

    return { success: true, response, partstat: reply.partstat };
  } catch (err) {
    console.error('[Einladung] iMIP-Antwort fehlgeschlagen:', err.message);
    addLogEntry('error', 'Einladungsantwort konnte nicht gesendet werden', err.message);
    return { success: false, error: err.message };
  }
});

// Einladung aus einer .ics-Datei in den M365-Kalender übernehmen.
// Für reine IMAP-Konten gibt es kein Kalender-Backend — dort bleibt der Weg
// über "ICS speichern/öffnen" (der Anhang trägt jetzt einen echten Dateinamen).
ipcMain.handle('calendar:importInvitation', async (event, accountId, invitation) => {
  try {
    if (!invitation?.start) return { success: false, error: 'Einladung ohne Startzeitpunkt' };
    const account = getAccountById(accountId);
    if (account?.type !== 'microsoft') {
      return { success: false, error: 'Kalender-Übernahme ist nur für Microsoft-365-Konten verfügbar' };
    }

    // Graph erwartet dateTime OHNE Zeitzonen-Suffix plus separates timeZone-Feld
    const toGraph = (iso) => {
      if (!iso) return null;
      if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return `${iso}T00:00:00`;
      return new Date(iso).toISOString().replace(/\.\d+Z$/, '').replace(/Z$/, '');
    };
    const nextDay = (dateOnly) => new Date(new Date(`${dateOnly}T00:00:00Z`).getTime() + 86400000).toISOString().slice(0, 10);

    const startDt = toGraph(invitation.start);
    let endIso = invitation.end;
    // Ohne DTEND: Ganztagestermine enden am Folgetag (Graph verlangt das),
    // Terminen mit Uhrzeit wird eine Stunde gegeben.
    if (!endIso || (invitation.allDay && endIso === invitation.start)) {
      endIso = invitation.allDay
        ? nextDay(String(invitation.start).slice(0, 10))
        : new Date(new Date(invitation.start).getTime() + 3600000).toISOString();
    }
    const endDt = toGraph(endIso);

    const body = {
      subject: invitation.summary || '(Kein Titel)',
      start: { dateTime: startDt, timeZone: 'UTC' },
      end: { dateTime: endDt, timeZone: 'UTC' },
      isAllDay: invitation.allDay === true,
      location: invitation.location ? { displayName: invitation.location } : undefined,
      body: invitation.description ? { contentType: 'text', content: invitation.description } : undefined
    };
    const result = await graphRequest(accountId, 'POST', '/me/events', body);
    return { success: true, eventId: result?.id };
  } catch (err) {
    console.error('[Einladung] Import fehlgeschlagen:', err.message);
    return { success: false, error: err.message };
  }
});

module.exports = { init, withOwnInvitationReply };
