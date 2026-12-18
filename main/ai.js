'use strict';

// KI-Schicht (Mail-Assistent, v6.6.0): Einstellungen, Triage, Smart Compose.
// Provider: lokales Ollama (Standard) oder Anthropic — Mail-Inhalte gehen nur
// in die Cloud, wenn der Nutzer Anthropic ausdrücklich gewählt hat.

const { app, ipcMain } = require('electron');
const security = require('../lib/security');

// Gemeinsame Abhängigkeiten aus main.js — gesetzt durch init()
let AI_SECRET_KEYS, getMainWindow, networkErrorMessage, secretBox, store;

function init(ctx) {
  ({ AI_SECRET_KEYS, getMainWindow, networkErrorMessage, secretBox, store } = ctx);
}

// ============================================================
// AI-LAYER (Mail-Assistant)  v6.6.0
// ============================================================
// Provider-Abstraktion: lokales Ollama (default) + Anthropic Cloud-Fallback.
// Alle Mail-Inhalte gehen nur dann an die Cloud, wenn der User explizit
// Anthropic gewählt hat. Settings im store unter 'aiSettings'.

const AI_SETTINGS_KEY = 'aiSettings';
const AI_TRIAGE_KEY   = 'aiTriage'; // { "accountId|folder|uid": { category, confidence, reasoning, signals, ts } }

const AI_DEFAULT_SETTINGS = {
  provider: 'ollama',                      // 'ollama' | 'anthropic'
  ollamaEndpoint: 'http://localhost:11434',
  ollamaModel: 'llama3.1:8b',
  anthropicApiKey: '',
  anthropicModel: 'claude-haiku-4-5-20251001',
  enabled: false                           // erst aktivieren wenn konfiguriert
};

function getAiSettingsRaw() {
  return { ...AI_DEFAULT_SETTINGS, ...(store.get(AI_SETTINGS_KEY, {})) };
}

function getAiSettings() {
  const { anthropicApiKeyLocked, ...settings } = secretBox.openFields(getAiSettingsRaw(), AI_SECRET_KEYS);
  return settings;
}

const AI_SYSTEM_PROMPT = `Du bist der AI-Layer eines Mail-Clients. Du analysierst E-Mails und generierst Antworten.

Grundprinzipien:
- Transparenz: jede Einstufung und jeder Vorschlag muss begründbar sein
- User overrides everything: du schlägst vor, der User entscheidet
- Datensparsam: nur das Nötigste verarbeiten
- Sprache: antworte in der Sprache der Mail
- Keine erfundenen Fakten — wenn Info fehlt, markiere Lücken mit [...]

Antworte IMMER als valides JSON ohne Markdown-Codeblöcke und ohne Prosa drumherum.`;

