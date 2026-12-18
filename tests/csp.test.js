// Tests für die CSP der Oberfläche (lib/csp.js, v9.0)
const test = require('node:test');
const assert = require('node:assert/strict');
const { contentSecurityPolicy } = require('../lib/csp');

const directives = (policy) => Object.fromEntries(policy.split('; ').map(d => {
  const [name, ...values] = d.split(' ');
  return [name, values];
}));

test('Produktion: Skripte nur aus der App selbst — kein inline, kein eval, keine fremden Hosts', () => {
  const p = directives(contentSecurityPolicy());
  assert.deepEqual(p['script-src'], ["'self'"]);
  assert.deepEqual(p['connect-src'], ["'self'"]);
  assert.deepEqual(p['object-src'], ["'none'"]);
  assert.deepEqual(p['base-uri'], ["'none'"]);
  assert.deepEqual(p['form-action'], ["'none'"]);
  assert.ok(!contentSecurityPolicy().includes('googleapis'), 'keine Google-Fonts-Hosts mehr');
  assert.ok(!contentSecurityPolicy().includes('unsafe-eval'));
});

test('Entwicklung: Vite-Dev-Server erlaubt, aber nur localhost:3000', () => {
  const p = directives(contentSecurityPolicy({ dev: true }));
  assert.ok(p['script-src'].includes("'unsafe-eval'"));
  assert.ok(p['connect-src'].includes('ws://localhost:3000'));
  assert.ok(p['script-src'].every(v => v.startsWith("'") || v === 'http://localhost:3000'));
});
