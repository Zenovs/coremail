// IMAP über ImapFlow, echte main.js gegen einen IMAP-Server im Speicher:
// STARTTLS-Pflicht, Abruf in Seiten, Ordner, Verschieben/Undo, Suche,
// Regeln, Gesendet-Kopie, Fehlermeldungen.
const assert = require('node:assert/strict');
const { lanAddress, startImap, startSmtp, rawMail } = require('../servers');

const PLUGINS = ['ID', 'NAMESPACE', 'SPECIAL-USE', 'UIDPLUS', 'MOVE', 'ENABLE', 'LITERALPLUS'];

function storage() {
  return {
    INBOX: { messages: [
      { raw: rawMail({ subject: 'Erste', id: 'eins' }), flags: ['\\Seen'] },
      { raw: rawMail({ subject: 'Zweite =?UTF-8?Q?Gr=C3=BCsse?=', id: 'zwei', body: 'Quartalszahlen und Grüsse' }) },
      { raw: rawMail({ subject: 'Newsletter', id: 'drei', body: 'Werbung', from: 'Shop <news@shop.example>' }) },
      { raw: rawMail({ subject: 'Vierte', id: 'vier' }) }
    ] },
    '': { separator: '/', folders: {
      Sent: { 'special-use': '\\Sent' },
      Papierkorb: { 'special-use': '\\Trash' },
      Kunden: { folders: { Archiv: {} } }
    } }
  };
}

const folderSummary = (folders) => folders
  .map((f) => `${f.path}[${f.type}/${f.specialUse}]${f.children.length ? `{${folderSummary(f.children)}}` : ''}`)
  .join(' ');

