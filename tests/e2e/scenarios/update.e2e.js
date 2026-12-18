// Updater gegen ein vorgetäuschtes GitHub: nur ein signiertes Manifest mit
// passender Version und passendem Hash führt zur Installation. Ziel-URL und
// Dateiname bestimmt der Main-Prozess, nicht der Renderer.
//
// Signiert wird mit einem Wegwerf-Schlüssel; der Test ersetzt dafür den
// öffentlichen Schlüssel in lib/updateVerify — und prüft zuerst, dass der
// echte Schlüssel diese Signatur ablehnt.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const V = '99.0.0';
const ARCH = process.arch === 'arm64' ? 'arm64' : 'x86_64';
const NAME = `CoreMail-Desktop-${V}-${ARCH}.AppImage`;
const BASE = `https://github.com/Zenovs/coremail/releases/download/v${V}/`;
const CDN = 'https://release-assets.githubusercontent.com/github-production-release-asset/';

module.exports.skip = () => (process.platform === 'linux' ? null : 'Installationsweg nur unter Linux (AppImage) getestet');

module.exports.run = async ({ call, js, check, root, home }) => {
  const updateVerify = require(path.join(root, 'lib/updateVerify'));
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const testPublicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

  // Der Updater verlangt mindestens 1 MB — kleiner gilt als abgebrochener Download.
  const asset = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), crypto.randomBytes(2 * 1024 * 1024)]);
  const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
  const sums = `${sha(asset)}  ${NAME}\n${'e'.repeat(64)}  CoreMail-Desktop-${V}-x64.exe\n`;

  await check('Produktionsschlüssel lehnt Test-Signatur ab', () => {
    const sig = updateVerify.signManifest(V, sums, privateKey);
    assert.equal(updateVerify.verifyManifestSignature(V, sums, sig), false);
  });
  const verifyWithProductionKey = updateVerify.verifyManifestSignature;
  updateVerify.verifyManifestSignature = (version, text, sig) => verifyWithProductionKey(version, text, sig, testPublicPem);

  let scenario = 'ok';
  const requested = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, opts = {}) => {
    const url = String(input);
    requested.push(url);
    if (url.startsWith('https://api.github.com/')) {
      const names = [NAME, 'SHA256SUMS.txt'];
      if (scenario !== 'nosig') names.push('SHA256SUMS.txt.sig');
      return new Response(JSON.stringify({
        tag_name: `v${V}`, html_url: `https://github.com/Zenovs/coremail/releases/tag/v${V}`, body: 'Test',
        assets: names.map((n) => ({ name: n, browser_download_url: BASE + n }))
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.startsWith(BASE)) {
      if (opts.redirect !== 'manual') return new Response('Weiterleitung nicht manuell geprüft', { status: 500 });
      const target = scenario === 'evilredirect' ? 'https://evil.example/payload' : CDN + url.slice(BASE.length);
      return new Response(null, { status: 302, headers: { location: target } });
    }
    if (url.startsWith(CDN)) {
      const name = url.slice(CDN.length);
      if (name === 'SHA256SUMS.txt') return new Response(sums);
      if (name === 'SHA256SUMS.txt.sig') {
        if (scenario === 'badsig') return new Response(updateVerify.signManifest(V, sums + 'x', privateKey));
        if (scenario === 'replay') return new Response(updateVerify.signManifest('98.0.0', sums, privateKey));
        return new Response(updateVerify.signManifest(V, sums, privateKey));
      }
      if (name === NAME) {
        const body = scenario === 'tampered' ? Buffer.concat([asset, Buffer.from('x')]) : asset;
        return new Response(body, { headers: { 'content-length': String(body.length) } });
      }
    }
    return new Response('nicht gefunden', { status: 404 });
  };

  try {
    await check('Installieren ohne Download wird abgelehnt', async () => {
      assert.equal((await call('window.electronAPI.installUpdate()')).success, false);
    });

    await check('Update erkannt, signiert, interne URLs bleiben im Main-Prozess', async () => {
      const r = await call('window.electronAPI.checkForUpdates()');
      assert.equal(r.hasUpdate, true);
      assert.equal(r.latestVersion, V);
      assert.equal(r.signed, true);
      assert.equal('sumsUrl' in r, false);
    });

    const rejected = {
      badsig: 'falsche Signatur',
      replay: 'Signatur einer anderen Version',
      nosig: 'fehlende Signatur',
      tampered: 'manipulierte Datei',
      evilredirect: 'Weiterleitung auf fremden Host'
    };
    for (const [sc, label] of Object.entries(rejected)) {
      await check(`Download abgelehnt: ${label}`, async () => {
        scenario = sc;
        requested.length = 0;
        await call('window.electronAPI.checkForUpdates()');
        const r = await call('window.electronAPI.downloadUpdate()');
        assert.equal(r.success, false);
        assert.equal(requested.some((u) => u.includes('evil.example') && !u.startsWith(BASE)), false, 'fremder Host abgerufen');
        if (sc !== 'tampered') assert.equal(requested.some((u) => u.endsWith(NAME) && u.startsWith(CDN)), false, 'Datei trotz ungültigem Manifest geladen');
        assert.equal((await call('window.electronAPI.installUpdate()')).success, false);
      });
    }

    let downloaded;
    await check('Download ignoriert Ziel-Angaben des Renderers', async () => {
      scenario = 'ok';
      requested.length = 0;
      await call('window.electronAPI.checkForUpdates()');
      downloaded = await call(`window.electronAPI.downloadUpdate({ downloadUrl: 'https://evil.example/x', expectedFilename: '../../.bashrc', sumsUrl: 'https://evil.example/s' })`);
      assert.equal(downloaded.success, true, downloaded.error);
      assert.equal(path.basename(downloaded.filePath), NAME);
      assert.equal(requested.some((u) => u.includes('evil.example')), false);
      assert.equal(fs.existsSync(path.join(home, '.bashrc')), false);
    });

    await check('Nach dem Download veränderte Datei wird nicht installiert', async () => {
      fs.appendFileSync(downloaded.filePath, 'x');
      const r = await call(`window.electronAPI.installUpdate(${JSON.stringify('/etc/passwd')})`);
      assert.equal(r.success, false);
    });

    await check('Gültiges Update ersetzt das AppImage (ausführbar)', async () => {
      const target = path.join(home, 'installed.AppImage');
      fs.writeFileSync(target, 'alt');
      process.env.APPIMAGE = target;
      const dl = await call('window.electronAPI.downloadUpdate()');
      assert.equal(dl.success, true, dl.error);
      const inst = await call(`window.electronAPI.installUpdate('/etc/passwd')`);
      assert.equal(inst.success, true, inst.error);
      assert.equal(inst.restartRequired, true);
      assert.equal(sha(fs.readFileSync(target)), sha(asset));
      assert.equal((fs.statSync(target).mode & 0o777).toString(8), '755');
    });

    await check('Kein Kanal zum Prüfen beliebiger Dateien', async () => {
      assert.equal(await js('typeof window.electronAPI.verifyUpdateFile'), 'undefined');
    });
  } finally {
    globalThis.fetch = originalFetch;
    updateVerify.verifyManifestSignature = verifyWithProductionKey;
  }
};
