// Tests für die Update-Verifikation (lib/updateVerify.js, v9.0)
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const {
  UPDATE_PUBLIC_KEY_PEM, signManifest, verifyManifestSignature,
  isValidUpdateAssetName, findManifestHash, isOfficialReleaseUrl, isAllowedRedirectUrl
} = require('../lib/updateVerify');

const SUMS = [
  `${'a'.repeat(64)}  CoreMail-Desktop-9.0.0-x86_64.AppImage`,
  `${'b'.repeat(64)}  CoreMail-Desktop-9.0.0-x64.exe`,
  `${'c'.repeat(64)} *CoreMail Desktop-9.0.0-arm64.dmg`,
  ''
].join('\n');

const keys = crypto.generateKeyPairSync('ed25519');
const testPublicPem = keys.publicKey.export({ type: 'spki', format: 'pem' });

test('verifyManifestSignature: gültige Signatur wird akzeptiert', () => {
  const sig = signManifest('9.0.0', SUMS, keys.privateKey);
  assert.equal(verifyManifestSignature('9.0.0', SUMS, sig, testPublicPem), true);
  assert.equal(verifyManifestSignature('9.0.0', SUMS, `${sig}\n`, testPublicPem), true);
});

test('verifyManifestSignature: verändertes Manifest, andere Version oder fremder Schlüssel scheitern', () => {
  const sig = signManifest('9.0.0', SUMS, keys.privateKey);
  assert.equal(verifyManifestSignature('9.0.0', SUMS.replace('a'.repeat(64), 'd'.repeat(64)), sig, testPublicPem), false);
  // Ein altes, korrekt signiertes Release darf nicht als neue Version gelten
  assert.equal(verifyManifestSignature('9.0.1', SUMS, sig, testPublicPem), false);
  // Signatur mit einem fremden Schlüssel gegen den eingebauten Release-Schlüssel
  assert.equal(verifyManifestSignature('9.0.0', SUMS, sig), false);
  assert.equal(verifyManifestSignature('9.0.0', SUMS, 'kein-base64', testPublicPem), false);
  assert.equal(verifyManifestSignature('9.0.0', SUMS, '', testPublicPem), false);
  assert.equal(verifyManifestSignature('../9', SUMS, sig, testPublicPem), false);
});

test('UPDATE_PUBLIC_KEY_PEM ist ein gültiger Ed25519-Schlüssel', () => {
  const key = crypto.createPublicKey(UPDATE_PUBLIC_KEY_PEM);
  assert.equal(key.asymmetricKeyType, 'ed25519');
});

test('isValidUpdateAssetName: nur erwartete Release-Dateien der passenden Version', () => {
  assert.equal(isValidUpdateAssetName('CoreMail-Desktop-9.0.0-x86_64.AppImage', '9.0.0'), true);
  assert.equal(isValidUpdateAssetName('CoreMail-Desktop-9.0.0-arm64.dmg', '9.0.0'), true);
  assert.equal(isValidUpdateAssetName('CoreMail.Desktop-9.0.0-x64.exe', '9.0.0'), true);
  assert.equal(isValidUpdateAssetName('CoreMail-Desktop-8.3.2-x86_64.AppImage', '9.0.0'), false);
  assert.equal(isValidUpdateAssetName('../CoreMail-Desktop-9.0.0-x64.exe', '9.0.0'), false);
  assert.equal(isValidUpdateAssetName('CoreMail-Desktop-9.0.0-x64.exe/../../x', '9.0.0'), false);
  assert.equal(isValidUpdateAssetName('CoreMail-Desktop-9.0.0-x64.desktop', '9.0.0'), false);
  assert.equal(isValidUpdateAssetName('CoreMail-Desktop-9a0a0-x64.exe', '9.0.0'), false);
  assert.equal(isValidUpdateAssetName('CoreMail-Desktop-9.0.0-x64.exe', 'x'), false);
});

test('findManifestHash: exakter Name, Binärmodus und GitHubs Punkt-statt-Leerzeichen', () => {
  assert.equal(findManifestHash(SUMS, 'CoreMail-Desktop-9.0.0-x86_64.AppImage'), 'a'.repeat(64));
  assert.equal(findManifestHash(SUMS, 'CoreMail-Desktop-9.0.0-x64.exe'), 'b'.repeat(64));
  // Asset heisst bei GitHub «CoreMail.Desktop-…», im Manifest steht «CoreMail Desktop-…»
  assert.equal(findManifestHash(SUMS, 'CoreMail.Desktop-9.0.0-arm64.dmg'), 'c'.repeat(64));
  assert.equal(findManifestHash(SUMS, 'CoreMail-Desktop-9.0.0-arm64.AppImage'), null);
  assert.equal(findManifestHash(SUMS, 'x86_64.AppImage'), null);
  assert.equal(findManifestHash(null, 'x'), null);
});

test('isOfficialReleaseUrl: nur Release-Downloads des offiziellen Repos und der erwarteten Version', () => {
  const url = 'https://github.com/Zenovs/coremail/releases/download/v9.0.0/CoreMail-Desktop-9.0.0-x64.exe';
  assert.equal(isOfficialReleaseUrl(url), true);
  assert.equal(isOfficialReleaseUrl(url, '9.0.0'), true);
  assert.equal(isOfficialReleaseUrl(url, '9.0.1'), false);
  assert.equal(isOfficialReleaseUrl('https://github.com/Zenovs/coremail/archive/x.zip'), false);
  assert.equal(isOfficialReleaseUrl('https://github.com/attacker/coremail/releases/download/v9.0.0/x'), false);
  assert.equal(isOfficialReleaseUrl('http://github.com/Zenovs/coremail/releases/download/v9.0.0/x'), false);
  assert.equal(isOfficialReleaseUrl('https://github.com:8443/Zenovs/coremail/releases/download/v9.0.0/x'), false);
  assert.equal(isOfficialReleaseUrl('https://release-assets.githubusercontent.com/x'), false);
  assert.equal(isOfficialReleaseUrl('https://github.com.evil.com/Zenovs/coremail/releases/download/v9.0.0/x'), false);
  assert.equal(isOfficialReleaseUrl(null), false);
});

test('isAllowedRedirectUrl: nur GitHubs Asset-CDN oder das offizielle Repo', () => {
  assert.equal(isAllowedRedirectUrl('https://release-assets.githubusercontent.com/github-production-release-asset/1'), true);
  assert.equal(isAllowedRedirectUrl('https://objects.githubusercontent.com/x'), true);
  assert.equal(isAllowedRedirectUrl('https://github.com/Zenovs/coremail/releases/download/v9.0.0/x'), true);
  assert.equal(isAllowedRedirectUrl('https://github.com/attacker/repo/releases/download/v9.0.0/x'), false);
  assert.equal(isAllowedRedirectUrl('http://release-assets.githubusercontent.com/x'), false);
  assert.equal(isAllowedRedirectUrl('https://evil.com/x'), false);
  assert.equal(isAllowedRedirectUrl('https://githubusercontent.com.evil.com/x'), false);
  assert.equal(isAllowedRedirectUrl('file:///etc/passwd'), false);
});
