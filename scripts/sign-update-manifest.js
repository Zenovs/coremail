#!/usr/bin/env node
// Signiert dist/SHA256SUMS.txt für die In-App-Update-Prüfung (v9.0).
//
//   UPDATE_SIGNING_KEY="$(cat update-signing-key.pem)" \
//     node scripts/sign-update-manifest.js <version> <SHA256SUMS.txt>
//
// Schreibt <SHA256SUMS.txt>.sig (Base64, Ed25519) und prüft die Signatur
// danach gegen den in der App eingebauten öffentlichen Schlüssel — passt das
// Secret nicht zum Schlüssel in lib/updateVerify.js, bricht der Release ab,
// statt ein Release zu veröffentlichen, das keine App installieren würde.

const crypto = require('crypto');
const fs = require('fs');
const { signManifest, verifyManifestSignature, findManifestHash } = require('../lib/updateVerify');

function fail(message) {
  console.error(`[sign-update-manifest] ${message}`);
  process.exit(1);
}

const [version, sumsPath] = process.argv.slice(2);
if (!version || !sumsPath) fail('Aufruf: sign-update-manifest.js <version> <SHA256SUMS.txt>');
if (!process.env.UPDATE_SIGNING_KEY) fail('UPDATE_SIGNING_KEY ist nicht gesetzt — Release wird nicht signiert.');

const sumsText = fs.readFileSync(sumsPath, 'utf8');
const lines = sumsText.split(/\r?\n/).filter(Boolean);
if (lines.length === 0) fail('Manifest ist leer.');
for (const line of lines) {
  const name = line.replace(/^[a-f0-9]{64} [ *]/i, '');
  if (name === line || !findManifestHash(sumsText, name)) fail(`Ungültige Manifest-Zeile: ${line}`);
  if (/\s/.test(name)) fail(`Dateiname mit Leerzeichen im Manifest: «${name}» (artifactName prüfen)`);
}

const privateKey = crypto.createPrivateKey(process.env.UPDATE_SIGNING_KEY);
const signature = signManifest(version, sumsText, privateKey);
if (!verifyManifestSignature(version, sumsText, signature)) {
  fail('Signatur passt nicht zum öffentlichen Schlüssel in lib/updateVerify.js.');
}
fs.writeFileSync(`${sumsPath}.sig`, `${signature}\n`);
console.log(`[sign-update-manifest] ${sumsPath}.sig geschrieben (v${version}, ${lines.length} Dateien).`);
