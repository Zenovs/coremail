'use strict';

// ─── Microsoft 365: Meeting-Einladungen über Graph (v7.2.0, v9.0.1) ──────────
// Exchange wandelt Einladungen in «eventMessage»-Objekte um und entfernt den
// text/calendar-Teil. Die Termindaten stehen am verknüpften Kalendereintrag.
//
// v9.0.1: meetingMessageType, isOutOfDate und die Navigation «event» gibt es
// nur an den abgeleiteten Typen (eventMessage, eventMessageRequest), nicht an
// «message». Die frühere Abfrage
//   /me/messages/{id}?$select=id,meetingMessageType,isOutOfDate&$expand=event
// lehnte Graph darum ab. Der Fehler wurde geschluckt, und bei Microsoft-365-
// Konten erschien die Einladungskarte nie. Jetzt ohne $select und mit der
// typqualifizierten Navigation aus der Graph-Doku (eventmessage-get,
// Beispiel 2); ohne $select liefert Graph alle Felder des tatsächlichen Typs.
//
// Ohne Electron-Abhängigkeit → testbar.

const GRAPH_INVITATION_QUERY = '?$expand=microsoft.graph.eventMessage/event';

// `encodedMessageId` ist bereits URL-kodiert (gid() im Main-Prozess).
function graphInvitationPath(encodedMessageId) {
  return `/me/messages/${encodedMessageId}${GRAPH_INVITATION_QUERY}`;
}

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
  // Graph v1.0 schreibt den Wert tatsächlich «Tenatively» (sic)
  meetingTenativelyAccepted: 'REPLY',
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

// Graph liefert dateTime ohne Zeitzonen-Suffix (z.B. "2026-12-23T09:00:00.0000000");
// mit `Prefer: outlook.timezone="UTC"` (siehe fetchGraphInvitation) ist es UTC.
function graphDateToIso(slot, isAllDay) {
  const dt = slot?.dateTime || slot?.date;
  if (!dt) return null;
  if (isAllDay) return String(dt).slice(0, 10);
  const date = /Z$|[+-]\d{2}:\d{2}$/.test(dt) ? new Date(dt) : new Date(`${dt}Z`);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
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

function graphAttendees(list) {
  return (list || []).map(a => ({
    name: a.emailAddress?.name || a.emailAddress?.address || '',
    email: a.emailAddress?.address || '',
    partstat: GRAPH_PARTSTAT[a.status?.response] || 'NEEDS-ACTION',
    optional: String(a.type || '').toLowerCase() === 'optional',
    rsvp: true
  }));
}

function graphOrganizer(emailAddress) {
  const organizer = emailAddress || {};
  if (!organizer.address && !organizer.name) return null;
  return { name: organizer.name || organizer.address, email: organizer.address || '', partstat: 'ACCEPTED' };
}

const UTC_ZONE = /^(utc|etc\/utc|gmt|coordinated universal time|tzone:\/\/microsoft\/utc)$/i;

// Antwort von graphInvitationPath() → Einladungsobjekt für die Einladungskarte
// (gleiche Form wie parseICalendar). Normalfall: Termindaten vom verknüpften
// Kalendereintrag (`event`).
function graphInvitationFromMessage(detail) {
  if (!detail) return null;
  const method = GRAPH_MESSAGE_METHOD[detail.meetingMessageType] || 'REQUEST';
  const ev = detail.event;
  // Steht die Einladung nicht (mehr) im Kalender, liefert Graph `event: {}`
  // (live beobachtet) oder gar keins.
  if (!ev?.id) return invitationFromMessageOnly(detail, method);

  return {
    source: 'graph',
    method,
    eventId: ev.id || null,
    uid: ev.iCalUId || null,
    sequence: 0,
    status: ev.isCancelled ? 'CANCELLED' : 'CONFIRMED',
    summary: ev.subject || detail.subject || '(Kein Titel)',
    description: ev.bodyPreview || '',
    location: ev.location?.displayName || '',
    url: ev.webLink || null,
    start: graphDateToIso(ev.start, ev.isAllDay),
    end: graphDateToIso(ev.end, ev.isAllDay),
    allDay: ev.isAllDay === true,
    timeZone: ev.start?.timeZone || null,
    organizer: graphOrganizer(ev.organizer?.emailAddress),
    attendees: graphAttendees(ev.attendees),
    rrule: null,
    recurrence: describeGraphRecurrence(ev.recurrence),
    meetingUrl: ev.onlineMeeting?.joinUrl || (ev.isOnlineMeeting ? ev.onlineMeetingUrl : null) || null,
    isCancelled: method === 'CANCEL' || ev.isCancelled === true,
    isOutOfDate: detail.isOutOfDate === true,
    myResponse: GRAPH_PARTSTAT[ev.responseStatus?.response] || 'NEEDS-ACTION',
    filename: 'einladung.ics'
  };
}

// Einladung ohne Kalendereintrag: Die Einladungsmail (eventMessageRequest)
// trägt Zeitraum und Ort selbst — damit bleibt sie sichtbar. `notInCalendar`
// sperrt in der Karte Zu-/Absagen (braucht die Termin-ID) und «In Kalender
// übernehmen»: wurde der Termin abgelehnt und darum entfernt, legte das eine
// Kopie an, von der der Organisator nichts weiss (Review-Befund v9.0.1).
// Nur Einladungen und Absagen — Antworten (REPLY) zeigen nichts Eigenes —,
// und nur mit eindeutiger UTC-Zeit statt einer geratenen Zeitzone. Der
// Prefer-Header (fetchGraphInvitation) wirkt auch auf startDateTime/endDateTime
// der Einladungsmail: live auf einem Schweizer Tenant geprüft, timeZone "UTC".
function invitationFromMessageOnly(detail, method) {
  if (method !== 'REQUEST' && method !== 'CANCEL') return null;
  const slot = detail.startDateTime;
  if (!slot?.dateTime || !UTC_ZONE.test(String(slot.timeZone || ''))) return null;
  const allDay = detail.isAllDay === true;
  const start = graphDateToIso(slot, allDay);
  if (!start) return null;
  const endSlot = detail.endDateTime;
  const end = endSlot?.dateTime && UTC_ZONE.test(String(endSlot.timeZone || '')) ? graphDateToIso(endSlot, allDay) : null;
  return {
    source: 'graph',
    method,
    eventId: null,
    uid: null,
    sequence: 0,
    status: method === 'CANCEL' ? 'CANCELLED' : 'CONFIRMED',
    summary: detail.subject || '(Kein Titel)',
    description: '',
    location: detail.location?.displayName || '',
    url: null,
    start,
    end,
    allDay,
    timeZone: null,
    // Bei einer Einladung ist `from` der Organisator (eine Stellvertretung
    // steht in `sender`).
    organizer: graphOrganizer(detail.from?.emailAddress),
    attendees: [],
    rrule: null,
    recurrence: describeGraphRecurrence(detail.recurrence),
    meetingUrl: null,
    isCancelled: method === 'CANCEL',
    isOutOfDate: detail.isOutOfDate === true,
    myResponse: 'NEEDS-ACTION',
    notInCalendar: true,
    filename: 'einladung.ics'
  };
}

module.exports = {
  GRAPH_INVITATION_QUERY, graphInvitationPath, graphInvitationFromMessage,
  isGraphMeetingMessage, graphDateToIso, describeGraphRecurrence
};
