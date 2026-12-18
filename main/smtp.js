'use strict';

// SMTP-Versand (v2.1.0/v9.0): Transporter pro Konto mit TLS-Pflicht,
// sofortiges Senden, Verbindungstest und Kopie im Gesendet-Ordner.

const { ipcMain } = require('electron');
const nodemailer = require('nodemailer');
const security = require('../lib/security');

// Gemeinsame Abhängigkeiten aus main.js — gesetzt durch init()
let SECRETS_LOCKED_MESSAGE, getAccountById, learnContactsFromSend, saveToSentFolder, store, storedAccountPart;

function init(ctx) {
  ({ SECRETS_LOCKED_MESSAGE, getAccountById, learnContactsFromSend, saveToSentFolder, store, storedAccountPart } = ctx);
}

// v2.1.0: SMTP-Transporter für ein Konto erstellen (mit Anzeigename-Unterstützung)
function getSmtpTransporterForAccount(account) {
  const smtp = account.smtp;
  if (account._secretsLocked && !smtp.password) throw new Error(SECRETS_LOCKED_MESSAGE);
  // v9.0: 465 = TLS, 587/25 = STARTTLS als Pflicht (requireTLS); Klartext nur zu localhost
  const transport = security.smtpTransportSecurity({ ...smtp, allowInsecureTLS: account.allowInsecureTLS });

  const transporter = nodemailer.createTransport({
    host: smtp.host,
    ...transport,
    auth: {
      user: smtp.username,
      pass: smtp.password
    },
    // v9.0: nodemailer darf keine lokalen Dateien (path) oder URLs (href) in
    // Anhänge/Bodies laden — zusätzlich zu security.sanitizeOutgoingMail
    disableFileAccess: true,
    disableUrlAccess: true,
    connectionTimeout: 15000,            // 15s to connect
    greetingTimeout:   10000,            // 10s for SMTP greeting
    socketTimeout:     30000,            // 30s per socket operation
  });

  const email = smtp.fromEmail || smtp.username;
  const displayName = account.displayName ? account.displayName.replace(/["\\\r\n]/g, '') : '';
  const fromEmail = displayName ? `"${displayName}" <${email}>` : email;

  return { transporter, fromEmail };
}

// === SMTP OPERATIONS ===

ipcMain.handle('smtp:send', async (event, rawEmailData) => {
  const smtpSettings = store.get('smtpSettings');
  const emailData = security.sanitizeOutgoingMail(rawEmailData);
  
  if (!smtpSettings) {
    return { success: false, error: 'Keine SMTP-Einstellungen konfiguriert' };
  }

  try {
    const transporter = nodemailer.createTransport({
      host: smtpSettings.host,
      ...security.smtpTransportSecurity(smtpSettings),
      auth: {
        user: smtpSettings.username,
        pass: smtpSettings.password
      },
      // Timeouts wie im Konto-Pfad — ein hängender Server liess den Send sonst endlos offen
      disableFileAccess: true,
      disableUrlAccess: true,
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 30000
    });

    const mailOptions = {
      from: smtpSettings.fromEmail || smtpSettings.username,
      to: emailData.to,
      cc: emailData.cc || undefined,
      bcc: emailData.bcc || undefined,
      subject: emailData.subject,
      text: emailData.text,
      html: emailData.html,
      attachments: emailData.attachments
    };

    await transporter.sendMail(mailOptions);
    return { success: true, message: 'E-Mail erfolgreich gesendet!' };
  } catch (error) {
    console.error('SMTP Fehler:', error);
    return { success: false, error: security.describeTransportError(error) };
  }
});

// Send email for specific account
// v1.10.0: OAuth2 support for SMTP
// v9.0: ein SMTP-Sendeweg für sofortige und zeitversetzte Mails (vorher drei
// Kopien). emailData ist bereits durch security.sanitizeOutgoingMail gelaufen.
async function sendSmtpMail(account, emailData, context = '') {
  // Signature is inserted by the frontend into the editor; use body as-is.
  const finalHtml = emailData.html || `<p>${(emailData.text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '</p><p>')}</p>`;
  const { transporter, fromEmail: defaultFrom } = getSmtpTransporterForAccount(account);

  // v2.8.2: Allow per-email sender name override
  let fromEmail = defaultFrom;
  if (emailData.fromName !== undefined) {
    const emailAddr = account.smtp.fromEmail || account.smtp.username;
    fromEmail = emailData.fromName ? `"${emailData.fromName}" <${emailAddr}>` : emailAddr;
  }

  const mailOptions = {
    from: fromEmail,
    to: emailData.to,
    cc: emailData.cc || undefined,
    bcc: emailData.bcc || undefined,
    subject: emailData.subject,
    text: emailData.text || '',
    html: finalHtml,
    attachments: emailData.attachments,
    // Threading headers — set when replying/forwarding
    ...(emailData.inReplyTo  && { inReplyTo:  emailData.inReplyTo }),
    ...(emailData.references && { references: emailData.references }),
  };

  const sendInfo = await transporter.sendMail(mailOptions);
  // v6.9.0: Empfänger fürs Adress-Autocomplete merken
  learnContactsFromSend(emailData);
  // v2.8.4: Kopie in den IMAP-Gesendet-Ordner — fire-and-forget, damit die
  // Sende-Antwort nicht am Upload der Anhänge hängt.
  saveToSentFolder(account, mailOptions, context || emailData.subject || '(kein Betreff)', sendInfo?.messageId);
  return sendInfo;
}

// Send email for specific account
// v1.10.0: OAuth2 support for SMTP
ipcMain.handle('smtp:sendForAccount', async (event, accountId, emailData) => {
  const account = getAccountById(accountId);
  if (!account) {
    return { success: false, error: 'Konto nicht gefunden' };
  }
  try {
    await sendSmtpMail(account, security.sanitizeOutgoingMail(emailData));
    return { success: true, message: 'E-Mail erfolgreich gesendet!' };
  } catch (error) {
    console.error('SMTP Fehler:', error);
    return { success: false, error: security.describeTransportError(error) };
  }
});

ipcMain.handle('smtp:test', async (event, settings) => {
  try {
    const transporter = nodemailer.createTransport({
      host: settings.host,
      ...security.smtpTransportSecurity(settings),
      auth: {
        user: settings.username,
        pass: settings.passwordFromImap && !settings.password
          ? security.resolveTestPassword({}, storedAccountPart(settings.accountId, 'imap'))
          : security.resolveTestPassword(settings, storedAccountPart(settings.accountId, 'smtp'))
      },
      connectionTimeout: 15000,
      greetingTimeout: 10000,
      socketTimeout: 30000
    });

    await transporter.verify();
    return { success: true, message: 'SMTP-Verbindung erfolgreich!' };
  } catch (error) {
    return { success: false, error: security.describeTransportError(error) };
  }
});

module.exports = { init, getSmtpTransporterForAccount, sendSmtpMail };
