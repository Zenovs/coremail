// Tests für die Sicherheits-Helfer an der IPC-Grenze (lib/security.js) — v9.0
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  isPrivateAddress, sanitizeAttachmentFilename, uniqueFilename, isDangerousFile,
  sanitizeOutgoingMail, parseUnsubscribeMailto,
  redactAccount, mergeAccountSecrets, resolveTestPassword, redactKeys, mergeKeys,
  isLoopbackHost, smtpTransportSecurity, imapTransportSecurity, describeTransportError
} = require('../lib/security');

test('isPrivateAddress: interne IPv4-Bereiche', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1',
    '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
});

test('isPrivateAddress: öffentliche Adressen', () => {
  for (const ip of ['8.8.8.8', '172.32.0.1', '1.1.1.1', '2606:4700::1111', '2a00:1450:4001::200e']) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
});

test('isPrivateAddress: IPv6 intern, gemappt und ungültig', () => {
  for (const ip of ['::1', '::', 'fc00::1', 'fd12::1', 'fe80::1', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:192.168.0.1', '64:ff9b::10.0.0.1', 'kein-ip']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  assert.equal(isPrivateAddress('::ffff:8.8.8.8'), false);
});

test('sanitizeAttachmentFilename: Traversal, Bidi, reservierte Namen', () => {
  assert.equal(sanitizeAttachmentFilename('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeAttachmentFilename('..\\..\\Windows\\evil.exe'), 'evil.exe');
  assert.equal(sanitizeAttachmentFilename('rechnung\u202Efdp.exe'), 'rechnungfdp.exe');
  assert.equal(sanitizeAttachmentFilename('CON.txt'), '_CON.txt');
  assert.equal(sanitizeAttachmentFilename('  ...  '), 'anhang');
  assert.equal(sanitizeAttachmentFilename(null), 'anhang');
  assert.equal(sanitizeAttachmentFilename('a:b?.pdf'), 'a_b_.pdf');
  assert.ok(sanitizeAttachmentFilename('x'.repeat(500) + '.pdf').endsWith('.pdf'));
  assert.ok(sanitizeAttachmentFilename('x'.repeat(500) + '.pdf').length <= 200);
});

test('uniqueFilename: zählt hoch statt zu überschreiben', () => {
  const taken = new Set(['bericht.pdf', 'bericht (1).pdf']);
  assert.equal(uniqueFilename('neu.pdf', n => taken.has(n)), 'neu.pdf');
  assert.equal(uniqueFilename('bericht.pdf', n => taken.has(n)), 'bericht (2).pdf');
});

test('isDangerousFile: ausführbare Typen', () => {
  for (const f of ['x.exe', 'X.EXE', 'a.js', 'b.jar', 'c.desktop', 'd.iso', 'e.docm', 'f.sh', 'g.lnk', 'h.AppImage']) {
    assert.equal(isDangerousFile(f), true, f);
  }
  for (const f of ['x.pdf', 'y.docx', 'z.png', 'kein-punkt', 'a.ics', 'b.txt']) {
    assert.equal(isDangerousFile(f), false, f);
  }
});

test('sanitizeOutgoingMail: path/href in Anhängen und Objekt-Bodies verschwinden', () => {
  const m = sanitizeOutgoingMail({
    to: 'a@b.ch', subject: 'Hi\r\nBcc: x@y.ch', html: { path: '/etc/passwd' }, text: 'ok',
    attachments: [
      { filename: 'id_rsa', path: '/home/u/.ssh/id_rsa' },
      { filename: 'x', href: 'http://169.254.169.254/' },
      { filename: '../ok.pdf', content: 'SGFsbG8=', contentType: 'application/pdf', path: '/etc/shadow' }
    ]
  });
  assert.equal(m.html, undefined);
  assert.equal(m.subject, 'Hi Bcc: x@y.ch');
  assert.equal(m.attachments.length, 1);
  assert.deepEqual(m.attachments[0], { filename: 'ok.pdf', content: 'SGFsbG8=', contentType: 'application/pdf', encoding: 'base64' });
});

test('parseUnsubscribeMailto: genau ein Empfänger', () => {
  assert.deepEqual(parseUnsubscribeMailto('mailto:leave@list.ch?subject=unsubscribe%20news'),
    { to: 'leave@list.ch', subject: 'unsubscribe news', body: '' });
  assert.equal(parseUnsubscribeMailto('mailto:a@x.ch,b@y.ch'), null);
  assert.equal(parseUnsubscribeMailto('mailto:a@x.ch?cc=b@y.ch'), null);
  assert.equal(parseUnsubscribeMailto('https://x.ch'), null);
});

test('redactAccount / mergeAccountSecrets: Passwort bleibt im Main', () => {
  const stored = { id: '1', imap: { host: 'h', password: 'geheim' }, smtp: { host: 's', password: 'smtp-geheim' } };
  const shown = redactAccount(stored);
  assert.equal(shown.imap.password, '');
  assert.equal(shown.imap.passwordSet, true);
  assert.equal(stored.imap.password, 'geheim', 'Original unverändert');
  // Unverändert zurückgespeichert → gespeicherte Passwörter bleiben
  const merged = mergeAccountSecrets(shown, stored);
  assert.equal(merged.imap.password, 'geheim');
  assert.equal(merged.smtp.password, 'smtp-geheim');
  assert.equal('passwordSet' in merged.imap, false);
  // Neues Passwort gewinnt
  assert.equal(mergeAccountSecrets({ ...shown, imap: { ...shown.imap, password: 'neu' } }, stored).imap.password, 'neu');
  // SMTP-Passwort aus IMAP übernehmen
  const copied = mergeAccountSecrets({ ...shown, smtp: { host: 's', password: '', passwordFromImap: true } }, { ...stored, smtp: {} });
  assert.equal(copied.smtp.password, 'geheim');
});

test('resolveTestPassword: leeres Feld nimmt gespeichertes Passwort', () => {
  assert.equal(resolveTestPassword({ password: '' }, { password: 'alt' }), 'alt');
  assert.equal(resolveTestPassword({ password: 'neu' }, { password: 'alt' }), 'neu');
  assert.equal(resolveTestPassword({}, undefined), '');
});

test('redactKeys / mergeKeys: API-Keys', () => {
  const stored = { provider: 'anthropic', anthropicApiKey: 'sk-1' };
  const shown = redactKeys(stored, ['anthropicApiKey']);
  assert.deepEqual(shown, { provider: 'anthropic', anthropicApiKey: '', anthropicApiKeySet: true });
  assert.equal(mergeKeys(shown, stored, ['anthropicApiKey']).anthropicApiKey, 'sk-1');
  assert.equal(mergeKeys({ anthropicApiKey: 'sk-2' }, stored, ['anthropicApiKey']).anthropicApiKey, 'sk-2');
  assert.equal(mergeKeys({ anthropicApiKey: null }, stored, ['anthropicApiKey']).anthropicApiKey, '');
});

test('isLoopbackHost: nur localhost/127.x/::1', () => {
  for (const h of ['localhost', 'LOCALHOST', 'mail.localhost', '127.0.0.1', '127.1.2.3', '::1', '[::1]']) assert.equal(isLoopbackHost(h), true, h);
  for (const h of ['192.168.1.10', '10.0.0.1', 'mail.example.com', 'localhost.evil.com', '127.0.0.1.nip.io', '', null]) assert.equal(isLoopbackHost(h), false, String(h));
});

test('smtpTransportSecurity: STARTTLS ist Pflicht, Standard-Ports legen die Art fest', () => {
  assert.deepEqual(smtpTransportSecurity({ host: 'smtp.example.com', port: '465', secure: false }),
    { port: 465, secure: true, requireTLS: false, ignoreTLS: false, tls: { rejectUnauthorized: true } });
  // 587 mit falsch gesetzter SSL-Checkbox → trotzdem STARTTLS (vorher: TLS-Handshake auf 587 scheiterte)
  const s587 = smtpTransportSecurity({ host: 'smtp.example.com', port: '587', secure: true });
  assert.equal(s587.secure, false);
  assert.equal(s587.requireTLS, true);
  assert.equal(smtpTransportSecurity({ host: 'smtp.example.com', port: 25 }).requireTLS, true);
  // Eigener Port: Checkbox zählt; ohne TLS → STARTTLS Pflicht
  assert.equal(smtpTransportSecurity({ host: 'smtp.example.com', port: '2525', secure: true }).secure, true);
  assert.equal(smtpTransportSecurity({ host: 'smtp.example.com', port: '2525', secure: false }).requireTLS, true);
  // localhost (z.B. Proton Bridge) darf unverschlüsselt bleiben
  assert.equal(smtpTransportSecurity({ host: '127.0.0.1', port: '1025', secure: false }).requireTLS, false);
  assert.equal(smtpTransportSecurity({ host: 'smtp.example.com', port: '465', allowInsecureTLS: true }).tls.rejectUnauthorized, false);
});

test('imapTransportSecurity: ohne TLS → STARTTLS Pflicht ausser localhost', () => {
  assert.deepEqual(imapTransportSecurity({ host: 'imap.example.com', port: '993', tls: false }),
    { port: 993, implicitTls: true, requireStartTls: false, rejectUnauthorized: true });
  assert.equal(imapTransportSecurity({ host: 'imap.example.com', port: '143', tls: true }).implicitTls, false);
  assert.equal(imapTransportSecurity({ host: 'imap.example.com', port: '143' }).requireStartTls, true);
  assert.equal(imapTransportSecurity({ host: 'imap.example.com', port: '1143', tls: false }).requireStartTls, true);
  assert.equal(imapTransportSecurity({ host: 'localhost', port: '1143', tls: false }).requireStartTls, false);
  assert.equal(imapTransportSecurity({ host: 'imap.example.com' }).port, 993);
});

test('describeTransportError: verständliche Meldung bei fehlendem STARTTLS', () => {
  assert.match(describeTransportError({ code: 'ETLS', message: 'Error initiating TLS' }), /keine verschlüsselte Verbindung/);
  assert.match(describeTransportError(new Error('Logging in is disabled on this server')), /STARTTLS/);
  assert.equal(describeTransportError(new Error('Invalid login')), 'Invalid login');
});