module.exports.run = async ({ call, check }) => {
  const imap = await startImap({ plugins: PLUGINS, storage: storage() });
  const smtp = await startSmtp();
  const lan = lanAddress();

  const account = {
    id: 'acc1', name: 'Testkonto', type: 'imap', allowInsecureTLS: false,
    imap: { host: '127.0.0.1', port: String(imap.port), username: 'testuser', password: 'testpass', tls: false },
    smtp: { host: '127.0.0.1', port: String(smtp.port), username: 'u', password: 'p', secure: false, fromEmail: 'ich@example.org' }
  };
  await call(`window.electronAPI.saveAccounts({ accounts: [${JSON.stringify(account)}], categories: [] })`);
  const inbox = () => call(`window.electronAPI.fetchEmailsForAccount('acc1', { folder: 'INBOX' })`);

  if (lan) {
    await check('STARTTLS-Pflicht: Server ohne STARTTLS (nicht localhost) bekommt kein Passwort', async () => {
      const plain = await startImap({ host: lan, plugins: ['ID'], storage: storage() });
      const r = await call(`window.electronAPI.testImap({ host: '${lan}', port: '${plain.port}', username: 'testuser', password: 'testpass', tls: false })`);
      await plain.close();
      assert.equal(r.success, false);
      assert.match(r.error, /STARTTLS/);
      assert.doesNotMatch(plain.traffic.join(''), /LOGIN|AUTHENTICATE|testpass/i);
    });
  }

  await check('Verbindungstest: richtig, falsch, gespeichertes Passwort', async () => {
    const ok = await call(`window.electronAPI.testImap({ host: '127.0.0.1', port: '${imap.port}', username: 'testuser', password: 'testpass', tls: false })`);
    assert.equal(ok.success, true, ok.error);
    const bad = await call(`window.electronAPI.testImap({ host: '127.0.0.1', port: '${imap.port}', username: 'testuser', password: 'falsch', tls: false })`);
    assert.equal(bad.success, false);
    assert.match(bad.error, /^Anmeldung fehlgeschlagen/);
    const stored = await call(`window.electronAPI.testImap({ accountId: 'acc1', host: '127.0.0.1', port: '${imap.port}', username: 'testuser', password: '', tls: false })`);
    assert.equal(stored.success, true, stored.error);
  });

  let all;
  await check('Abruf in Seiten, neueste zuerst, eine Pool-Verbindung', async () => {
    const before = imap.connections();
    const page1 = await call(`window.electronAPI.fetchEmailsForAccount('acc1', { folder: 'INBOX', limit: 2, offset: 0 })`);
    assert.equal(page1.success, true, page1.error);
    assert.equal(page1.total, 4);
    assert.equal(page1.hasMore, true);
    assert.deepEqual(page1.emails.map((e) => e.subject), ['Vierte', 'Newsletter']);
    assert.equal(page1.emails[0].from, 'Anna Muster <anna@example.org>');
    assert.equal(page1.emails[0].messageId, '<vier@example.org>');
    const page2 = await call(`window.electronAPI.fetchEmailsForAccount('acc1', { folder: 'INBOX', limit: 2, offset: 2 })`);
    assert.deepEqual(page2.emails.map((e) => `${e.subject}:${e.seen}`), ['Zweite Grüsse:false', 'Erste:true']);
    all = await inbox();
    assert.equal(all.emails.length, 4);
    assert.equal(all.hasMore, false);
    assert.equal(imap.connections() - before, 1);
  });

  const zweite = all.emails.find((e) => e.subject.startsWith('Zweite'));

  await check('Einzelmail öffnen markiert nicht als gelesen', async () => {
    const one = await call(`window.electronAPI.fetchEmailForAccount('acc1', ${zweite.uid}, 'INBOX')`);
    assert.equal(one.success, true, one.error);
    assert.equal(one.email.subject, 'Zweite Grüsse');
    assert.equal(one.email.html.trim(), '<p>Quartalszahlen und Grüsse</p>');
    assert.equal(one.email.messageId, '<zwei@example.org>');
    assert.equal((await inbox()).emails.find((e) => e.uid === zweite.uid).seen, false);
    const missing = await call(`window.electronAPI.fetchEmailForAccount('acc1', 9999, 'INBOX')`);
    assert.deepEqual(missing, { success: false, error: 'E-Mail nicht gefunden' });
  });

  await check('Ordnerbaum mit Sonderordnern', async () => {
    const r = await call(`window.electronAPI.listFolders('acc1')`);
    assert.equal(folderSummary(r.folders),
      'INBOX[inbox/null] Sent[sent/sent] Papierkorb[trash/trash] Kunden[folder/null]{Kunden/Archiv[archive/null]}');
  });

  await check('Gelesen/ungelesen setzen', async () => {
    assert.equal((await call(`window.electronAPI.markAsRead('acc1', ${zweite.uid}, true, 'INBOX')`)).success, true);
    assert.equal((await inbox()).emails.find((e) => e.uid === zweite.uid).seen, true);
    assert.equal((await call(`window.electronAPI.markAsRead('acc1', '${zweite.uid}', false, 'INBOX')`)).success, true);
  });

  await check('Papierkorb und Rückgängig per Message-ID', async () => {
    assert.deepEqual(await call(`window.electronAPI.trashEmail('acc1', ${zweite.uid}, 'INBOX')`), { success: true, destFolder: 'Papierkorb' });
    assert.deepEqual(await call(`window.electronAPI.findAndMoveEmail('acc1', 'Papierkorb', 'INBOX', ${JSON.stringify(zweite.messageId)})`), { success: true });
    assert.equal((await inbox()).emails.some((e) => e.messageId === zweite.messageId), true);
  });

  await check('Archivieren legt den Archiv-Ordner an', async () => {
    const erste = (await inbox()).emails.find((e) => e.subject === 'Erste');
    assert.deepEqual(await call(`window.electronAPI.archiveEmail('acc1', ${erste.uid}, 'INBOX')`), { success: true, destFolder: 'Archive' });
    const archived = await call(`window.electronAPI.fetchEmailsFromFolder('acc1', 'Archive', { limit: 10 })`);
    assert.deepEqual(archived.emails.map((e) => e.subject), ['Erste']);
  });

  await check('Verschieben in Unterordner', async () => {
    const vierte = (await inbox()).emails.find((e) => e.subject === 'Vierte');
    assert.equal((await call(`window.electronAPI.moveEmail('acc1', ${vierte.uid}, 'INBOX', 'Kunden/Archiv')`)).success, true);
    const sub = await call(`window.electronAPI.fetchEmailsFromFolder('acc1', 'Kunden/Archiv', {})`);
    assert.deepEqual(sub.emails.map((e) => e.subject), ['Vierte']);
    const missing = await call(`window.electronAPI.fetchEmailsFromFolder('acc1', 'Gibtsnicht', {})`);
    assert.equal(missing.success, false);
  });

  await check('Ordner anlegen, umbenennen (bleibt im Elternordner), löschen; INBOX geschützt', async () => {
    assert.equal((await call(`window.electronAPI.createFolder('acc1', 'Kunden/Test')`)).success, true);
    assert.equal((await call(`window.electronAPI.renameFolder('acc1', 'Kunden/Test', 'Neu')`)).success, true);
    const tree = await call(`window.electronAPI.listFolders('acc1')`);
    assert.deepEqual(tree.folders.find((f) => f.path === 'Kunden').children.map((c) => c.path), ['Kunden/Archiv', 'Kunden/Neu']);
    assert.equal((await call(`window.electronAPI.deleteFolder('acc1', 'Kunden/Neu')`)).success, true);
    assert.equal((await call(`window.electronAPI.deleteFolder('acc1', 'INBOX')`)).success, false);
  });

  await check('UID-Bereiche vom Renderer werden abgewiesen', async () => {
    const r = await call(`window.electronAPI.deleteEmail('acc1', '1:*', 'INBOX')`);
    assert.deepEqual(r, { success: false, error: 'Ungültige Mail-ID' });
    assert.equal((await inbox()).total, 2);
  });

  await check('Globale Suche, auch mit Umlaut', async () => {
    const s1 = await call(`window.electronAPI.globalSearch({ query: 'Quartalszahlen' })`);
    assert.equal(s1.totalFound, 1);
    assert.equal(`${s1.results[0].folder}:${s1.results[0].subject}`, 'INBOX:Zweite Grüsse');
    const s2 = await call(`window.electronAPI.globalSearch({ query: 'grüsse' })`);
    assert.equal(s2.totalFound, 1);
  });

  await check('Regel verschiebt den Newsletter', async () => {
    await call(`window.electronAPI.rulesSave({ enabled: true, name: 'Shop', appliesToAccount: 'all', conditions: [{ field: 'from', op: 'contains', value: 'shop.example' }], actions: [{ type: 'moveToFolder', folder: 'Kunden/Archiv' }] })`);
    const r = await call(`window.electronAPI.rulesApplyNow('acc1', 'INBOX')`);
    assert.equal(r.applied, 1);
    const sub = await call(`window.electronAPI.fetchEmailsFromFolder('acc1', 'Kunden/Archiv', {})`);
    assert.deepEqual(sub.emails.map((e) => e.subject).sort(), ['Newsletter', 'Vierte']);
  });

  await check('Senden legt eine gelesene Kopie in «Gesendet» ab', async () => {
    const sent = await call(`window.electronAPI.sendEmailForAccount('acc1', { to: 'x@example.com', subject: 'Gesendet aus Test', text: 'Hallo\\nZeile 2' })`);
    assert.equal(sent.success, true, sent.error);
    let box;
    for (let i = 0; i < 20; i++) { // die Kopie wird im Hintergrund abgelegt
      box = await call(`window.electronAPI.fetchEmailsFromFolder('acc1', 'Sent', {})`);
      if (box.emails?.length) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.deepEqual(box.emails.map((e) => `${e.subject}:${e.seen}`), ['Gesendet aus Test:true']);
  });

  await check('Endgültig löschen', async () => {
    assert.equal((await call(`window.electronAPI.deleteEmail('acc1', ${zweite.uid}, 'INBOX')`)).success, true);
  });

  await check('Konto speichern verwirft gepoolte Verbindungen', async () => {
    const c0 = imap.connections();
    await inbox();
    const loaded = await call('window.electronAPI.loadAccounts()');
    await call(`window.electronAPI.saveAccounts({ accounts: ${JSON.stringify(loaded.accounts)}, categories: [] })`);
    await inbox();
    assert.equal(imap.connections() - c0, 1);
  });

  await check('Server weg: verständliche Meldung statt Absturz', async () => {
    await imap.close();
    const r = await inbox();
    assert.equal(r.success, false);
    assert.match(r.error, /^Verbindung abgelehnt/);
  });

  await smtp.close();
};
