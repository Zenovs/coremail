// SMTP-TLS-Pflicht und versiegelte Passwörter (Linux-Schlüsselbund), über
// drei App-Starts im selben Profil:
//   seed   – kein echter Schlüsselbund (basic_text): Klartext wie bisher
//   seal   – Schlüsselbund da: Start-Migration versiegelt alle Geheimnisse
//   locked – anderer Schlüssel (Bund gesperrt/neu): Konto bleibt, Senden
//            scheitert verständlich, Speichern zerstört den alten Wert nicht
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { lanAddress, startSmtp } = require('../servers');

module.exports.phases = [
  { name: 'seed', env: { CM_FAKE_SS_BACKEND: 'basic_text' } },
  { name: 'seal', env: { CM_FAKE_SS_BACKEND: 'gnome_libsecret', CM_FAKE_SS_KEY: 'k1' } },
  { name: 'locked', env: { CM_FAKE_SS_BACKEND: 'gnome_libsecret', CM_FAKE_SS_KEY: 'k2' } }
];

module.exports.skip = () => (process.platform === 'linux' ? null : 'Versiegeln betrifft nur den Linux-Schlüsselbund');

module.exports.run = async ({ call, check, root, phase }) => {
  const Store = require(path.join(root, 'node_modules/electron-store'));
  // Die Konfigurationsdatei direkt lesen — so wie ein Angreifer mit Dateizugriff
  const rawStore = () => new Store({
    name: 'coremail-config',
    encryptionKey: crypto.createHash('sha256').update(os.homedir() + '-coremail-v2').digest('hex')
  });
  const lan = lanAddress();
  const smtp = await startSmtp({ host: lan ? '0.0.0.0' : '127.0.0.1' });
  const account = (pw) => ({
    id: 'acc1', name: 'Testkonto', type: 'imap', allowInsecureTLS: false,
    imap: { host: '127.0.0.1', port: '1', username: 'u', password: pw, tls: true },
    smtp: { host: '127.0.0.1', port: String(smtp.port), username: 'u', password: pw, secure: false, fromEmail: 'u@example.com' }
  });
  // Port des neuen Test-Servers ins Konto schreiben, Passwortfeld leer lassen (= behalten)
  const repoint = async () => {
    const acc = (await call('window.electronAPI.loadAccounts()')).accounts[0];
    await call(`window.electronAPI.saveAccounts({ accounts: [${JSON.stringify({ ...acc, smtp: { ...acc.smtp, port: String(smtp.port) } })}], categories: [] })`);
  };
  const send = () => call(`window.electronAPI.sendEmailForAccount('acc1', { to: 'x@example.com', subject: 'Test', text: 'Hallo' })`);
  const storedSmtpPassword = () => String(rawStore().get('accounts')[0].smtp.password);

  if (phase === 'seed') {
    if (lan) {
      await check('SMTP ohne STARTTLS (nicht localhost): abgelehnt, Passwort nie gesendet', async () => {
        const r = await call(`window.electronAPI.testSmtp({ host: '${lan}', port: '${smtp.port}', username: 'u', password: 'lan-geheim', secure: false })`);
        assert.equal(r.success, false);
        assert.equal(smtp.authUsed('lan-geheim'), false);
      });
    }
    await check('SMTP zu localhost ohne STARTTLS bleibt erlaubt (lokale Bridges)', async () => {
      const r = await call(`window.electronAPI.testSmtp({ host: '127.0.0.1', port: '${smtp.port}', username: 'u', password: 'lokal-geheim', secure: false })`);
      assert.equal(r.success, true, r.error);
    });
    await call(`window.electronAPI.saveAccounts({ accounts: [${JSON.stringify(account('smtp-geheim'))}], categories: [] })`);
    await call(`window.electronAPI.aiSaveSettings({ anthropicApiKey: 'sk-ant-geheim', provider: 'anthropic' })`);
    await check('ohne Schlüsselbund: gespeichert wie bisher', () => {
      const raw = JSON.stringify(rawStore().store);
      assert.equal(raw.includes('smtp-geheim'), true);
      assert.equal(raw.includes('cmss1:'), false);
    });
  }

  if (phase === 'seal') {
    await check('Start-Migration versiegelt Passwörter und KI-Schlüssel', () => {
      const raw = JSON.stringify(rawStore().store);
      assert.equal(raw.includes('smtp-geheim'), false);
      assert.equal(raw.includes('sk-ant-geheim'), false);
      assert.ok((raw.match(/cmss1:/g) || []).length >= 3);
    });
    await repoint();
    await check('Konto ändern lässt das Passwort versiegelt', () => {
      assert.match(storedSmtpPassword(), /^cmss1:/);
    });
    await check('Senden entsiegelt im Main-Prozess', async () => {
      smtp.reset();
      const r = await send();
      assert.equal(r.success, true, r.error);
      assert.equal(smtp.authUsed('smtp-geheim'), true);
    });
    await check('Renderer sieht weder Klartext noch versiegelten Wert', async () => {
      const loaded = await call('window.electronAPI.loadAccounts()');
      assert.equal(loaded.accounts[0].smtp.password, '');
      assert.equal(loaded.accounts[0].smtp.passwordSet, true);
      const ai = await call('window.electronAPI.aiGetSettings()');
      assert.equal(ai.settings.anthropicApiKeySet, true);
      assert.doesNotMatch(JSON.stringify([loaded, ai]), /cmss1:|sk-ant|geheim/);
    });
  }

  if (phase === 'locked') {
    await repoint();
    const before = storedSmtpPassword();
    let loaded;
    await check('Konto bleibt trotz gesperrtem Schlüsselbund sichtbar', async () => {
      loaded = await call('window.electronAPI.loadAccounts()');
      assert.equal(loaded.accounts[0].name, 'Testkonto');
    });
    await check('Senden scheitert mit Meldung, ohne falsches Passwort', async () => {
      smtp.reset();
      const r = await send();
      assert.equal(r.success, false);
      assert.ok(r.error);
      assert.equal(smtp.state.auth, '');
    });
    const form = { ...loaded.accounts[0], name: 'Umbenannt' };
    await check('Speichern ohne neues Passwort zerstört den versiegelten Wert nicht', async () => {
      await call(`window.electronAPI.saveAccounts({ accounts: [${JSON.stringify(form)}], categories: [] })`);
      assert.equal(storedSmtpPassword(), before);
      await call(`window.electronAPI.aiSaveSettings({ provider: 'anthropic' })`);
      assert.match(String(rawStore().get('aiSettings').anthropicApiKey), /^cmss1:/);
    });
    await check('Neues Passwort eingeben: funktioniert wieder, wird versiegelt', async () => {
      const withPw = { ...form, smtp: { ...form.smtp, password: 'neu-geheim' }, imap: { ...form.imap, password: 'neu-geheim' } };
      await call(`window.electronAPI.saveAccounts({ accounts: [${JSON.stringify(withPw)}], categories: [] })`);
      smtp.reset();
      const r = await send();
      assert.equal(r.success, true, r.error);
      assert.equal(smtp.authUsed('neu-geheim'), true);
      assert.match(storedSmtpPassword(), /^cmss1:/);
    });
  }

  await smtp.close();
};
