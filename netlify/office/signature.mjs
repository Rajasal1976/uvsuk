// Pulling a signature out of an email sent from Zoho Mail.
//
// Zoho has no way to read signatures over IMAP, but every email sent from Zoho carries the
// signature inside a block Zoho marks for itself (id="Zm-_Id_-Sgn…" / data-sigid="…" /
// class="zmail_signature…"). So the back office reads the newest emails in the Sent folder,
// finds that block and keeps it, logo included.

const MARKERS = [/<div\b[^>]*\bid\s*=\s*["']?Zm-_Id_-Sgn/i, /<div\b[^>]*\bdata-sigid\s*=/i, /<div\b[^>]*\bclass\s*=\s*["'][^"']*zmail_signature/i];
const MAX_IMAGE = 250 * 1024;   // per picture
const MAX_HTML = 600 * 1024;    // whole signature, pictures included

// The whole <div>…</div> starting at `start`, counting nested divs
function wholeDiv(html, start) {
  const tag = /<\/?div\b[^>]*>/gi;
  tag.lastIndex = start;
  let depth = 0, m;
  while ((m = tag.exec(html))) {
    depth += m[0][1] === '/' ? -1 : 1;
    if (depth === 0) return html.slice(start, tag.lastIndex);
  }
  return '';
}

// Takes out anything that could run code or pull in other pages; keeps the look (styles, tables, links, pictures)
export function cleanHtml(html) {
  return String(html || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|iframe|object|embed|form|textarea|select|button|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<\/?(script|style|iframe|object|embed|form|input|textarea|select|button|link|meta|base|noscript|template|html|head|body)\b[^>]*>/gi, '')
    .replace(/\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\s+(href|src)\s*=\s*(["'])\s*(javascript|vbscript):[^"']*\2/gi, '')
    .replace(/\s+(id|data-[\w-]+)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .trim();
}

const decode = (t) => t.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));

// Plain-text version, for email apps that don't show formatting
export function toText(html) {
  return decode(String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|table)>/gi, '\n')
    .replace(/<\/t[dh]>/gi, '  ')
    .replace(/<a\b[^>]*href\s*=\s*["'](?:mailto:)?([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, url, label) => { const l = label.replace(/<[^>]+>/g, '').trim(); return !l || l === url || /^tel:/i.test(url) ? l || url : `${l} (${url})`; })
    .replace(/<[^>]+>/g, ''))
    .split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).join('\n')
    .replace(/\n{3,}/g, '\n\n').trim();
}

// From one parsed email (mailparser): { html, text } of the signature, or null if it has none
export function signatureFrom(mail) {
  const html = String(mail?.html || '');
  if (!html) return null;
  let start = -1;
  for (const re of MARKERS) { const m = re.exec(html); if (m) { start = m.index; break; } }
  if (start < 0) return null;
  let sig = cleanHtml(wholeDiv(html, start));
  if (!toText(sig) && !/<img\b/i.test(sig)) return null;
  // Pictures sent with the email (cid:) are kept inside the signature, so they go out with every email
  const atts = mail.attachments || [];
  sig = sig.replace(/\bsrc\s*=\s*(["'])cid:([^"']+)\1/gi, (all, q, cid) => {
    const a = atts.find((x) => x.cid && x.cid.replace(/^<|>$/g, '') === cid);
    if (!a || !/^image\//i.test(a.contentType || '') || a.size > MAX_IMAGE) return 'src=""';
    return `src="data:${a.contentType};base64,${Buffer.from(a.content).toString('base64')}"`;
  }).replace(/<img\b[^>]*\bsrc=""[^>]*>/gi, '');
  if (sig.length > MAX_HTML) return null;
  return { html: sig, text: toText(sig).slice(0, 1500) };
}