// Liefert den parsed-JSON-Output. Wirft bei Fehler.
async function aiComplete({ system = '', user = '', maxTokens = 1500, temperature = 0.4 }) {
  const settings = getAiSettings();
  if (!settings.enabled) {
    throw new Error('AI ist nicht aktiviert (siehe AI-Einstellungen)');
  }

  const fullSystem = (system ? system + '\n\n' : '') + AI_SYSTEM_PROMPT;

  if (settings.provider === 'ollama') {
    const url = (settings.ollamaEndpoint || AI_DEFAULT_SETTINGS.ollamaEndpoint).replace(/\/$/, '') + '/api/chat';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60000);
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: settings.ollamaModel,
          messages: [
            { role: 'system', content: fullSystem },
            { role: 'user',   content: user }
          ],
          stream: false,
          format: 'json',
          options: { temperature, num_predict: maxTokens }
        }),
        signal: controller.signal
      });
      clearTimeout(timer);
      if (!resp.ok) throw new Error(`Ollama HTTP ${resp.status}`);
      /** @type {{ message?: { content?: string } }} */
      const data = await resp.json();
      const text = data?.message?.content || '';
      return parseAiJson(text);
    } catch (e) {
      clearTimeout(timer);
      const msg = e.name === 'AbortError'
        ? 'Ollama-Timeout (60s) — Server erreichbar?'
        : (networkErrorMessage(e).includes('ECONNREFUSED') ? `Ollama nicht erreichbar unter ${settings.ollamaEndpoint} — läuft 'ollama serve'?` : networkErrorMessage(e));
      throw new Error(msg);
    }
  }

  if (settings.provider === 'anthropic') {
    if (!settings.anthropicApiKey) throw new Error('Anthropic API-Key fehlt');
    // v6.7.0: Auto-Retry bei 429 mit Retry-After-Header (max. 1 Wiederholung,
    // damit Free-Tier-Bursts nicht sofort scheitern).
    const callOnce = async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 60000);
      try {
        const resp = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': settings.anthropicApiKey,
            'anthropic-version': '2023-06-01'
          },
          body: JSON.stringify({
            model: settings.anthropicModel,
            max_tokens: maxTokens,
            system: fullSystem,
            messages: [{ role: 'user', content: user }],
            temperature
          }),
          signal: controller.signal
        });
        clearTimeout(timer);
        return resp;
      } catch (e) {
        clearTimeout(timer);
        if (e.name === 'AbortError') throw new Error('Anthropic-Timeout (60s)');
        throw new Error(networkErrorMessage(e));
      }
    };

    let resp = await callOnce();
    if (resp.status === 429) {
      const retryAfter = parseInt(resp.headers.get('retry-after') || '0', 10);
      const waitMs = (retryAfter > 0 && retryAfter < 60 ? retryAfter : 15) * 1000;
      console.log(`[AI] Anthropic 429 — warte ${waitMs}ms und versuche erneut`);
      await new Promise(r => setTimeout(r, waitMs));
      resp = await callOnce();
    }
    if (!resp.ok) {
      const errBody = await resp.text();
      // Bei wiederholtem 429: freundlicherer Hinweis statt rohem JSON-Error
      if (resp.status === 429) {
        throw new Error('Rate-Limit erreicht — dein Anthropic-Tarif erlaubt aktuell nicht mehr Anfragen pro Minute. Tipp: Lokales Ollama nutzen für unbegrenzte Triage.');
      }
      throw new Error(`Anthropic HTTP ${resp.status}: ${errBody.slice(0, 200)}`);
    }
    /** @type {{ content?: Array<{ type: string, text?: string }> }} */
    const data = await resp.json();
    const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
    return parseAiJson(text);
  }

  throw new Error(`Unbekannter AI-Provider: ${settings.provider}`);
}

// Robustes Parsing: zieht ggf. JSON aus Markdown-Codefences, akzeptiert sowohl
// Objekt als auch Array.
function parseAiJson(text) {
  if (!text) throw new Error('Leere AI-Antwort');
  const trimmed = text.trim();
  // Codefence entfernen (manche Modelle schicken trotz Anweisung Markdown)
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch (e) {
    // Letzter Versuch: erstes { ... } oder [ ... ] greifen
    const obj = candidate.match(/\{[\s\S]*\}/);
    const arr = candidate.match(/\[[\s\S]*\]/);
    const slice = obj?.[0] || arr?.[0];
    if (slice) {
      try { return JSON.parse(slice); } catch (_) {}
    }
    throw new Error('AI-Antwort ist kein gültiges JSON: ' + candidate.slice(0, 200));
  }
}

// v9.0: API-Key bleibt im Main — der Renderer sieht nur anthropicApiKeySet
ipcMain.handle('ai:getSettings', async () => ({ success: true, settings: security.redactKeys(getAiSettingsRaw(), AI_SECRET_KEYS) }));

ipcMain.handle('ai:saveSettings', async (event, partial) => {
  // Gegen die gespeicherten Rohwerte mergen: ein gerade gesperrter
  // (versiegelter) Key bleibt so erhalten, statt überschrieben zu werden.
  const current = getAiSettingsRaw();
  const next = security.mergeKeys({ ...current, ...(partial && typeof partial === 'object' ? partial : {}) }, current, AI_SECRET_KEYS);
  // Ollama-Endpunkt nur als http(s)-URL
  if (next.ollamaEndpoint && !/^https?:\/\/[^\s]+$/i.test(String(next.ollamaEndpoint))) next.ollamaEndpoint = current.ollamaEndpoint;
  store.set(AI_SETTINGS_KEY, secretBox.sealFields(next, AI_SECRET_KEYS));
  return { success: true, settings: security.redactKeys(next, AI_SECRET_KEYS) };
});

