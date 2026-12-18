// ─── Update-Verifikation (v9.0) ──────────────────────────────────────────────
// Ein Update wird nur installiert, wenn
//   1. das Release-Manifest (SHA256SUMS.txt) mit dem CoreMail-Release-Schlüssel
//      (Ed25519) signiert ist — die Signatur deckt auch die Versionsnummer ab,
//      damit niemand ein altes, signiertes Release als «neu» ausliefern kann;
//   2. der Dateiname exakt dem erwarteten Release-Asset entspricht;
//   3. der SHA-256 der heruntergeladenen Datei mit dem Manifest übereinstimmt.
// Der private Schlüssel liegt nur beim Herausgeber und als GitHub-Secret
// (UPDATE_SIGNING_KEY); signiert wird im Release-Workflow
// (scripts/sign-update-manifest.js). Ohne Electron-Abhängigkeit → testbar.

const crypto = require('crypto');
const path = require('path');

const UPDATE_PUBLIC_KEY_PEM = [
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEA1FQXKutrRbDebgbyW3j+bD108UJbjqHR9wqWCtv8SrY=',
  '-----END PUBLIC KEY-----',
  ''
].join('\n');

const RELEASE_DOWNLOAD_PATH = '/Zenovs/coremail/releases/download/';
const ASSET_CDN_HOSTS = new Set(['objects.githubusercontent.com', 'release-assets.githubusercontent.com']);
const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;

function isValidVersion(version) {
  return typeof version === 'string' && VERSION_RE.test(version);
}

// Genau diese Bytes werden signiert: Kopfzeile + Version + Manifest.
function manifestSigningPayload(version, sumsText) {
  return Buffer.from(`coremail-update\nversion: ${version}\n\n${sumsText}`, 'utf8');
}

function signManifest(version, sumsText, privateKey) {
  if (!isValidVersion(version)) throw new Error(`Ungültige Version: ${version}`);
  return crypto.sign(null, manifestSigningPayload(version, sumsText), privateKey).toString('base64');
}

function verifyManifestSignature(version, sumsText, signatureBase64, publicKeyPem = UPDATE_PUBLIC_KEY_PEM) {
  if (!isValidVersion(version) || typeof sumsText !== 'string' || typeof signatureBase64 !== 'string') return false;
  try {
    const signature = Buffer.from(signatureBase64.trim(), 'base64');
    if (signature.length !== 64) return false;
    return crypto.verify(null, manifestSigningPayload(version, sumsText), crypto.createPublicKey(publicKeyPem), signature);
  } catch (_) {
    return false;
  }
}

// GitHub ersetzt Leerzeichen in Asset-Namen durch Punkte; ältere Manifeste
// enthielten «CoreMail Desktop-…», die Assets heissen «CoreMail.Desktop-…».
function normalizeAssetName(name) {
  return String(name).trim().replace(/\s/g, '.');
}

function isValidUpdateAssetName(name, version) {
  if (typeof name !== 'string' || !isValidVersion(version)) return false;
  if (path.basename(name) !== name || name.includes('/') || name.includes('\\')) return false;
  const v = version.replace(/\./g, '\\.');
  return new RegExp(`^CoreMail[-.]Desktop-${v}-[A-Za-z0-9_]+\\.(AppImage|dmg|exe)$`).test(name);
}

// Hash für ein Asset aus dem Manifest (Format: «<hex64>  <dateiname>»).
function findManifestHash(sumsText, assetName) {
  if (typeof sumsText !== 'string' || typeof assetName !== 'string') return null;
  const wanted = normalizeAssetName(assetName);
  for (const line of sumsText.split(/\r?\n/)) {
    const m = line.match(/^([a-f0-9]{64}) [ *](.+)$/i);
    if (m && normalizeAssetName(m[2]) === wanted) return m[1].toLowerCase();
  }
  return null;
}

// Start-URL eines Downloads: nur Release-Assets des offiziellen Repos.
function isOfficialReleaseUrl(url, version) {
  try {
    const u = new URL(String(url));
    if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'github.com' || u.port) return false;
    if (!u.pathname.startsWith(RELEASE_DOWNLOAD_PATH)) return false;
    if (version !== undefined && !u.pathname.startsWith(`${RELEASE_DOWNLOAD_PATH}v${version}/`)) return false;
    return true;
  } catch (_) {
    return false;
  }
}

// Weiterleitungsziele: das offizielle Repo selbst oder GitHubs Asset-CDN.
function isAllowedRedirectUrl(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol !== 'https:' || u.port) return false;
    const host = u.hostname.toLowerCase();
    if (ASSET_CDN_HOSTS.has(host)) return true;
    return host === 'github.com' && u.pathname.startsWith(RELEASE_DOWNLOAD_PATH);
  } catch (_) {
    return false;
  }
}

module.exports = {
  UPDATE_PUBLIC_KEY_PEM,
  isValidVersion,
  manifestSigningPayload,
  signManifest,
  verifyManifestSignature,
  normalizeAssetName,
  isValidUpdateAssetName,
  findManifestHash,
  isOfficialReleaseUrl,
  isAllowedRedirectUrl
};
