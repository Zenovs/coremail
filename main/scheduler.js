'use strict';

// Zeitversetztes Senden und Snooze/Erinnerungen (v6.6.0): fällige Mails
// versenden, zurückgestellte Mails zur gewählten Zeit wieder vorlegen.

const { ipcMain } = require('electron');
const security = require('../lib/security');

// Gemeinsame Abhängigkeiten aus main.js — gesetzt durch init()
let addLogEntry, getAccountById, getMainWindow, sendGraphMail, sendSmtpMail, showNotification, store;

function init(ctx) {
  ({ addLogEntry, getAccountById, getMainWindow, sendGraphMail, sendSmtpMail, showNotification, store } = ctx);
}

// ============================================================
// ZEITVERSETZTES SENDEN
// ============================================================

const SCHEDULED_KEY = 'scheduledEmails';

async function processScheduledEmails() {
  const scheduled = store.get(SCHEDULED_KEY, []);
  if (scheduled.length === 0) return;
  const now = Date.now();
  const due = scheduled.filter(e => e.sendAt <= now);
  if (due.length === 0) return;

  // v6.8.1: Fehlgeschlagene Sendungen bleiben in der Queue (bis 3 Versuche) —
  // vorher wurden sie stillschweigend entfernt und die Mail ging verloren.
  const sentIds = new Set();
  const failedIds = new Set();

  for (const email of due) {
    try {
      // v9.0: gleiche Sendewege wie beim Sofort-Versand; ältere Queue-Einträge
      // laufen nochmals durch den Filter
      const emailData = security.sanitizeOutgoingMail(email);
      let result;
      if (email.accountType === 'microsoft') {
        await sendGraphMail(email.accountId, emailData);
        result = { success: true };
      } else {
        const account = getAccountById(email.accountId);
        if (account && account.smtp) {
          await sendSmtpMail(account, emailData, `Geplant: ${emailData.subject || '(kein Betreff)'}`);
          result = { success: true };
        }
      }
      if (result?.success) {
        sentIds.add(email.id);
        addLogEntry('email_sent', `Geplant gesendet: ${email.subject || '(kein Betreff)'}`, `An: ${email.to}`);
      } else {
        failedIds.add(email.id);
      }
    } catch (e) {
      console.error('[Scheduled] send error:', e.message);
      failedIds.add(email.id);
    }
  }

  const remaining = [];
  for (const e of scheduled) {
    if (sentIds.has(e.id)) continue; // erfolgreich gesendet → raus
    if (failedIds.has(e.id)) {
      const attempts = (e.attempts || 0) + 1;
      if (attempts >= 3) {
        addLogEntry('email_error', `Geplante Mail nach 3 Versuchen verworfen: ${e.subject || '(kein Betreff)'}`, `An: ${e.to}`);
        showNotification('Geplante E-Mail fehlgeschlagen', `"${e.subject || '(kein Betreff)'}" konnte nicht gesendet werden.`, () => {
          if (getMainWindow()) { getMainWindow().show(); getMainWindow().focus(); }
        });
        continue;
      }
      // In 5 Minuten erneut versuchen
      remaining.push({ ...e, attempts, sendAt: now + 5 * 60 * 1000 });
      continue;
    }
    remaining.push(e); // noch nicht fällig
  }
  store.set(SCHEDULED_KEY, remaining);
}

ipcMain.handle('scheduled:add', async (event, emailData) => {
  const scheduled = store.get(SCHEDULED_KEY, []);
  const sendAt = Number(emailData?.sendAt);
  if (!Number.isFinite(sendAt)) return { success: false, error: 'Ungültiger Sendezeitpunkt' };
  // v9.0: nur gefilterte Mail-Felder in die Queue (keine path/href-Anhänge)
  scheduled.push({
    ...security.sanitizeOutgoingMail(emailData),
    accountId: String(emailData.accountId || ''),
    accountType: emailData.accountType === 'microsoft' ? 'microsoft' : 'imap',
    sendAt,
    id: `sch_${Date.now()}`
  });
  store.set(SCHEDULED_KEY, scheduled);
  return { success: true };
});