// Verbindungstest — versucht ein triviales JSON-Echo. Schnell & günstig.
ipcMain.handle('ai:testConnection', async () => {
  try {
    const r = await aiComplete({
      user: 'Antworte nur mit {"ok": true}.',
      temperature: 0,
      maxTokens: 30
    });
    if (r && (r.ok === true || JSON.stringify(r).includes('"ok"'))) {
      return { success: true };
    }
    return { success: true, warning: 'Verbindung steht, aber unerwartete Antwort: ' + JSON.stringify(r).slice(0, 200) };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// v6.8.2: Installierte Ollama-Modelle auflisten — die Settings-Seite zeigt
// damit ein Dropdown statt Freitext (Tippfehler/nicht installierte Modelle
// endeten sonst in "Ollama HTTP 404" bei jedem AI-Aufruf).
ipcMain.handle('ai:listOllamaModels', async (event, endpoint) => {
  try {
    const base = (endpoint || getAiSettings().ollamaEndpoint || AI_DEFAULT_SETTINGS.ollamaEndpoint).replace(/\/$/, '');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const resp = await fetch(base + '/api/tags', { signal: controller.signal });
    clearTimeout(timer);
    if (!resp.ok) return { success: false, error: `HTTP ${resp.status}` };
    /** @type {{ models?: Array<{ name: string }> }} */
    const data = await resp.json();
    return { success: true, models: (data?.models || []).map(m => m.name) };
  } catch (e) {
    return { success: false, error: e.name === 'AbortError' ? 'Timeout — läuft Ollama?' : networkErrorMessage(e) };
  }
});

// ── Triage ──────────────────────────────────────────────────────────────────
// Der Triage-Cache lebt in-memory; store.set würde sonst pro Mail die komplette
// verschlüsselte Config synchron neu schreiben (blockiert den Main-Prozess).
let triageCacheMem = null;
let triageFlushTimer = null;
function getTriageCache() {
  if (!triageCacheMem) triageCacheMem = store.get(AI_TRIAGE_KEY, {});
  return triageCacheMem;
}
function flushTriageCache() {
  if (triageFlushTimer) { clearTimeout(triageFlushTimer); triageFlushTimer = null; }
  if (triageCacheMem) store.set(AI_TRIAGE_KEY, triageCacheMem);
}
function scheduleTriageFlush() {
  if (triageFlushTimer) return;
  triageFlushTimer = setTimeout(flushTriageCache, 3000);
}
function triageCacheGet(accountId, folder, uid) {
  return getTriageCache()[`${accountId}|${folder}|${uid}`] || null;
}
function triageCachePut(accountId, folder, uid, value) {
  getTriageCache()[`${accountId}|${folder}|${uid}`] = { ...value, ts: Date.now() };
  scheduleTriageFlush();
}
app.on('before-quit', flushTriageCache);

async function triageOneEmail(email) {
  const userPrompt = `Stufe diese E-Mail ein. Kategorien: urgent, important, informational, newsletter, automated.

Mail:
Von: ${email.from || ''}
An: ${email.to || ''}
Betreff: ${email.subject || ''}
Datum: ${email.date || ''}
${email.preview || email.text ? '\nVorschau:\n' + (email.preview || (email.text || '').slice(0, 800)) : ''}

Antworte exakt in diesem JSON-Format:
{
  "category": "urgent" | "important" | "informational" | "newsletter" | "automated",
  "confidence": 0.0-1.0,
  "reasoning": "ein knapper Satz mit konkreten Hinweisen aus der Mail",
  "signals": ["max 4 kurze Signal-Tags wie direct_reply, open_question, known_sender, marketing_template, automated_sender"]
}`;
  return await aiComplete({ user: userPrompt, temperature: 0.2, maxTokens: 250 });
}

ipcMain.handle('ai:triageMail', async (event, payload) => {
  try {
    const { accountId, folder, uid, email } = payload || {};
    if (!accountId || !uid || !email) return { success: false, error: 'accountId/uid/email fehlt' };
    const cached = triageCacheGet(accountId, folder, uid);
    if (cached) return { success: true, result: cached, fromCache: true };
    const result = await triageOneEmail(email);
    triageCachePut(accountId, folder, uid, result);
    return { success: true, result };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('ai:triageBatch', async (event, payload) => {
  const { items = [] } = payload || {};
  let processed = 0, fromCache = 0, errors = 0;
  const results = {};
  // v6.7.0: Pacing — bei Anthropic Free-Tier sind 5 RPM Limit. Wir pausieren
  // 13s zwischen Aufrufen → max. 4.6 RPM, sicher unter dem Limit. Bei Ollama
  // (lokal) keine Pause — das ist single-stream sequentiell schnell genug.
  const settings = getAiSettings();
  if (!settings.enabled) {
    return { success: false, error: 'AI ist nicht aktiviert — im AI-Assistent (Seitenleiste) aktivieren und Modell wählen' };
  }
  const interCallDelayMs = settings.provider === 'anthropic' ? 13000 : 0;

  for (let idx = 0; idx < items.length; idx++) {
    const it = items[idx];
    const cached = triageCacheGet(it.accountId, it.folder, it.uid);
    if (cached) {
      results[`${it.accountId}|${it.folder}|${it.uid}`] = cached;
      fromCache++;
      continue;
    }
    try {
      const r = await triageOneEmail(it.email);
      triageCachePut(it.accountId, it.folder, it.uid, r);
      results[`${it.accountId}|${it.folder}|${it.uid}`] = { ...r, ts: Date.now() };
      processed++;
      if (getMainWindow() && !getMainWindow().isDestroyed()) {
        getMainWindow().webContents.send('ai:triageProgress', { processed, total: items.length, fromCache });
      }
      // Pacing nur wenn weitere uncached-Anfragen folgen
      if (interCallDelayMs > 0 && idx < items.length - 1) {
        const remaining = items.slice(idx + 1).filter(x => !triageCacheGet(x.accountId, x.folder, x.uid));
        if (remaining.length > 0) {
          await new Promise(r => setTimeout(r, interCallDelayMs));
        }
      }
    } catch (e) {
      errors++;
      console.warn('[AI] triage error:', e.message);
      // Bei wiederholten Fehlern abbrechen — sonst geht das nie zu Ende
      if (errors >= 3) {
        return { success: false, error: e.message, processed, fromCache, errors };
      }
    }
  }
  return { success: true, processed, fromCache, errors, results };
});

ipcMain.handle('ai:getTriageMap', async (event, accountId, folder = 'INBOX') => {
  const all = getTriageCache();
  const out = {};
  const prefix = `${accountId}|${folder}|`;
  for (const k of Object.keys(all)) {
    if (k.startsWith(prefix)) out[k.slice(prefix.length)] = all[k];
  }
  return { success: true, map: out };
});

// ── Smart Compose ───────────────────────────────────────────────────────────
ipcMain.handle('ai:smartCompose', async (event, payload) => {
  try {
    const { originalEmail = {}, intent = 'custom', tone = 'neutral', length = 'medium', userHint = '' } = payload || {};
    const userPrompt = `Generiere einen Antwortvorschlag.

Original-Mail:
Von: ${originalEmail.from || ''}
Betreff: ${originalEmail.subject || ''}
${originalEmail.text ? originalEmail.text.slice(0, 3000) : ''}

Vorgaben:
- intent: ${intent}        (accept | decline | defer | ask_clarification | acknowledge | custom)
- tone:   ${tone}          (formal | neutral | casual)
- length: ${length}        (short=1-2 Sätze | medium=Absatz | long=ausführlich)
${userHint ? '- user_hint: ' + userHint : ''}

Regeln:
- Übernimm den Anrede-Stil aus der Original-Mail
- Keine erfundenen Fakten — fehlende Infos mit [...] markieren
- Bei decline: höflich aber klar, keine schwammigen Ausreden
- Bei accept: konkret bestätigen was zugesagt wird

Antworte exakt in diesem JSON-Format:
{
  "draft": "der eigentliche Antworttext, mehrzeilig erlaubt",
  "tone_used": "${tone}",
  "length_used": "${length}",
  "gaps": ["Liste fehlender Infos die der User noch ergänzen muss, leer wenn keine"]
}`;
    const result = await aiComplete({ user: userPrompt, temperature: 0.6, maxTokens: 800 });
    return { success: true, result };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

module.exports = { init, AI_SETTINGS_KEY };
