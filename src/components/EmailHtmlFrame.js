import React, { useRef, useCallback, useState, useMemo, useEffect } from 'react';
import DOMPurify from 'dompurify';

// Eigene Instanz — Hooks hier beeinflussen den zentralen Sanitizer nicht
const purifier = DOMPurify(window);

const TRANSPARENT_PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
// http(s)://… und protokoll-relative //host/… (Windows: sonst UNC/SMB-Zugriff)
const REMOTE_URL = /^\s*(?:https?:)?\/\//i;
const REMOTE_CSS_URL = /url\(\s*['"]?\s*(?:https?:)?\/\//i;
const SAFE_LINK = /^\s*(?:https?:|mailto:|tel:)/i;

/**
 * Renders email HTML content in an isolated iframe so that any CSS
 * contained in the email (e.g. <style> tags, body rules) cannot leak
 * into the CoreMail UI.
 *
 * Security:
 * - HTML wird mit DOMPurify gegen XSS sanitized.
 * - Externe http(s)-Bilder werden per default geblockt (Tracking-Schutz),
 *   data:-Bilder (eingebettete Anhänge) bleiben erhalten.
 * - Sandbox-Iframe blockt Skripte und Forms zusätzlich.
 * - v9.0: CSP im iframe-Dokument (default-src 'none'): blockt externe Inhalte
 *   unabhängig vom Element (video poster, background=, @import, Fonts …) —
 *   die Regex-Ersetzung unten zählt nur noch für den Hinweis-Banner.
 * - v9.0: Links zeigen ihr echtes Ziel als Tooltip (Schutz vor Link-Spoofing).
 */
function EmailHtmlFrame({ html, fontFamily }) {
  const iframeRef = useRef(null);
  const [imagesAllowed, setImagesAllowed] = useState(false);

  // App-weites Setting "Externe Bilder immer laden" beachten
  const alwaysLoadImages = (() => {
    try { return localStorage.getItem('emailSettings.alwaysLoadImages') === 'true'; } catch { return false; }
  })();

  // Reset image-allow flag wenn andere Mail geladen wird
  useEffect(() => {
    setImagesAllowed(alwaysLoadImages);
  }, [html, alwaysLoadImages]);

  // Sanitize font (CSS injection guard)
  const font = (fontFamily || 'Arial, sans-serif').replace(/[;"'{}\\]/g, '');

  // 1) DOMPurify: Sanitize HTML, lasse alle visuellen Elemente, blocke Scripts/Events
  // 2) Externe Bilder: Wenn nicht erlaubt, src durch transparentes 1px-Pixel ersetzen, Original in data-blocked-src merken
  const { sanitized, blockedImageCount } = useMemo(() => {
    if (!html) return { sanitized: '', blockedImageCount: 0 };

    let blockedCount = 0;

    purifier.removeAllHooks();
    purifier.addHook('uponSanitizeAttribute', (node, data) => {
      if (imagesAllowed || !data.attrValue) return; // User hat externe Bilder freigegeben
      // Tracking-Schutz auch für CSS: background:url(http://tracker) & Co.
      if (data.attrName === 'style') {
        if (REMOTE_CSS_URL.test(data.attrValue)) {
          blockedCount++;
          data.attrValue = data.attrValue.replace(/url\([^)]*\)/gi, 'none');
        }
        return;
      }
      if (!['src', 'background', 'poster'].includes(data.attrName)) return;
      if (!REMOTE_URL.test(data.attrValue)) return; // data:-Bilder (eingebettete Anhänge) bleiben
      blockedCount++;
      if (node.tagName === 'IMG' && data.attrName === 'src') {
        // 1×1 transparent gif als Platzhalter
        node.setAttribute('data-blocked-src', data.attrValue);
        data.attrValue = TRANSPARENT_PIXEL;
      } else {
        data.keepAttr = false;
      }
    });
    // <style>-Blöcke mit externem url()/@import ebenfalls entschärfen
    purifier.addHook('uponSanitizeElement', (node) => {
      if (node.nodeName === 'STYLE' && !imagesAllowed && node.textContent && (REMOTE_CSS_URL.test(node.textContent) || /@import/i.test(node.textContent))) {
        blockedCount++;
        node.textContent = node.textContent
          .replace(/url\([^)]*\)/gi, 'none')
          .replace(/@import[^;]*;?/gi, '');
      }
    });
    // Link-Spoofing: echtes Ziel beim Überfahren zeigen (überschreibt Absender-title)
    purifier.addHook('afterSanitizeAttributes', (node) => {
      if ((node.tagName === 'A' || node.tagName === 'AREA') && node.hasAttribute('href')) {
        const href = node.getAttribute('href');
        if (SAFE_LINK.test(href)) node.setAttribute('title', href.trim());
      }
    });

    const clean = purifier.sanitize(html, {
      WHOLE_DOCUMENT: false,
      ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|tel|cid|data):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
      FORBID_TAGS: ['script', 'object', 'embed', 'base', 'form', 'input', 'button', 'textarea'],
      FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'onfocus', 'onmouseenter', 'srcset'],
      ADD_ATTR: ['target', 'data-blocked-src']
    });
    purifier.removeAllHooks();
    return { sanitized: clean, blockedImageCount: blockedCount };
  }, [html, imagesAllowed]);

  const srcDoc = `<!DOCTYPE html>
<html>
<head>
<meta http-equiv="Content-Security-Policy" content="${imagesAllowed
  ? "default-src 'none'; style-src 'unsafe-inline'; img-src data: https: http:; font-src data: https:"
  : "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:"}">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  html, body {
    margin: 0;
    padding: 4px 0 16px 0;
    font-family: ${font};
    font-size: 14px;
    line-height: 1.5;
    word-break: break-word;
    overflow-x: hidden;
    background: white;
    color: #111;
  }
  img { max-width: 100%; height: auto; }
  img[data-blocked-src] {
    background: #f3f4f6;
    border: 1px dashed #d1d5db;
    min-width: 32px;
    min-height: 32px;
  }
  a { color: #0f6cbd; }
  pre, code { white-space: pre-wrap; word-break: break-all; }
</style>
</head>
<body>${sanitized}</body>
</html>`;

  const handleLoad = useCallback(() => {
    const iframe = iframeRef.current;
    if (!iframe) return;
    try {
      const doc = iframe.contentDocument;
      const body = doc?.body;
      if (body) {
        iframe.style.height = (body.scrollHeight + 8) + 'px';

        // Links im Browser öffnen statt im iframe navigieren.
        // Event-Delegation statt once:true — sonst navigierte ein zweiter Klick
        // auf denselben Link ungehindert im iframe (Tracking/IP-Leak).
        body.addEventListener('click', (e) => {
          // area: Image-Maps navigierten sonst das iframe selbst
          const link = e.target?.closest?.('a[href], area[href]');
          if (!link) return;
          e.preventDefault();
          const href = link.getAttribute('href');
          if (href && window.electronAPI?.openExternal) {
            const proto = href.trim().toLowerCase().split(':')[0];
            if (['http', 'https', 'mailto', 'tel'].includes(proto)) {
              window.electronAPI.openExternal(href);
            }
          }
        });

        // Kontextmenü-Events an Electron weiterleiten
        body.addEventListener('contextmenu', (e) => {
          const selection = doc.getSelection()?.toString() || null;
          const linkEl = e.target.closest('a[href], area[href]');
          const customEvent = new CustomEvent('contextmenu', {
            bubbles: true, cancelable: true,
            detail: {
              selection,
              linkUrl: linkEl?.href || null,
              clientX: e.clientX,
              clientY: e.clientY
            }
          });
          window.dispatchEvent(customEvent);
        });
      }
    } catch {
      // Cross-origin guard
    }
  }, []);

  return (
    <div>
      {blockedImageCount > 0 && !imagesAllowed && (
        <div style={{
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          gap: '12px', padding: '8px 14px', marginBottom: '12px',
          background: '#fff4ce',
          border: '1px solid #f2dd86',
          borderRadius: '8px', fontSize: '13px', color: '#7a5a00'
        }}>
          <span>
            <strong>{blockedImageCount}</strong> externe{blockedImageCount === 1 ? 's' : ''} Bild{blockedImageCount === 1 ? '' : 'er'} blockiert (Tracking-Schutz)
          </span>
          <button
            onClick={() => setImagesAllowed(true)}
            style={{
              background: '#ffffff',
              border: '1px solid #d1d1d1',
              color: '#242424', borderRadius: '6px',
              padding: '4px 12px', cursor: 'pointer', fontSize: '12px',
              fontFamily: 'inherit', fontWeight: 500, whiteSpace: 'nowrap'
            }}
          >
            Bilder anzeigen
          </button>
        </div>
      )}
      <iframe
        ref={iframeRef}
        srcDoc={srcDoc}
        sandbox="allow-same-origin"
        title="E-Mail Inhalt"
        style={{
          width: '100%',
          border: 'none',
          minHeight: '120px',
          display: 'block',
          background: 'white',
        }}
        onLoad={handleLoad}
      />
    </div>
  );
}

// memo: Re-Render nur bei neuer Mail/Font — Sanitizing + iframe-Rebuild sind
// zu teuer, um sie bei jedem Parent-Render (Reply-Panel, Progress) zu wiederholen.
export default React.memo(EmailHtmlFrame);
