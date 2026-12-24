// Tests für Microsoft-365-Einladungen (lib/graphInvitation.js, v9.0.1)
const test = require('node:test');
const assert = require('node:assert');
const {
  GRAPH_INVITATION_QUERY, graphInvitationPath, graphInvitationFromMessage,
  isGraphMeetingMessage, graphDateToIso
} = require('../lib/graphInvitation');

// Antwortform wie in der Graph-Doku (eventmessage-get, Beispiel 2), gekürzt.
const DOC_RESPONSE = {
  '@odata.type': '#microsoft.graph.eventMessageRequest',
  id: 'AAMk-msg',
  subject: 'Projekt-Kickoff',
  meetingMessageType: 'meetingRequest',
  isOutOfDate: false,
  from: { emailAddress: { name: 'Anna Muster', address: 'anna@example.org' } },
  startDateTime: { dateTime: '2026-12-23T09:00:00.0000000', timeZone: 'UTC' },
  endDateTime: { dateTime: '2026-12-23T10:00:00.0000000', timeZone: 'UTC' },
  event: {
    id: 'AAMk-event',
    iCalUId: '040000008200E00074C5B7101A82E008',
    subject: 'Projekt-Kickoff',
    bodyPreview: 'Agenda folgt',
    isAllDay: false,
    isCancelled: false,
    start: { dateTime: '2026-12-23T09:00:00.0000000', timeZone: 'UTC' },
    end: { dateTime: '2026-12-23T10:00:00.0000000', timeZone: 'UTC' },
    location: { displayName: 'Sitzungszimmer 2' },
    organizer: { emailAddress: { name: 'Anna Muster', address: 'anna@example.org' } },
    attendees: [
      { type: 'required', status: { response: 'accepted' }, emailAddress: { name: 'Ben', address: 'ben@example.org' } },
      { type: 'optional', status: { response: 'none' }, emailAddress: { address: 'cara@example.org' } }
    ],
    responseStatus: { response: 'tentativelyAccepted' },
    isOnlineMeeting: true,
    onlineMeeting: { joinUrl: 'https://teams.microsoft.com/l/meetup-join/abc' },
    recurrence: null
  }
};

test('graphInvitationPath: typqualifizierte Navigation, kein $select abgeleiteter Felder', () => {
  const path = graphInvitationPath('AAMk%3D');
  assert.strictEqual(path, '/me/messages/AAMk%3D?$expand=microsoft.graph.eventMessage/event');
  // Genau diese Formen lehnt Graph auf /me/messages/{id} (Typ message) ab:
  assert.ok(!/\$expand=event\b/.test(GRAPH_INVITATION_QUERY));
  assert.ok(!/\$select=/.test(GRAPH_INVITATION_QUERY));
});

test('graphInvitationFromMessage: Einladung mit verknüpftem Termin', () => {
  const inv = graphInvitationFromMessage(DOC_RESPONSE);
  assert.strictEqual(inv.source, 'graph');
  assert.strictEqual(inv.method, 'REQUEST');
  assert.strictEqual(inv.eventId, 'AAMk-event');
  assert.strictEqual(inv.uid, '040000008200E00074C5B7101A82E008');
  assert.strictEqual(inv.summary, 'Projekt-Kickoff');
  assert.strictEqual(inv.start, '2026-12-23T09:00:00.000Z');
  assert.strictEqual(inv.end, '2026-12-23T10:00:00.000Z');
  assert.strictEqual(inv.location, 'Sitzungszimmer 2');
  assert.deepStrictEqual(inv.organizer, { name: 'Anna Muster', email: 'anna@example.org', partstat: 'ACCEPTED' });
  assert.strictEqual(inv.attendees.length, 2);
  assert.strictEqual(inv.attendees[0].partstat, 'ACCEPTED');
  assert.strictEqual(inv.attendees[1].optional, true);
  assert.strictEqual(inv.attendees[1].name, 'cara@example.org');
  assert.strictEqual(inv.myResponse, 'TENTATIVE');
  assert.strictEqual(inv.meetingUrl, 'https://teams.microsoft.com/l/meetup-join/abc');
  assert.strictEqual(inv.isCancelled, false);
  assert.strictEqual(inv.isOutOfDate, false);
});

