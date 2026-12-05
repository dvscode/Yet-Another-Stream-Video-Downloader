// Shared helpers (service worker, popup). No DOM or chrome.* use except in the settings helpers.

export const THEMES = ['green', 'amber', 'cyan', 'pink'];
export const DEFAULT_SETTINGS = { convertMp4: true, minSizeKB: 50, theme: 'green', crt: true, capture: false };

export async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

export async function saveSettings(patch) {
  const current = await getSettings();
  await chrome.storage.local.set({ settings: { ...current, ...patch } });
}

// ---------------------------------------------------------------------------
// URL / response classification
// ---------------------------------------------------------------------------

export const VIDEO_EXT = new Set([
  'mp4', 'm4v', 'webm', 'mov', 'mkv', 'ogv', 'flv', 'avi', 'wmv', '3gp', 'mpg', 'mpeg',
]);

// Pieces of segmented streams: never listed on their own.
const SEGMENT_EXT = new Set(['ts', 'm4s', 'm4f', 'cmfv', 'cmfa', 'aac', 'vtt', 'srt']);
const SEGMENT_TYPES = new Set(['video/mp2t', 'video/iso.segment', 'video/vnd.dlna.mpeg-tts']);
const HLS_TYPES = new Set([
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'audio/mpegurl',
  'audio/x-mpegurl',
]);
const GENERIC_TYPES = new Set(['application/octet-stream', 'binary/octet-stream', 'application/mp4']);

export function urlExtension(url) {
  try {
    const m = new URL(url).pathname.match(/\.([a-z0-9]{1,5})$/i);
    return m ? m[1].toLowerCase() : '';
  } catch {
    return '';
  }
}

/** @returns {'hls'|'dash'|'file'|null} */
export function classifyUrl(url, contentType = '') {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const ct = String(contentType).split(';')[0].trim().toLowerCase();
  const ext = urlExtension(url);

  if (ext === 'm3u8' || HLS_TYPES.has(ct)) return 'hls';
  if (ext === 'mpd' || ct === 'application/dash+xml') return 'dash';
  if (SEGMENT_EXT.has(ext) || SEGMENT_TYPES.has(ct)) return null;
  if (VIDEO_EXT.has(ext) && (!ct || ct.startsWith('video/') || GENERIC_TYPES.has(ct))) return 'file';
  if (ct.startsWith('video/')) return 'file';
  return null;
}

const CT_EXT = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-matroska': 'mkv',
  'video/ogg': 'ogv',
  'video/x-flv': 'flv',
  'video/mpeg': 'mpg',
  'video/3gpp': '3gp',
  'video/x-msvideo': 'avi',
  'video/x-ms-wmv': 'wmv',
};

export function extFromContentType(ct = '') {
  return CT_EXT[String(ct).split(';')[0].trim().toLowerCase()] || '';
}

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

export function hashStr(str) {
  let a = 0x811c9dc5; // FNV-1a
  let b = 5381; // djb2
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = (Math.imul(b, 33) + c) >>> 0;
  }
  return a.toString(36) + b.toString(36);
}

export function sanitizeFilename(name, max = 120) {
  const cleaned = String(name)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[. ]+|[. ]+$/g, '')
    .slice(0, max)
    .trim();
  return cleaned || 'video';
}

export function basenameFromUrl(url) {
  try {
    const last = new URL(url).pathname.split('/').filter(Boolean).pop() || '';
    try {
      return decodeURIComponent(last);
    } catch {
      return last;
    }
  } catch {
    return '';
  }
}

export function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

export function directFileName(item, pageTitle) {
  const base = basenameFromUrl(item.url);
  const ext = urlExtension(item.url);
  if (base && VIDEO_EXT.has(ext)) return sanitizeFilename(base);
  const guessed = extFromContentType(item.contentType) || 'mp4';
  return `${sanitizeFilename(pageTitle || base || 'video')}.${guessed}`;
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

export function formatBytes(n) {
  if (!n || n < 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}

export function formatDuration(sec) {
  if (!sec || !isFinite(sec)) return '';
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (x) => String(x).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

export function ytdlpCommand(item) {
  const parts = ['yt-dlp'];
  if (item.referer) parts.push('--referer', shellQuote(item.referer));
  parts.push(shellQuote(item.url));
  return parts.join(' ');
}

// ---------------------------------------------------------------------------
// Which detected items should the user see?
// ---------------------------------------------------------------------------

const KIND_ORDER = { hls: 0, file: 0, dash: 1, capture: 1, blob: 2 };

export function visibleItems(items, settings) {
  // Once a master playlist is analysed, its variant playlists are just noise.
  const children = new Set();
  for (const it of items) {
    if (it.probe?.type === 'master') {
      for (const v of it.probe.variants) {
        children.add(v.url);
        if (v.audio) children.add(v.audio.url);
      }
    }
  }
  // A MediaSource player whose chunks are being recorded is shown as that recording, not as a bare "player found".
  const recorded = new Set(items.filter((it) => it.kind === 'capture' && it.url).map((it) => it.url));
  const minBytes = (settings.minSizeKB || 0) * 1024;
  return items
    .filter((it) => {
      if (it.kind === 'blob' && recorded.has(it.url)) return false;
      if (it.kind === 'hls' && children.has(it.url)) return false;
      if (it.probe?.notMedia) return false; // the server answers that URL with a web page / error text, not a video
      if (it.kind === 'file' && !it.sources?.includes('dom') && it.size && it.size < minBytes) return false;
      return true;
    })
    .sort((a, b) => (KIND_ORDER[a.kind] - KIND_ORDER[b.kind]) || (a.detectedAt - b.detectedAt));
}
