'use strict';

// Mail-Regeln / Filter (v6.6.0): Bedingungen auf neue Mails anwenden —
// als gelesen markieren, verschieben, löschen oder zurückstellen (Snooze).

const { ipcMain } = require('electron');
const imapClient = require('../lib/imapClient');
const { matchRule } = require('../lib/pure');

// Gemeinsame Abhängigkeiten aus main.js — gesetzt durch init()
let SNOOZE_KEY, addLogEntry, getAccountById, gid, graphRequest, store, withImapAccount;

function init(ctx) {
  ({ SNOOZE_KEY, addLogEntry, getAccountById, gid, graphRequest, store, withImapAccount } = ctx);
}

// ============================================================
// MAIL-REGELN / FILTER  (v6.6.0)
// ============================================================
// Regel-Schema:
// {
//   id, name, enabled, appliesToAccount: 'all' | accountId,
//   matchAll: bool,                              // true=AND, false=OR
//   conditions: [{ field, op, value }],          // field: from|to|subject; op: contains|equals|startsWith|endsWith
//   actions: [{ type, ...params }],              // type: markRead|moveToFolder|delete|snoozeHours
// }
//
// Ausführung: nach jedem fetchEmailsForAccount/graph:fetchEmails über die
// neu geladenen Mails laufen. processedRulesCache verhindert, dass dieselbe
// UID mehrfach in einer App-Session verarbeitet wird (cache resettet beim
// Neustart — Aktionen sind grösstenteils idempotent oder löschen die Quelle).
const RULES_KEY = 'mailRules';
const processedRulesCache = new Set(); // "accountId|folder|uid"
const PROCESSED_RULES_MAX = 20000; // Obergrenze — sonst wächst der Set über eine lange Session unbegrenzt

// Regeln in-memory cachen — store.get entschlüsselt sonst bei jedem Fetch die
// komplette Config. Invalidiert bei rules:save/delete.
let rulesCache = null;
function getRules() {
  if (!rulesCache) rulesCache = store.get(RULES_KEY, []);
  return rulesCache;
}



// IMAP-Aktion ausführen. Liefert { removed: bool, seen?: bool } — removed
// bedeutet, die Mail soll aus dem zurückgegebenen Listen-Array entfernt werden
// (verschoben oder gelöscht).
async function applyImapRuleAction(client, account, folder, email, action) {
  try {
    const uid = String(imapClient.toUid(email.uid));
    if (action.type === 'markRead') {
      await client.messageFlagsAdd(uid, ['\\Seen'], { uid: true });
      return { seen: true };
    }
    if (action.type === 'delete') {
      // v9.0: UID EXPUNGE — nur diese Mail
      await client.messageDelete(uid, { uid: true });
      return { removed: true };
    }
    if (action.type === 'moveToFolder' && action.folder && action.folder !== folder) {
      await client.messageMove(uid, action.folder, { uid: true });
      return { removed: true };
    }
    if (action.type === 'snoozeHours' && action.hours > 0) {
      const snoozes = store.get(SNOOZE_KEY, []);
      const without = snoozes.filter(s =>
        !(s.accountId === account.id && s.folder === folder && s.uid === email.uid)
      );
      without.push({
        id: `snz_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        accountId: account.id, folder, uid: email.uid,
        messageId: email.messageId || null,
        subject: email.subject || '', from: email.from || '',
        snoozedAt: Date.now(),
        wakeAt: Date.now() + action.hours * 3600 * 1000
      });
      store.set(SNOOZE_KEY, without);
      return { removed: true }; // aus der Liste verstecken bis Wake-up
    }
  } catch (e) {
    console.warn(`[Rules] IMAP-Action ${action.type} fehlgeschlagen:`, e.message);
  }
  return {};
}

// Graph-Aktion. Reuse existing graphRequest.
async function applyGraphRuleAction(account, folder, email, action) {
  try {
    if (action.type === 'markRead') {
      await graphRequest(account.id, 'PATCH', `/me/messages/${gid(email.uid)}`, { isRead: true });
      return { seen: true };
    }
    if (action.type === 'delete') {
      await graphRequest(account.id, 'DELETE', `/me/messages/${gid(email.uid)}`);
      return { removed: true };
    }
    if (action.type === 'moveToFolder' && action.folder && action.folder !== folder) {
      // Bei Graph ist action.folder die Folder-ID
      await graphRequest(account.id, 'POST', `/me/messages/${gid(email.uid)}/move`, { destinationId: action.folder });
      return { removed: true };
    }
    if (action.type === 'snoozeHours' && action.hours > 0) {
      const snoozes = store.get(SNOOZE_KEY, []);
      const without = snoozes.filter(s =>
        !(s.accountId === account.id && s.folder === folder && s.uid === email.uid)
      );
      without.push({
        id: `snz_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        accountId: account.id, folder, uid: email.uid,
        messageId: email.messageId || null,
        subject: email.subject || '', from: email.from || '',
        snoozedAt: Date.now(),
        wakeAt: Date.now() + action.hours * 3600 * 1000
      });
      store.set(SNOOZE_KEY, without);
      return { removed: true };
    }
  } catch (e) {
    console.warn(`[Rules] Graph-Action ${action.type} fehlgeschlagen:`, e.message);
  }
  return {};
}

