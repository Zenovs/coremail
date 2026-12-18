// Tests für lib/secretBox.js (Linux-Versiegelung der Geheimnisse, v9.0)
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { createSecretBox, isSealed } = require('../lib/secretBox');

// safeStorage-Attrappe: AES-GCM mit einem «Schlüsselbund»-Schlüssel, der
// sich wie nach einem Keyring-Reset austauschen lässt.
function fakeSafeStorage({ backend = 'gnome_libsecret', available = true } = {}) {
  const state = { key: crypto.randomBytes(32), backend, available };
  return {
    state,
    isEncryptionAvailable: () => state.available,
    getSelectedStorageBackend: () => state.backend,
    encryptString(text) {
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', state.key, iv);
      const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), body]);
    },
    decryptString(buf) {
      const d = crypto.createDecipheriv('aes-256-gcm', state.key, buf.subarray(0, 12));
      d.setAuthTag(buf.subarray(12, 28));
      return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
    }
  };
}

const ACCOUNT = { id: 'a1', imap: { host: 'imap.example.com', password: 'geheim' }, smtp: { host: 'smtp.example.com', password: 'auch-geheim' } };

test('Linux mit Schlüsselbund: Passwörter werden versiegelt und wieder geöffnet', () => {
  const box = createSecretBox({ safeStorage: fakeSafeStorage(), platform: 'linux' });
  const sealed = box.sealAccount(ACCOUNT);
  assert.ok(isSealed(sealed.imap.password));
  assert.ok(isSealed(sealed.smtp.password));
  assert.ok(!JSON.stringify(sealed).includes('geheim'));
  assert.equal(sealed.imap.host, 'imap.example.com');
  const opened = box.openAccount(sealed);
  assert.equal(opened.imap.password, 'geheim');
  assert.equal(opened.smtp.password, 'auch-geheim');
  assert.equal(opened._secretsLocked, undefined);
  // Bereits versiegelte Werte werden nicht doppelt versiegelt
  assert.equal(box.sealAccount(sealed).imap.password, sealed.imap.password);
});

test('basic_text, fehlender Schlüsselbund oder macOS/Windows: unverändert (kein Versiegeln)', () => {
  for (const opts of [
    { safeStorage: fakeSafeStorage({ backend: 'basic_text' }), platform: 'linux' },
    { safeStorage: fakeSafeStorage({ available: false }), platform: 'linux' },
    { safeStorage: fakeSafeStorage(), platform: 'darwin' },
    { safeStorage: fakeSafeStorage(), platform: 'win32' }
  ]) {
    const box = createSecretBox(opts);
    assert.equal(box.seal('geheim'), 'geheim');
    assert.deepEqual(box.sealAccount(ACCOUNT), ACCOUNT);
  }
});

test('Schlüsselbund gesperrt/zurückgesetzt: nichts geht verloren, Konto als gesperrt markiert', () => {
  const ss = fakeSafeStorage();
  const box = createSecretBox({ safeStorage: ss, platform: 'linux' });
  const sealed = box.sealAccount(ACCOUNT);
  ss.state.key = crypto.randomBytes(32); // Keyring-Reset
  const opened = box.openAccount(sealed);
  assert.equal(opened._secretsLocked, true);
  assert.equal(opened.imap.password, '');
  assert.equal(opened.imap.host, 'imap.example.com');
  // Der versiegelte Wert selbst ist unverändert und beim erneuten Versiegeln stabil
  assert.equal(box.sealAccount(sealed).imap.password, sealed.imap.password);
});

test('Versiegeln scheitert der Roundtrip → Klartext bleibt (lieber schwächer als verloren)', () => {
  const ss = fakeSafeStorage();
  ss.decryptString = () => { throw new Error('kaputt'); };
  const box = createSecretBox({ safeStorage: ss, platform: 'linux' });
  assert.equal(box.seal('geheim'), 'geheim');
});

test('Altbestand ohne Versiegelung wird unverändert gelesen; leere Werte bleiben leer', () => {
  const box = createSecretBox({ safeStorage: fakeSafeStorage(), platform: 'linux' });
  assert.deepEqual(box.openAccount(ACCOUNT), ACCOUNT);
  assert.equal(box.seal(''), '');
  assert.equal(box.seal(undefined), undefined);
});

test('sealFields/openFields für API-Keys', () => {
  const ss = fakeSafeStorage();
  const box = createSecretBox({ safeStorage: ss, platform: 'linux' });
  const sealed = box.sealFields({ provider: 'anthropic', anthropicApiKey: 'sk-ant-123' }, ['anthropicApiKey']);
  assert.ok(isSealed(sealed.anthropicApiKey));
  assert.equal(box.openFields(sealed, ['anthropicApiKey']).anthropicApiKey, 'sk-ant-123');
  ss.state.key = crypto.randomBytes(32);
  const locked = box.openFields(sealed, ['anthropicApiKey']);
  assert.equal(locked.anthropicApiKey, '');
  assert.equal(locked.anthropicApiKeyLocked, true);
});
