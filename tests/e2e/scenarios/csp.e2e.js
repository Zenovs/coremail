// Content-Security-Policy des gebauten Renderers: die App läuft ohne einen
// einzigen CSP-Verstoss, eingeschleuster Code (eval, Inline-Skript,
// Event-Handler, javascript:-URL) und Abrufe nach aussen dagegen nicht.
const assert = require('node:assert/strict');

module.exports.run = async ({ win, js, check, sleep }) => {
  const violations = [];
  win.webContents.on('console-message', (event) => {
    const msg = event.message || '';
    if (/Content Security Policy|Refused to/i.test(msg)) violations.push(msg.slice(0, 200));
  });
  await js('location.reload(); true');
  await sleep(3500);

  await check('App startet ohne CSP-Verstoss', async () => {
    assert.deepEqual(violations, []);
    assert.ok(await js(`document.querySelectorAll('#root *').length`) > 10);
    assert.ok(await js(`document.documentElement.getAttribute('data-mode')`));
  });

  await check('eval ist blockiert', async () => {
    assert.match(await js(`(() => { try { return String(eval('1+1')); } catch (e) { return e.name; } })()`), /EvalError/);
  });

  await check('eingeschleustes <script> läuft nicht', async () => {
    assert.equal(await js(`new Promise(r => { window.__inl = 0; const s = document.createElement('script'); s.textContent = 'window.__inl = 1'; document.head.appendChild(s); setTimeout(() => r(window.__inl), 200); })`), 0);
  });

  await check('Inline-Event-Handler läuft nicht', async () => {
    assert.equal(await js(`new Promise(r => { window.__h = 0; const d = document.createElement('div'); d.innerHTML = '<img src="x:y" onerror="window.__h=1">'; document.body.appendChild(d); setTimeout(() => { d.remove(); r(window.__h); }, 500); })`), 0);
  });

  await check('javascript:-URL läuft nicht', async () => {
    assert.equal(await js(`new Promise(r => { window.__j = 0; const a = document.createElement('a'); a.href = 'javascript:window.__j=1'; document.body.appendChild(a); a.click(); setTimeout(() => { a.remove(); r(window.__j); }, 300); })`), 0);
  });

  await check('fetch nach aussen ist blockiert', async () => {
    assert.equal(await js(`fetch('https://example.com/').then(() => 'erlaubt', () => 'blockiert')`), 'blockiert');
  });

  await check('Schriften kommen aus dem Bundle', async () => {
    assert.equal(await js(`document.fonts.load('16px "Inter"').then(f => f.length > 0)`), true);
    assert.equal(await js(`document.fonts.load('16px "JetBrains Mono"').then(f => f.length > 0)`), true);
  });
};
