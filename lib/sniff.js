// "Is this actually media?" checks. A server that is unhappy with a request (expired link, missing
// cookie or Referer, age check, hotlink protection…) very often answers 200 with an HTML page or a
// JSON error instead of refusing it – and saving that under a .mp4 name helps nobody.
// Pure functions: used by the service worker, the offscreen document and the tests.

const MIME_NOT_MEDIA = /^(text\/html|application\/(xhtml\+xml|json))/i; // text/plain is left to the byte check: some servers mislabel real media

/** True for content types that are never a video/audio payload (what chrome.downloads reports as `mime`). */
export const isNotMediaMime = (mime = '') => MIME_NOT_MEDIA.test(String(mime).trim());

/**
 * @param {Uint8Array} bytes  the first bytes of the body (512 are plenty)
 * @param {string} [contentType]
 * @returns {'page'|'text'|null} 'page' = an HTML document, 'text' = JSON or another text answer, null = could be media
 */
export function notMediaKind(bytes, contentType = '') {
  const ct = String(contentType).split(';')[0].trim().toLowerCase();
  if (ct === 'text/html' || ct === 'application/xhtml+xml') return 'page';

  let head = '';
  for (let i = 0; i < Math.min(bytes.length, 512); i++) head += String.fromCharCode(bytes[i]);
  head = head.replace(/^ï»¿/, '').trimStart().toLowerCase(); // UTF-8 BOM, whitespace
  if (!head) return null;

  if (/^<(!doctype\s+html|html|head|body|meta|title|script|iframe)\b/.test(head)) return 'page';
  if (head.startsWith('<?xml') && head.includes('<html')) return 'page';
  // Real media never starts with these: MP4/TS/WebM/Ogg/FLV/ID3/ADTS begin with binary or "#EXTM3U".
  if (head[0] === '{' || head[0] === '[') return 'text';
  if (ct === 'application/json') return 'text';
  return null;
}

/** The sentence shown to the user (job error). `where` is the final host when the request was redirected. */
export function notMediaMessage(kind, { status = 200, redirectedTo = '' } = {}) {
  const via = redirectedTo ? ` (redirected to ${redirectedTo})` : '';
  return kind === 'page'
    ? `The server answered with a web page instead of a video${via} – the link has probably expired, or it needs a login, an age check or the original site's cookies. Reload the page, start the video and try again.`
    : `The server answered with text (HTTP ${status})${via} instead of video data – probably an error message. Reload the page, start the video and try again.`;
}