test('graphInvitationFromMessage: Absage und Antworttypen', () => {
  const cancel = graphInvitationFromMessage({ ...DOC_RESPONSE, meetingMessageType: 'meetingCancelled' });
  assert.strictEqual(cancel.method, 'CANCEL');
  assert.strictEqual(cancel.isCancelled, true);
  // Graph v1.0 buchstabiert den Wert «meetingTenativelyAccepted» (sic)
  assert.strictEqual(graphInvitationFromMessage({ ...DOC_RESPONSE, meetingMessageType: 'meetingTenativelyAccepted' }).method, 'REPLY');
  assert.strictEqual(graphInvitationFromMessage({ ...DOC_RESPONSE, isOutOfDate: true }).isOutOfDate, true);
});

test('graphInvitationFromMessage: Einladung ohne Kalendereintrag bleibt sichtbar', () => {
  // Live beobachtet: Graph liefert `event: {}`, wenn der Termin nicht im
  // Kalender steht. Zeitraum und Ort stehen dann an der Einladungsmail.
  for (const event of [{}, null, undefined]) {
    const inv = graphInvitationFromMessage({ ...DOC_RESPONSE, event, location: { displayName: 'Gampel' } });
    assert.strictEqual(inv.notInCalendar, true);
    assert.strictEqual(inv.eventId, null);
    assert.strictEqual(inv.method, 'REQUEST');
    assert.strictEqual(inv.summary, 'Projekt-Kickoff');
    assert.strictEqual(inv.start, '2026-12-23T09:00:00.000Z');
    assert.strictEqual(inv.end, '2026-12-23T10:00:00.000Z');
    assert.strictEqual(inv.location, 'Gampel');
    assert.strictEqual(inv.organizer.email, 'anna@example.org');
    assert.strictEqual(inv.myResponse, 'NEEDS-ACTION');
  }
  const cancel = graphInvitationFromMessage({ ...DOC_RESPONSE, event: {}, meetingMessageType: 'meetingCancelled' });
  assert.strictEqual(cancel.isCancelled, true);
});

test('graphInvitationFromMessage: ohne Kalendereintrag keine Karte für Antworten oder unklare Zeit', () => {
  assert.strictEqual(graphInvitationFromMessage({ ...DOC_RESPONSE, event: {}, meetingMessageType: 'meetingAccepted' }), null);
  assert.strictEqual(graphInvitationFromMessage({
    ...DOC_RESPONSE, event: {},
    startDateTime: { dateTime: '2026-12-23T09:00:00.0000000', timeZone: 'W. Europe Standard Time' }
  }), null);
  const { startDateTime, ...noTime } = DOC_RESPONSE;
  assert.strictEqual(graphInvitationFromMessage({ ...noTime, event: {} }), null);
  // Microsofts eigene UTC-Schreibweise gilt als UTC
  const ms = graphInvitationFromMessage({
    ...DOC_RESPONSE, event: {},
    startDateTime: { dateTime: '2026-12-23T09:00:00.0000000', timeZone: 'tzone://Microsoft/Utc' }
  });
  assert.strictEqual(ms.start, '2026-12-23T09:00:00.000Z');
  assert.strictEqual(graphInvitationFromMessage(null), null);
});

test('isGraphMeetingMessage: @odata.type oder Content-Class-Header', () => {
  assert.strictEqual(isGraphMeetingMessage({ '@odata.type': '#microsoft.graph.eventMessageRequest' }), true);
  assert.strictEqual(isGraphMeetingMessage({ '@odata.type': '#microsoft.graph.eventMessage' }), true);
  assert.strictEqual(isGraphMeetingMessage({
    internetMessageHeaders: [{ name: 'Content-Class', value: 'urn:content-classes:calendarmessage' }]
  }), true);
  assert.strictEqual(isGraphMeetingMessage({ id: 'x', internetMessageHeaders: null }), false);
  assert.strictEqual(isGraphMeetingMessage(undefined), false);
});

test('graphDateToIso: Graph-Zeitformate', () => {
  assert.strictEqual(graphDateToIso({ dateTime: '2026-12-23T09:00:00.0000000', timeZone: 'UTC' }), '2026-12-23T09:00:00.000Z');
  assert.strictEqual(graphDateToIso({ dateTime: '2026-12-23T09:00:00.0000000' }), '2026-12-23T09:00:00.000Z');
  assert.strictEqual(graphDateToIso({ dateTime: '2026-12-23T09:00:00+01:00' }), '2026-12-23T08:00:00.000Z');
  assert.strictEqual(graphDateToIso({ dateTime: '2026-12-24T00:00:00.0000000', timeZone: 'UTC' }, true), '2026-12-24');
  assert.strictEqual(graphDateToIso({ dateTime: 'kaputt', timeZone: 'UTC' }), null);
  assert.strictEqual(graphDateToIso(null), null);
});
