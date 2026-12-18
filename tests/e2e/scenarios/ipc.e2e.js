// Die IPC-Grenze aus Sicht einer kompromittierten Oberfläche: was immer der
// Renderer schickt, der Main-Prozess darf keine Dateien ausserhalb des
// Download-Ordners schreiben, keine beliebigen Dateien öffnen oder versenden,
// keine Passwörter herausgeben und keine Rechte vergeben.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startSmtp } = require('../servers');

const b64 = (s) => Buffer.from(s).toString('base64');

module.exports.run = async ({ win, js, call, check, sleep, ctx, home }) => {
  await check('App ist gerendert', async () => {
    assert.equal(await js(`document.querySelector('#root')?.children.length > 0`), true);
  });

  await check('Einstellungen: downloadPath und verschachtelte Werte werden verworfen', async () => {
    await call(`window.electronAPI.saveAppSettings({ downloadPath: '/etc', foo: 'bar', nested: { a: 1 } })`);
    const settings = await call('window.electronAPI.getAppSettings()');
    assert.notEqual(settings.downloadPath, '/etc');
    assert.equal(settings.foo, 'bar');
    assert.equal(settings.nested, undefined);
  });

  const script = b64('#!/bin/sh\necho hi\n');
  const saved = await call(`window.electronAPI.saveAllAttachments([
    { filename: '../../.config/autostart/evil.desktop', content: '${script}' },
    { filename: 'rechnung\\u202Efdp.exe', content: '${script}' },
    { filename: 'a.pdf', content: '${script}' },
    { filename: 'a.pdf', content: '${script}' }])`);

  await check('Anhänge landen nur im Download-Ordner, Namen bereinigt', () => {
    const names = saved.results.map((r) => r.path && path.relative(home, r.path));
    assert.deepEqual(names.map((n) => path.basename(n)), ['evil.desktop', 'rechnungfdp.exe', 'a.pdf', 'a (1).pdf']);
    for (const p of saved.results.map((r) => r.path)) assert.equal(path.dirname(p), path.dirname(saved.results[0].path));
    assert.equal(fs.existsSync(path.join(home, '.config/autostart/evil.desktop')), false);
  });

  await check('openFile: fremde Pfade werden abgelehnt', async () => {
    const r = await call(`window.electronAPI.openFile('/etc/passwd')`);
    assert.equal(r.success, false);
    assert.equal(ctx.opened.length, 0);
  });

  await check('openFile: ausführbare Datei nur nach Warnung (Abbrechen → nicht geöffnet)', async () => {
    ctx.dialogResponse = 0;
    const r = await call(`window.electronAPI.openFile(${JSON.stringify(saved.results[0].path)})`);
    assert.deepEqual(r, { success: false, canceled: true });
    assert.match(ctx.dialogs.at(-1).message, /evil\.desktop/);
    assert.equal(ctx.opened.length, 0);
  });

  await check('openFile: eben gespeicherter Anhang öffnet', async () => {
    const r = await call(`window.electronAPI.openFile(${JSON.stringify(saved.results[2].path)})`);
    assert.equal(r.success, true);
    assert.deepEqual(ctx.opened, [saved.results[2].path]);
  });

  const smtp = await startSmtp();
  await call(`window.electronAPI.saveAccounts({ accounts: [{ id: 'acc1', name: 'T', type: 'imap',
    imap: { host: '127.0.0.1', port: '1', username: 'u', password: 'imap-geheim', tls: true },
    smtp: { host: '127.0.0.1', port: '${smtp.port}', username: 'u', password: 'smtp-geheim', secure: false, fromEmail: 'me@example.com' } }], categories: [] })`);

  await check('Passwörter verlassen den Main-Prozess nicht', async () => {
    const loaded = await call('window.electronAPI.loadAccounts()');
    const acc = loaded.accounts[0];
    assert.equal(acc.imap.password, '');
    assert.equal(acc.imap.passwordSet, true);
    assert.equal(acc.smtp.passwordSet, true);
    assert.doesNotMatch(JSON.stringify(loaded), /geheim/);
    // Unverändert zurückspeichern (leeres Feld) behält die Passwörter
    await call(`window.electronAPI.saveAccounts({ accounts: [${JSON.stringify(acc)}], categories: [] })`);
    const again = (await call('window.electronAPI.loadAccounts()')).accounts[0];
    assert.equal(again.imap.passwordSet, true);
    assert.equal(again.smtp.passwordSet, true);
  });

  await check('KI-Schlüssel wird nicht zurückgegeben, leeres Feld behält ihn', async () => {
    let ai = await call(`window.electronAPI.aiSaveSettings({ anthropicApiKey: 'sk-test-123' })`);
    assert.equal(ai.settings.anthropicApiKey, '');
    assert.equal(ai.settings.anthropicApiKeySet, true);
    ai = await call(`window.electronAPI.aiSaveSettings({ anthropicApiKey: '' })`);
    assert.equal(ai.settings.anthropicApiKeySet, true);
  });

  await check('Senden: Anhang per Dateipfad wird nicht gelesen, Inhalt-Anhang schon', async () => {
    fs.writeFileSync(path.join(home, 'geheim.txt'), 'SSH-PRIVATE-KEY-XYZ');
    const r = await call(`window.electronAPI.sendEmailForAccount('acc1', { to: 'x@example.com', subject: 'Test', text: 'Hallo', html: '<p>Hallo</p>',
      attachments: [{ filename: 'id_rsa', path: ${JSON.stringify(path.join(home, 'geheim.txt'))} },
                    { filename: 'ok.txt', content: '${b64('OK-INHALT')}', contentType: 'text/plain' }] })`);
    await sleep(300);
    assert.equal(r.success, true, r.error);
    assert.equal(smtp.state.data.includes('SSH-PRIVATE-KEY-XYZ') || smtp.state.data.includes(b64('SSH-PRIVATE-KEY-XYZ')), false);
    assert.equal(smtp.state.data.includes(b64('OK-INHALT')), true);
    assert.equal(smtp.authUsed('smtp-geheim'), true);
  });

  await check('Abmelden: mehrere mailto-Empfänger werden abgelehnt', async () => {
    const r = await call(`window.electronAPI.unsubscribeFromList({ listUnsubscribe: { mailto: 'mailto:a@x.ch,b@y.ch?subject=hi', oneClick: true }, accountId: 'acc1' })`);
    assert.equal(r.success, false);
  });

  await check('Abmelden: Abmelde-Mail nur nach Rückfrage (Abbrechen → nichts gesendet)', async () => {
    smtp.reset();
    const r = await call(`window.electronAPI.unsubscribeFromList({ listUnsubscribe: { mailto: 'mailto:leave@list.example?subject=unsubscribe', oneClick: true }, accountId: 'acc1' })`);
    assert.deepEqual(r, { success: false, canceled: true });
    assert.match(ctx.dialogs.at(-1).message, /leave@list\.example/);
    assert.equal(smtp.state.commands.includes('DATA'), false);
  });

  await check('Abmelden: file:-URL wird ignoriert', async () => {
    const r = await call(`window.electronAPI.unsubscribeFromList({ listUnsubscribe: { http: 'file:///etc/passwd' }, accountId: 'acc1' })`);
    assert.equal(r.success, false);
  });

  await check('Abmelden: kein POST an interne Adressen (localhost)', async () => {
    const before = ctx.externals.length;
    const r = await call(`window.electronAPI.unsubscribeFromList({ listUnsubscribe: { http: 'https://localhost/x', oneClick: true }, accountId: 'acc1' })`);
    // Statt des One-Click-POST bleibt nur der Browser — der Nutzer sieht die Seite.
    assert.equal(r.method, 'http-browser');
    assert.deepEqual(ctx.externals.slice(before), ['https://localhost/x']);
  });

  await check('Kamera/Mikrofon: keine Rechte', async () => {
    assert.equal(await js(`navigator.mediaDevices.getUserMedia({ audio: true }).then(() => 'ERLAUBT', e => e.name)`), 'NotAllowedError');
    assert.equal(await js(`navigator.permissions.query({ name: 'camera' }).then(r => r.state, e => e.name)`), 'denied');
  });

  await check('Navigation weg von der App wird blockiert', async () => {
    const before = win.webContents.getURL();
    await js(`location.href = 'file:///etc/hosts'; true`).catch(() => {});
    await sleep(800);
    assert.equal(win.webContents.getURL(), before);
  });

  await smtp.close();
};
