'use strict';

// Logbuch (v3.0.12): Ereignisse wie gesendete Mails, Regeln und Fehler,
// im Speicher gepuffert und gebündelt in den Store geschrieben.

const { app, ipcMain } = require('electron');

// Gemeinsame Abhängigkeiten aus main.js — gesetzt durch init()
let store;

function init(ctx) {
  ({ store } = ctx);
}

// ============================================================
// LOGBUCH (v3.0.12)
// ============================================================

const LOG_KEY = 'appLog';
const LOG_MAX = 2000;

// Log in-memory halten und gebündelt schreiben — store.set schreibt sonst pro
// Eintrag (z.B. pro Regel-Treffer) die komplette verschlüsselte Config synchron.
let logEntriesMem = null;
let logFlushTimer = null;
function getLogEntries() {
  if (!logEntriesMem) logEntriesMem = store.get(LOG_KEY, []);
  return logEntriesMem;
}
function flushLog() {
  if (logFlushTimer) { clearTimeout(logFlushTimer); logFlushTimer = null; }
  if (logEntriesMem) store.set(LOG_KEY, logEntriesMem);
}
app.on('before-quit', flushLog);

function addLogEntry(type, title, detail = '') {
  try {
    const entries = getLogEntries();
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).substr(2, 5)}`,
      timestamp: new Date().toISOString(),
      type,
      title,
      detail
    };
    entries.unshift(entry);
    if (entries.length > LOG_MAX) entries.splice(LOG_MAX);
    if (!logFlushTimer) logFlushTimer = setTimeout(flushLog, 3000);
  } catch (e) {
    console.error('[Log] addLogEntry error:', e.message);
  }
}

ipcMain.handle('log:add', async (event, { type, title, detail }) => {
  addLogEntry(type, title, detail || '');
  return { success: true };
});

ipcMain.handle('log:getAll', async () => {
  return { success: true, entries: getLogEntries() };
});

ipcMain.handle('log:clear', async () => {
  logEntriesMem = [];
  store.set(LOG_KEY, []);
  return { success: true };
});

module.exports = { init, addLogEntry };