ipcMain.handle('scheduled:list', async () => {
  return { success: true, items: store.get(SCHEDULED_KEY, []) };
});

ipcMain.handle('scheduled:cancel', async (event, id) => {
  const scheduled = store.get(SCHEDULED_KEY, []).filter(e => e.id !== id);
  store.set(SCHEDULED_KEY, scheduled);
  return { success: true };
});

// ============================================================
// SNOOZE / ERINNERUNGEN  (v6.6.0)
// ============================================================
// Speichert pro snooze {id, accountId, folder, uid, messageId, subject, from,
// snoozedAt, wakeAt}. Beim Wake-up:
//   1) Desktop-Notification ("Erinnerung: <subject>")
//   2) IPC 'snooze:woke' an den Renderer → Inbox-Refresh
//   3) Eintrag aus der Liste entfernen → Mail erscheint wieder im Posteingang
const SNOOZE_KEY = 'snoozes';

async function processSnoozes() {
  const snoozes = store.get(SNOOZE_KEY, []);
  if (snoozes.length === 0) return;
  const now = Date.now();
  const due = snoozes.filter(s => s.wakeAt <= now);
  if (due.length === 0) return;

  for (const snz of due) {
    try {
      const subj = snz.subject || '(Kein Betreff)';
      const from = snz.from || '';
      showNotification(
        'Erinnerung',
        from ? `${subj}\nVon: ${from}` : subj,
        () => {
          if (getMainWindow() && !getMainWindow().isDestroyed()) {
            getMainWindow().show();
            getMainWindow().focus();
            getMainWindow().webContents.send('snooze:open', {
              accountId: snz.accountId, folder: snz.folder, uid: snz.uid
            });
          }
        }
      );
      addLogEntry('snooze_woke', `Erinnerung: ${subj}`, `Konto: ${snz.accountId}`);
    } catch (e) {
      console.error('[Snooze] wake error:', e.message);
    }
  }
  store.set(SNOOZE_KEY, snoozes.filter(s => s.wakeAt > now));
  if (getMainWindow() && !getMainWindow().isDestroyed()) {
    getMainWindow().webContents.send('snooze:woke', { count: due.length });
  }
}

ipcMain.handle('snooze:add', async (event, data) => {
  if (!data?.accountId || !data?.uid || !data?.wakeAt) {
    return { success: false, error: 'accountId, uid und wakeAt sind erforderlich' };
  }
  if (data.wakeAt <= Date.now()) {
    return { success: false, error: 'wakeAt muss in der Zukunft liegen' };
  }
  const snoozes = store.get(SNOOZE_KEY, []);
  // Existiert bereits eine Snooze für (accountId, folder, uid)? Dann ersetzen.
  const without = snoozes.filter(s =>
    !(s.accountId === data.accountId && s.folder === data.folder && s.uid === data.uid)
  );
  without.push({
    id: `snz_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    accountId: data.accountId,
    folder: data.folder || 'INBOX',
    uid: data.uid,
    messageId: data.messageId || null,
    subject: data.subject || '',
    from: data.from || '',
    snoozedAt: Date.now(),
    wakeAt: data.wakeAt
  });
  store.set(SNOOZE_KEY, without);
  return { success: true };
});

ipcMain.handle('snooze:list', async () => {
  const snoozes = store.get(SNOOZE_KEY, []);
  // Sortiert nach Wake-Up-Zeit aufsteigend
  return { success: true, items: snoozes.slice().sort((a, b) => a.wakeAt - b.wakeAt) };
});

// Liefert nur die Identifier — der Renderer filtert damit den Inbox-View.
ipcMain.handle('snooze:active', async () => {
  const snoozes = store.get(SNOOZE_KEY, []);
  return {
    success: true,
    items: snoozes.map(s => ({
      accountId: s.accountId, folder: s.folder, uid: s.uid, wakeAt: s.wakeAt
    }))
  };
});

ipcMain.handle('snooze:cancel', async (event, id) => {
  const snoozes = store.get(SNOOZE_KEY, []).filter(s => s.id !== id);
  store.set(SNOOZE_KEY, snoozes);
  return { success: true };
});

module.exports = { init, processScheduledEmails, SNOOZE_KEY, processSnoozes };
