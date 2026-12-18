'use strict';

// Adressbuch (v6.9.0): lernt Adressen aus empfangenen und gesendeten Mails
// und liefert Vorschläge fürs Adressfeld.

const { app, ipcMain } = require('electron');

// Gemeinsame Abhängigkeiten aus main.js — gesetzt durch init()
let store;

function init(ctx) {
  ({ store } = ctx);
}

// ============================================================
// KONTAKTE (v6.9.0) — lernt Adressen aus empfangenen und gesendeten
// Mails und liefert Vorschläge fürs Compose-Feld (wie Outlook).
// ============================================================

const CONTACTS_KEY = 'contactsBook'; // { "mail@domain": { email, name, useCount, lastUsed } }
let contactsMem = null;
let contactsFlushTimer = null;

function getContactsBook() {
  if (!contactsMem) contactsMem = store.get(CONTACTS_KEY, {});
  return contactsMem;
}
function flushContactsBook() {
  if (contactsFlushTimer) { clearTimeout(contactsFlushTimer); contactsFlushTimer = null; }
  if (contactsMem) store.set(CONTACTS_KEY, contactsMem);
}
function scheduleContactsFlush() {
  if (contactsFlushTimer) return;
  contactsFlushTimer = setTimeout(flushContactsBook, 5000);
}
app.on('before-quit', flushContactsBook);

// "Name <mail@x>" | "mail@x" → { name, email }; Listen mit , oder ; getrennt
function parseAddressList(str) {
  return String(str || '')
    .split(/[,;]/)
    .map(s => s.trim())
    .filter(Boolean)
    .map(a => {
      const m = a.match(/^(.*?)\s*<([^>]+)>\s*$/);
      return m
        ? { name: m[1].replace(/^["']+|["']+$/g, '').trim(), email: m[2].trim() }
        : { name: '', email: a };
    })
    .filter(x => x.email.includes('@'));
}

// weight 0 = nur merken (aus Posteingang), weight >= 1 = aktiv genutzt (gesendet).
// Schreibt nur auf Disk, wenn sich tatsächlich etwas geändert hat — läuft
// sonst bei jedem Mail-Poll.
function upsertContact(email, name = '', weight = 0) {
  const key = String(email || '').toLowerCase().trim();
  if (!key || !key.includes('@') || key.length > 120) return;
  const book = getContactsBook();
  const prev = book[key];
  const cleanName = (name && name.toLowerCase() !== key ? String(name).trim() : '') || prev?.name || '';
  if (prev && weight === 0 && prev.name === cleanName) return; // nichts Neues
  book[key] = {
    email: key,
    name: cleanName,
    useCount: (prev?.useCount || 0) + weight,
    lastUsed: weight > 0 ? Date.now() : (prev?.lastUsed || Date.now())
  };
  scheduleContactsFlush();
}

function learnContactsFromEmails(emails) {
  try {
    for (const em of emails || []) {
      for (const a of parseAddressList(em.from)) upsertContact(a.email, a.name || em.fromName, 0);
    }
  } catch (_) {}
}

function learnContactsFromSend(emailData) {
  try {
    for (const field of ['to', 'cc', 'bcc']) {
      for (const a of parseAddressList(emailData?.[field])) upsertContact(a.email, a.name, 1);
    }
  } catch (_) {}
}

ipcMain.handle('contacts:suggest', async (event, query, limit = 6) => {
  const q = String(query || '').toLowerCase().trim();
  const all = Object.values(getContactsBook());
  const matches = q
    ? all.filter(cn => cn.email.includes(q) || (cn.name || '').toLowerCase().includes(q))
    : all;
  matches.sort((a, b) => (b.useCount - a.useCount) || (b.lastUsed - a.lastUsed));
  return { success: true, contacts: matches.slice(0, Math.min(limit, 20)) };
});

ipcMain.handle('contacts:list', async () => ({
  success: true,
  contacts: Object.values(getContactsBook()).sort((a, b) => (b.useCount - a.useCount) || (b.lastUsed - a.lastUsed))
}));

ipcMain.handle('contacts:remove', async (event, email) => {
  const book = getContactsBook();
  delete book[String(email || '').toLowerCase().trim()];
  scheduleContactsFlush();
  return { success: true };
});

module.exports = { init, learnContactsFromEmails, learnContactsFromSend };
