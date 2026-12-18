'use strict';

// Abmelden von Newslettern über List-Unsubscribe (RFC 2369, One-Click nach
// RFC 8058): per Mail, per HTTPS-POST oder im Browser — immer mit Rückfrage.

const { dialog, ipcMain, shell } = require('electron');
const security = require('../lib/security');
const { isSafePublicHttpsUrl } = require('../lib/pure');

// Gemeinsame Abhängigkeiten aus main.js — gesetzt durch init()
let getAccountById, getMainWindow, sendGraphMail, sendSmtpMail;

function init(ctx) {
  ({ getAccountById, getMainWindow, sendGraphMail, sendSmtpMail } = ctx);
}

// === LIST-UNSUBSCRIBE (RFC 2369 + RFC 8058) ===
// Drei Wege:
//   1) one-click POST an https-URL (RFC 8058) — wenn der Sender es mitsendet
//   2) GET an https-URL → im Browser öffnen (User bestätigt selbst)
//   3) mailto: → leere Mail vom aktiven Konto an den angegebenen Empfänger schicken
// SSRF-Schutz: die One-Click-URL kommt direkt aus dem List-Unsubscribe-Header
// der (nicht vertrauenswürdigen) Mail. Ohne Prüfung könnte ein Absender den
// Main-Prozess einen POST an interne Hosts (127.0.0.1, 169.254.169.254,
// LAN, Cloud-Metadaten) absetzen lassen.

ipcMain.handle('mail:unsubscribe', async (event, payload) => {
  const { listUnsubscribe, accountId } = payload || {};
  if (!listUnsubscribe || typeof listUnsubscribe !== 'object') return { success: false, error: 'Keine Unsubscribe-Information' };
  const http = typeof listUnsubscribe.http === 'string' && /^https?:\/\//i.test(listUnsubscribe.http) ? listUnsubscribe.http : null;
  const mailto = typeof listUnsubscribe.mailto === 'string' ? listUnsubscribe.mailto : null;
  const oneClick = listUnsubscribe.oneClick === true;

  // Pfad 1: One-Click POST (RFC 8058) — nur an öffentliche https-Hosts, ohne
  // Redirects (ein 307 hätte den POST an ein internes Ziel umgeleitet)
  if (http && oneClick && isSafePublicHttpsUrl(http)) {
    try {
      // v9.0: nur öffentliche Adressen (geprüft beim Verbindungsaufbau), keine Redirects
      const resp = await security.postOneClickUnsubscribe(http);
      if (resp.ok) {
        return { success: true, method: 'http-post', message: 'Erfolgreich abgemeldet' };
      }
      console.warn('[Unsubscribe] HTTP-POST scheiterte, Status:', resp.status);
    } catch (e) {
      console.warn('[Unsubscribe] HTTP-POST-Fehler, Fallback auf mailto/Browser:', e.message);
    }
  }

  // Pfad 2: mailto — genau EIN Empfänger und nur nach Bestätigung im Main-Dialog.
  // Vorher: Empfängerliste, Betreff und Text frei aus dem Mail-Header, ohne
  // Rückfrage bei One-Click → Spam/Phishing vom Konto des Nutzers.
  const unsub = mailto && accountId ? security.parseUnsubscribeMailto(mailto) : null;
  const account = unsub ? getAccountById(accountId) : null;
  if (unsub && account && (account.type === 'microsoft' || account.smtp)) {
    const fromAddr = account.type === 'microsoft'
      ? account.microsoft?.email
      : (account.smtp.fromEmail || account.smtp.username);
    const { response } = await dialog.showMessageBox(getMainWindow(), {
      type: 'question',
      buttons: ['Abbrechen', 'Abmelde-Mail senden'],
      defaultId: 1,
      cancelId: 0,
      noLink: true,
      title: 'Vom Newsletter abmelden',
      message: `Abmelde-Mail an ${unsub.to} senden?`,
      detail: `Von: ${fromAddr || '(dein Konto)'}\nBetreff: ${unsub.subject}`
        + (unsub.body ? `\n\n${unsub.body.slice(0, 300)}` : '')
        + '\n\nDie Adresse stammt aus der Newsletter-Mail. Sende nur, wenn sie zum Absender passt.'
    });
    if (response !== 1) return { success: false, canceled: true };
    try {
      const data = security.sanitizeOutgoingMail({ to: unsub.to, subject: unsub.subject, text: unsub.body });
      if (account.type === 'microsoft') await sendGraphMail(accountId, data);
      else await sendSmtpMail(account, data, 'Abmeldung');
      return { success: true, method: 'mailto', message: 'Abmeldungs-Mail gesendet an ' + unsub.to };
    } catch (e) {
      console.error('[Unsubscribe] mailto-Fehler:', e.message);
      if (!http) return { success: false, error: e.message };
    }
  }

  // Pfad 3: Fallback — Browser öffnen für User-Bestätigung (nur http/https)
  if (http) {
    try {
      await shell.openExternal(http);
      return { success: true, method: 'http-browser', message: 'Abmeldungs-Seite im Browser geöffnet' };
    } catch (e) {
      return { success: false, error: e.message };
    }
  }

  return { success: false, error: 'Keine nutzbare Unsubscribe-Methode gefunden' };
});

module.exports = { init };
