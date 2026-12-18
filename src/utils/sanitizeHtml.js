import DOMPurify from 'dompurify';

// Zentraler HTML-Sanitizer für alle Stellen, die Mail-/Fremd-HTML in den
// (nicht-sandboxed) Haupt-Renderer einfügen — z.B. das Reply/Forward-Zitat im
// Editor, Signaturen oder eingefügtes HTML. Ohne das würde `<img onerror=…>`
// aus einer Mail beim Antworten Code im Renderer ausführen.
//
// Formatierung (Text, Listen, Links, Bilder, Tabellen, Inline-Styles) bleibt
// erhalten. Entfernt werden Skripte, Event-Handler, Formulare, SVG/MathML und
// <style>/<link> — globales CSS aus einer Mail hätte sonst die ganze
// CoreMail-Oberfläche umgestaltet (Buttons verstecken, Felder überdecken).
//
// Eigene Instanz: Hooks anderer Stellen (EmailHtmlFrame) wirken hier nicht.
const purifier = DOMPurify(window);

const TRANSPARENT_PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
// http(s)://… und protokoll-relative //host/… (unter Windows sonst UNC/SMB)
const REMOTE_URL = /^\s*(?:https?:)?\/\//i;
const REMOTE_CSS_URL = /url\(\s*['"]?\s*(?:https?:)?\/\//i;
const REMOTE_ATTRS = ['src', 'background', 'poster'];
const STASH_PREFIX = 'data-cm-remote-';

export function sanitizeEmailHtml(dirty, { blockRemote = false } = {}) {
  if (!dirty) return '';
  const clean = purifier.sanitize(String(dirty), {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'base', 'form', 'input',
      'button', 'textarea', 'select', 'option', 'style', 'link', 'meta', 'title', 'template', 'dialog'],
    FORBID_ATTR: ['formaction', 'action', 'srcset', 'ping'],
    ALLOW_DATA_ATTR: false
  });
  return blockRemote ? stashRemoteContent(clean) : clean;
}

// <template> parst inert: Bilder darin werden nicht geladen.
const parseInert = (html) => {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  return tpl;
};

// Tracking-Schutz im Editor: externe Bilder/Hintergründe werden nicht geladen,
// sondern in data-cm-remote-* geparkt. restoreRemoteContent() stellt sie vor
// dem Senden wieder her — der Empfänger bekommt das Zitat unverändert.
function stashRemoteContent(html) {
  const tpl = parseInert(html);
  tpl.content.querySelectorAll('*').forEach(el => {
    for (const attr of REMOTE_ATTRS) {
      const value = el.getAttribute(attr);
      if (!value || !REMOTE_URL.test(value)) continue;
      el.setAttribute(STASH_PREFIX + attr, value);
      if (attr === 'src' && el.tagName === 'IMG') el.setAttribute('src', TRANSPARENT_PIXEL);
      else el.removeAttribute(attr);
    }
    const style = el.getAttribute('style');
    // CSS-Escapes (u\72l(…)) würden den Regex umgehen → solche Styles ganz parken
    if (style && (REMOTE_CSS_URL.test(style) || (style.includes('\\') && style.includes('(')))) {
      el.setAttribute(STASH_PREFIX + 'style', style);
      el.setAttribute('style', style.includes('\\') ? '' : style.replace(/url\([^)]*\)/gi, 'none'));
    }
  });
  return tpl.innerHTML;
}

export function restoreRemoteContent(html) {
  if (!html || !html.includes(STASH_PREFIX)) return html || '';
  const tpl = parseInert(html);
  tpl.content.querySelectorAll('*').forEach(el => {
    for (const attr of [...REMOTE_ATTRS, 'style']) {
      const stashed = STASH_PREFIX + attr;
      if (!el.hasAttribute(stashed)) continue;
      el.setAttribute(attr, el.getAttribute(stashed));
      el.removeAttribute(stashed);
    }
  });
  return tpl.innerHTML;
}

// Für HTML, das in den Compose-Editor geschrieben wird (Zitat, Draft, Moduswechsel):
// geparkte Inhalte zuerst zurückholen, dann frisch filtern und wieder parken.
export function toEditorHtml(html, { blockRemote = true } = {}) {
  return sanitizeEmailHtml(restoreRemoteContent(html), { blockRemote });
}

// Einstellung «Externe Bilder immer laden» (E-Mail-Einstellungen)
export function remoteContentAllowed() {
  try { return localStorage.getItem('emailSettings.alwaysLoadImages') === 'true'; } catch { return false; }
}

export default sanitizeEmailHtml;
