import { sanitizeEmailHtml } from './sanitizeHtml';

// Gemeinsamer Aufbau von Antwort-/Weiterleitungs-Zitaten für den Compose-Editor
// und die Inline-Antwort. Alles, was aus einer Mail stammt (Betreff, Absender,
// Text-Body), ist Angreifer-Eingabe: Text wird escaped, HTML gefiltert.

export const escapeHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

export const textToHtml = (text) => escapeHtml(text).replace(/\r\n|\r|\n/g, '<br>');

// Inhalt der Original-Mail als sicheres HTML
export const originalBodyHtml = (mail, options) => (mail?.html
  ? sanitizeEmailHtml(mail.html, options)
  : textToHtml(mail?.text || ''));

const formatDate = (date) => (date ? new Date(date).toLocaleString('de-DE') : '');

export const forwardHeaderHtml = (mail) =>
  '<p style="margin:0 0 8px 0"><strong>Weitergeleitete Nachricht</strong>'
  + `<br>Von: ${escapeHtml(mail?.from)}`
  + `<br>An: ${escapeHtml(mail?.to)}`
  + `<br>Datum: ${escapeHtml(formatDate(mail?.date))}`
  + `<br>Betreff: ${escapeHtml(mail?.subject)}</p>`;
