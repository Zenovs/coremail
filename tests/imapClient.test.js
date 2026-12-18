// Tests für den IMAP-Client auf ImapFlow-Basis (lib/imapClient.js) — v9.0.
// Die Integrationstests laufen gegen hoodiecrow, einen strikt RFC-konformen
// IMAP-Testserver im Speicher.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const hoodiecrow = require('hoodiecrow-imap');
const imap = require('../lib/imapClient');

function rawMail({ from = 'Anna Muster <anna@example.org>', to = 'ich@example.org', subject, messageId, body = 'Hallo' }) {
  const headers = [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `Message-ID: ${messageId}`,
    'Date: Tue, 15 Dec 2026 10:00:00 +0100',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8'
  ];
  return `${headers.join('\r\n')}\r\n\r\n${body}\r\n`;
}

const withAttachment = [
  'From: "Muster, Hans" <hans@example.org>',
  'To: ich@example.org',
  'Subject: Rechnung',
  'Message-ID: <rechnung@example.org>',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="b1"',
  '',
  '--b1',
  'Content-Type: multipart/alternative; boundary="b2"',
  '',
  '--b2',
  'Content-Type: text/plain; charset=utf-8',
  '',
  'Siehe Anhang',
  '--b2--',
  '--b1',
  'Content-Type: application/pdf; name="rechnung.pdf"',
  'Content-Disposition: attachment; filename="rechnung.pdf"',
  'Content-Transfer-Encoding: base64',
  '',
  'JVBERi0xLjQK',
  '--b1--',
  ''
].join('\r\n');

function storage() {
  return {
    INBOX: {
      messages: [
        { raw: rawMail({ subject: 'Erste', messageId: '<eins@example.org>' }), flags: ['\\Seen'] },
        { raw: rawMail({ subject: 'Zweite =?UTF-8?Q?Gr=C3=BCsse?=', messageId: '<zwei@example.org>', body: 'Quartalszahlen anbei' }) },
        { raw: withAttachment }
      ]
    },
    '': {
      separator: '/',
      folders: {
        Sent: { 'special-use': '\\Sent' },
        Papierkorb: { 'special-use': '\\Trash' },
        Kunden: { folders: { Archiv: {} } }
      }
    }
  };
}

let server;
let port;
const auth = { user: 'testuser', pass: 'testpass' };
const settingsFor = (p) => ({ host: '127.0.0.1', port: p, tls: false, ...auth });