// Filter Mails durch Regeln. Liefert die bereinigte Liste zurück (ohne
// move/delete-betroffene Einträge, mit aktualisiertem .seen-Flag).
async function runRulesOnFetchedEmails(account, folder, emails, kind, imapConnection = null, opts = {}) {
  const allRules = getRules();
  const accountRules = allRules.filter(r =>
    r.enabled !== false &&
    (r.appliesToAccount === 'all' || r.appliesToAccount === account.id)
  );
  if (accountRules.length === 0) return emails;

  const force = !!opts.force;
  const out = [];
  let appliedCount = 0;
  for (const email of emails) {
    const cacheKey = `${account.id}|${folder}|${email.uid}`;
    if (!force && processedRulesCache.has(cacheKey)) {
      out.push(email);
      continue;
    }
    let removed = false;
    let updatedEmail = email;
    for (const rule of accountRules) {
      if (!matchRule(email, rule)) continue;
      for (const action of (rule.actions || [])) {
        const res = kind === 'graph'
          ? await applyGraphRuleAction(account, folder, email, action)
          : await applyImapRuleAction(imapConnection, account, folder, email, action);
        if (res.seen) updatedEmail = { ...updatedEmail, seen: true };
        if (res.removed) { removed = true; break; }
      }
      if (removed) break;
    }
    processedRulesCache.add(cacheKey);
    if (removed) {
      appliedCount++;
      addLogEntry('rule_applied', `Regel auf Mail angewendet`, `${updatedEmail.subject || '(kein Betreff)'} — ${updatedEmail.from || ''}`);
    } else {
      out.push(updatedEmail);
    }
  }
  if (appliedCount > 0) console.log(`[Rules] ${appliedCount} Mail(s) durch Regeln verschoben/gelöscht/gesnoozt in ${folder}`);
  if (processedRulesCache.size > PROCESSED_RULES_MAX) {
    // Älteste Einträge verwerfen (Set iteriert in Einfüge-Reihenfolge)
    const it = processedRulesCache.values();
    const drop = Math.floor(PROCESSED_RULES_MAX / 4);
    for (let i = 0; i < drop; i++) processedRulesCache.delete(it.next().value);
  }
  return out;
}

ipcMain.handle('rules:list', async () => ({ success: true, items: getRules() }));

ipcMain.handle('rules:save', async (event, rule) => {
  if (!rule || !Array.isArray(rule.conditions) || !Array.isArray(rule.actions)) {
    return { success: false, error: 'Ungültige Regel' };
  }
  const all = store.get(RULES_KEY, []);
  if (rule.id) {
    const idx = all.findIndex(r => r.id === rule.id);
    if (idx >= 0) all[idx] = rule;
    else all.push(rule);
  } else {
    rule.id = `rule_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    all.push(rule);
  }
  store.set(RULES_KEY, all);
  rulesCache = all;
  // Cache leeren — neue/geänderte Regeln sollen beim nächsten Fetch greifen
  processedRulesCache.clear();
  return { success: true, rule };
});

ipcMain.handle('rules:delete', async (event, id) => {
  const remaining = store.get(RULES_KEY, []).filter(r => r.id !== id);
  store.set(RULES_KEY, remaining);
  rulesCache = remaining;
  return { success: true };
});

// Regeln auf den aktuellen Posteingang eines Kontos anwenden — nützlich nach
// dem Anlegen einer neuen Regel.
ipcMain.handle('rules:applyNow', async (event, accountId, folder = 'INBOX') => {
  const account = getAccountById(accountId);
  if (!account) return { success: false, error: 'Konto nicht gefunden' };

  // processedRulesCache für dieses Konto+Folder leeren, damit die Regeln greifen
  for (const key of Array.from(processedRulesCache)) {
    if (key.startsWith(`${accountId}|${folder}|`)) processedRulesCache.delete(key);
  }

  if (account.type === 'microsoft') {
    try {
      const data = await graphRequest(accountId, 'GET',
        `/me/mailFolders/${gid(folder === 'INBOX' ? 'inbox' : folder)}/messages?$select=id,subject,from,toRecipients,ccRecipients,isRead&$top=200`
      );
      const emails = (data.value || []).map(m => ({
        uid: m.id,
        subject: m.subject || '',
        from: m.from?.emailAddress?.address || '',
        to: (m.toRecipients || []).map(r => r.emailAddress?.address).filter(Boolean).join(', '),
        cc: (m.ccRecipients || []).map(r => r.emailAddress?.address).filter(Boolean).join(', '),
        seen: m.isRead
      }));
      const before = emails.length;
      const after = await runRulesOnFetchedEmails(account, folder, emails, 'graph', null, { force: true });
      return { success: true, total: before, applied: before - after.length };
    } catch (e) {
      return { success: false, error: e.message };
    }
  }

  // IMAP
  try {
    return await withImapAccount(account, (client) => imapClient.withMailbox(client, folder, async (mailbox) => {
      const messages = mailbox?.exists
        ? await client.fetchAll('1:*', { uid: true, flags: true, envelope: true })
        : [];
      const emails = messages.map((msg) => {
        const env = msg.envelope || {};
        return {
          uid: msg.uid,
          subject: env.subject || '',
          from: imapClient.formatAddress(env.from?.[0]),
          to: imapClient.formatAddressList(env.to),
          cc: imapClient.formatAddressList(env.cc),
          seen: imapClient.hasFlag(msg, '\\Seen')
        };
      });
      const before = emails.length;
      const after = await runRulesOnFetchedEmails(account, folder, emails, 'imap', client, { force: true });
      return { success: true, total: before, applied: before - after.length };
    }));
  } catch (e) {
    return { success: false, error: imapClient.imapErrorMessage(e) };
  }
});

module.exports = { init, runRulesOnFetchedEmails };