function startServer(options) {
  return new Promise((resolve) => {
    const srv = hoodiecrow(options);
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

before(async () => {
  server = await startServer({
    plugins: ['ID', 'NAMESPACE', 'SPECIAL-USE', 'UIDPLUS', 'MOVE', 'ENABLE', 'LITERALPLUS'],
    storage: storage()
  });
  port = server.server.address().port;
});

after(() => new Promise((resolve) => server.close(resolve)));

// ── Reine Funktionen ─────────────────────────────────────────────────────────

test('imapFlowOptions: STARTTLS ist bei Klartext-Ports Pflicht (ausser localhost)', () => {
  const remote = imap.imapFlowOptions({ host: 'mail.example.org', port: 143, user: 'u', pass: 'p' });
  assert.equal(remote.secure, false);
  assert.equal(remote.doSTARTTLS, true);
  assert.equal(remote.tls.rejectUnauthorized, true);

  const implicit = imap.imapFlowOptions({ host: 'mail.example.org', port: 993 });
  assert.equal(implicit.secure, true);
  assert.equal(implicit.doSTARTTLS, undefined);

  const local = imap.imapFlowOptions({ host: '127.0.0.1', port: 1143, tls: false });
  assert.equal(local.secure, false);
  assert.equal(local.doSTARTTLS, undefined);

  const insecure = imap.imapFlowOptions({ host: 'mail.example.org', port: 993, allowInsecureTLS: true });
  assert.equal(insecure.tls.rejectUnauthorized, false);
  assert.equal(insecure.logger, false);
});

test('toUid: nur positive Ganzzahlen, keine Bereiche', () => {
  assert.equal(imap.toUid(42), 42);
  assert.equal(imap.toUid('17'), 17);
  for (const bad of ['1:*', '*', '1,2', '0', -1, 1.5, '', null, undefined, '12abc', 2 ** 33]) {
    assert.throws(() => imap.toUid(bad), /Ungültige Mail-ID/, String(bad));
  }
});

test('formatAddress: Namen mit Sonderzeichen werden gequotet', () => {
  assert.equal(imap.formatAddress({ name: 'Anna Muster', address: 'anna@example.org' }), 'Anna Muster <anna@example.org>');
  assert.equal(imap.formatAddress({ name: 'Muster, Hans', address: 'h@example.org' }), '"Muster, Hans" <h@example.org>');
  assert.equal(imap.formatAddress({ address: 'x@example.org' }), 'x@example.org');
  assert.equal(imap.displayName({ address: 'x@example.org' }), 'x');
  assert.equal(imap.displayName(null), 'Unbekannt');
});

test('hasAttachmentPart: findet Anhänge in der Tiefe, ignoriert Inline-Text', () => {
  assert.equal(imap.hasAttachmentPart({ type: 'text/plain' }), false);
  assert.equal(imap.hasAttachmentPart({
    type: 'multipart/mixed',
    childNodes: [
      { type: 'multipart/alternative', childNodes: [{ type: 'text/plain' }, { type: 'text/html' }] },
      { type: 'application/pdf', disposition: 'attachment', dispositionParameters: { filename: 'a.pdf' } }
    ]
  }), true);
  assert.equal(imap.hasAttachmentPart({
    type: 'multipart/related',
    childNodes: [{ type: 'text/html' }, { type: 'image/png', disposition: 'inline', parameters: { name: 'logo.png' } }]
  }), false);
  assert.equal(imap.hasAttachmentPart({ type: 'application/pdf', parameters: { name: 'x.pdf' } }), true);
});

test('buildSearchQuery: Text-ODER, Datum, Flags', () => {
  const q = imap.buildSearchQuery('rechnung', { dateFrom: '2026-01-01', unreadOnly: true, flaggedOnly: true });
  assert.deepEqual(q.or, [{ subject: 'rechnung' }, { from: 'rechnung' }, { to: 'rechnung' }, { body: 'rechnung' }]);
  assert.ok(q.since instanceof Date);
  assert.equal(q.seen, false);
  assert.equal(q.flagged, true);
  assert.deepEqual(imap.buildSearchQuery('', {}), { all: true });
  assert.equal(imap.buildSearchQuery('x', { dateTo: 'kein Datum' }).before, undefined);
});

test('findSpecialFolder: SPECIAL-USE vor Namen, Namen nur oben oder unter INBOX', () => {
  const list = [
    { path: 'INBOX', name: 'INBOX', parent: [], specialUse: '\\Inbox', specialUseSource: 'name' },
    { path: 'Kunden/Archive', name: 'Archive', parent: ['Kunden'] },
    { path: 'Corbeille', name: 'Corbeille', parent: [], specialUse: '\\Trash', specialUseSource: 'extension' },
    { path: 'INBOX.Archiv', name: 'Archiv', parent: ['INBOX'] }
  ];
  assert.equal(imap.findSpecialFolder(list, 'trash'), 'Corbeille');
  assert.equal(imap.findSpecialFolder(list, 'archive'), 'INBOX.Archiv');
  assert.equal(imap.findSpecialFolder(list.slice(0, 2), 'archive'), null);
});

test('imapErrorMessage: Serverantwort statt «Command failed»', () => {
  assert.match(imap.imapErrorMessage({ message: 'Command failed', authenticationFailed: true, responseText: 'Invalid credentials' }),
    /Anmeldung fehlgeschlagen: Invalid credentials/);
  assert.match(imap.imapErrorMessage({ message: 'Server does not support STARTTLS', tlsFailed: true }), /STARTTLS/);
  assert.equal(imap.imapErrorMessage({ message: 'Command failed', responseText: 'Mailbox does not exist' }), 'Mailbox does not exist');
});

// ── Gegen den Testserver ─────────────────────────────────────────────────────

test('Ordnerliste: Baum mit SPECIAL-USE und verschachtelten Ordnern', async () => {
  const client = await imap.openImap(settingsFor(port));
  try {
    const list = await client.list();
    const tree = imap.buildFolderTree(list);
    const byPath = Object.fromEntries(tree.map((f) => [f.path, f]));
    assert.equal(byPath.INBOX.type, 'inbox');
    assert.equal(byPath.Sent.specialUse, 'sent');
    assert.equal(byPath.Papierkorb.specialUse, 'trash');
    assert.equal(byPath.Kunden.type, 'folder');
    assert.deepEqual(byPath.Kunden.children.map((c) => c.path), ['Kunden/Archiv']);
    assert.equal(byPath.Kunden.children[0].specialUse, null, 'Unterordner «Archiv» ist kein Spezialordner');
    assert.equal(imap.findSpecialFolder(list, 'trash'), 'Papierkorb');
    assert.equal(imap.findSpecialFolder(list, 'archive'), null);
    assert.equal(imap.findSentFolder(list), 'Sent');
    assert.ok(imap.folderPaths(list).includes('Kunden/Archiv'));
  } finally {
    await imap.logoutQuietly(client);
  }
});

test('Liste: Envelope, Flags, Anhänge, dekodierte Betreffe', async () => {
  const client = await imap.openImap(settingsFor(port));
  try {
    const emails = await imap.withMailbox(client, 'INBOX', async () => {
      const uids = await client.search({ all: true }, { uid: true });
      assert.equal(uids.length, 3);
      return (await client.fetchAll(uids, imap.LIST_FETCH_QUERY, { uid: true })).map(imap.summarizeMessage);
    });
    const [erste, zweite, rechnung] = emails.sort((a, b) => a.uid - b.uid);
    assert.equal(erste.subject, 'Erste');
    assert.equal(erste.seen, true);
    assert.equal(erste.from, 'Anna Muster <anna@example.org>');
    assert.equal(erste.fromName, 'Anna Muster');
    assert.equal(erste.messageId, '<eins@example.org>');
    assert.ok(erste.date instanceof Date);
    assert.equal(zweite.subject, 'Zweite Grüsse');
    assert.equal(zweite.seen, false);
    assert.equal(zweite.hasAttachments, false);
    assert.equal(rechnung.hasAttachments, true);
    assert.equal(rechnung.from, '"Muster, Hans" <hans@example.org>');
  } finally {
    await imap.logoutQuietly(client);
  }
});

test('Suche, Flags, Verschieben per Message-ID, UID-Löschen', async () => {
  const client = await imap.openImap(settingsFor(port));
  try {
    await imap.withMailbox(client, 'INBOX', async () => {
      const hits = await client.search(imap.buildSearchQuery('Quartalszahlen', {}), { uid: true });
      assert.equal(hits.length, 1);
      const uid = hits[0];

      await client.messageFlagsAdd(uid, ['\\Seen'], { uid: true });
      const unseen = await client.search({ seen: false }, { uid: true });
      assert.ok(!unseen.includes(uid));

      const moved = await client.messageMove(uid, 'Papierkorb', { uid: true });
      assert.ok(moved && moved.destination === 'Papierkorb');
    });

    // Rückgängig: per Message-ID im Zielordner finden und zurückschieben
    await imap.withMailbox(client, 'Papierkorb', async () => {
      const found = await client.search({ header: { 'message-id': '<zwei@example.org>' } }, { uid: true });
      assert.equal(found.length, 1);
      await client.messageMove(found[found.length - 1], 'INBOX', { uid: true });
    });

    // Fremd markierte Mails überleben das Löschen einer einzelnen Mail
    await imap.withMailbox(client, 'INBOX', async () => {
      const all = await client.search({ all: true }, { uid: true });
      const [keep, remove] = all;
      await client.messageFlagsAdd(keep, ['\\Deleted'], { uid: true });
      await client.messageDelete(remove, { uid: true });
      const after = await client.search({ all: true }, { uid: true });
      assert.ok(after.includes(keep), 'UID EXPUNGE darf nur die gewählte Mail entfernen');
      assert.ok(!after.includes(remove));
      await client.messageFlagsRemove(keep, ['\\Deleted'], { uid: true });
    });
  } finally {
    await imap.logoutQuietly(client);
  }
});

test('APPEND in den Gesendet-Ordner und Ordnerverwaltung', async () => {
  const client = await imap.openImap(settingsFor(port));
  try {
    const raw = Buffer.from(rawMail({ subject: 'Gesendet', messageId: '<sent@example.org>' }));
    const res = await client.append('Sent', raw, ['\\Seen']);
    assert.ok(res && res.destination === 'Sent');
    const status = await client.status('Sent', { messages: true });
    assert.equal(status.messages, 1);

    const created = await client.mailboxCreate('Projekte');
    assert.equal(created.path, 'Projekte');
    await client.mailboxRename('Projekte', 'Projekte 2026');
    await client.mailboxDelete('Projekte 2026');
    const paths = (await client.list()).map((f) => f.path);
    assert.ok(!paths.includes('Projekte') && !paths.includes('Projekte 2026'));
  } finally {
    await imap.logoutQuietly(client);
  }
});

test('withMailbox: bereits geöffneter Ordner sieht Mails anderer Verbindungen', async () => {
  // Eigener Server: der Gesendet-Ordner muss anfangs leer sein.
  const srv = await startServer({ plugins: ['ID', 'NAMESPACE', 'SPECIAL-USE', 'UIDPLUS'], storage: storage() });
  const p = srv.server.address().port;
  const pooled = await imap.openImap(settingsFor(p));
  const other = await imap.openImap(settingsFor(p));
  try {
    assert.equal(await imap.withMailbox(pooled, 'Sent', (box) => box.exists), 0);
    await other.append('Sent', Buffer.from(rawMail({ subject: 'Kopie', messageId: '<kopie@example.org>' })), ['\\Seen']);
    // Gleiche Verbindung, Ordner noch ausgewählt — der Zähler muss trotzdem stimmen
    assert.equal(await imap.withMailbox(pooled, 'Sent', (box) => box.exists), 1);
    const subjects = await imap.withMailbox(pooled, 'Sent', async () =>
      (await pooled.fetchAll('1:*', { envelope: true })).map((m) => m.envelope.subject));
    assert.deepEqual(subjects, ['Kopie']);
    // lockMailbox (für Aufrufer mit eigener Sperre) frischt ebenso auf
    await other.append('Sent', Buffer.from(rawMail({ subject: 'Kopie 2', messageId: '<kopie2@example.org>' })), ['\\Seen']);
    const lock = await imap.lockMailbox(pooled, 'Sent');
    try {
      assert.equal(pooled.mailbox.exists, 2);
    } finally {
      lock.release();
    }
  } finally {
    await imap.logoutQuietly(pooled);
    await imap.logoutQuietly(other);
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('Falsches Passwort: verständliche Meldung', async () => {
  await assert.rejects(
    imap.openImap({ ...settingsFor(port), pass: 'falsch' }),
    (err) => /Anmeldung fehlgeschlagen/.test(imap.imapErrorMessage(err))
  );
});

test('Pool: Wiederverwendung, Überlauf bei Parallelzugriff, drop', async () => {
  let opened = 0;
  const pool = imap.createImapPool({
    open: async (s) => { opened++; return imap.openImap(s); },
    sweepMs: 0
  });
  try {
    const a = await pool.acquire('konto', settingsFor(port));
    assert.equal(a.reused, false);
    const b = await pool.acquire('konto', settingsFor(port)); // a ist belegt → Überlauf
    assert.notEqual(a.client, b.client);
    b.release();
    a.release();
    const c = await pool.acquire('konto', settingsFor(port));
    assert.equal(c.reused, true);
    assert.equal(c.client, a.client);
    assert.equal(opened, 2);

    pool.drop('konto'); // belegt → wird beim Zurückgeben geschlossen
    c.release();
    assert.equal(pool.has('konto'), false);

    const d = await pool.acquire('konto', settingsFor(port));
    assert.equal(d.reused, false);
    d.release(true); // destroy
    assert.equal(pool.has('konto'), false);
  } finally {
    pool.closeAll();
  }
});

test('withTimeout: bricht hängende Vorgänge ab', async () => {
  await assert.rejects(
    imap.withTimeout(new Promise(() => {}), 20, 'zu langsam'),
    (err) => err.timedOut === true && err.message === 'zu langsam'
  );
  assert.equal(await imap.withTimeout(Promise.resolve(7), 1000), 7);
});

// ── STARTTLS-Pflicht ─────────────────────────────────────────────────────────

test('STARTTLS-Pflicht: Server ohne STARTTLS bekommt kein LOGIN zu sehen', async () => {
  const plain = await startServer({ plugins: ['ID'], storage: storage() });
  const seen = [];
  const plainPort = plain.server.address().port;
  plain.server.on('connection', (socket) => {
    socket.on('data', (chunk) => seen.push(chunk.toString('latin1')));
  });
  try {
    await assert.rejects(
      imap.openImap({ host: '127.0.0.1', port: plainPort, tls: false, ...auth }, { doSTARTTLS: true }),
      (err) => err.tlsFailed === true && /STARTTLS/.test(imap.imapErrorMessage(err))
    );
    assert.ok(!seen.join('').includes('testpass'), 'Passwort darf nie im Klartext gesendet werden');
    assert.ok(!/LOGIN|AUTHENTICATE/i.test(seen.join('')));
  } finally {
    await new Promise((resolve) => plain.close(resolve));
  }
});

test('STARTTLS-Pflicht: mit STARTTLS-Server klappt die Anmeldung verschlüsselt', async () => {
  const tlsServer = await startServer({ plugins: ['ID', 'STARTTLS'], storage: storage() });
  const tlsPort = tlsServer.server.address().port;
  try {
    const client = await imap.openImap(
      { host: '127.0.0.1', port: tlsPort, tls: false, allowInsecureTLS: true, ...auth },
      { doSTARTTLS: true }
    );
    try {
      assert.equal(client.secureConnection, true);
    } finally {
      await imap.logoutQuietly(client);
    }
  } finally {
    await new Promise((resolve) => tlsServer.close(resolve));
  }
});
