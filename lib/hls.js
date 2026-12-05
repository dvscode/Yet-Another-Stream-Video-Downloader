// HLS (RFC 8216) playlist parsing. Pure functions: usable from the service worker,
// the offscreen document and node tests.

const resolve = (uri, base) => new URL(uri, base).href;

/** Parse `KEY=VALUE,KEY="quoted, value"` attribute lists. */
export function parseAttrs(str) {
  const out = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  let m;
  while ((m = re.exec(str))) out[m[1]] = m[3] !== undefined ? m[3] : m[2];
  return out;
}

const tagValue = (line) => line.slice(line.indexOf(':') + 1);

export function parsePlaylist(text, baseUrl) {
  const lines = text
    .replace(/^﻿/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines[0]?.startsWith('#EXTM3U')) throw new Error('Not an HLS playlist');
  return lines.some((l) => l.startsWith('#EXT-X-STREAM-INF')) ? parseMaster(lines, baseUrl) : parseMedia(lines, baseUrl);
}

function parseMaster(lines, baseUrl) {
  const renditions = [];
  const variants = [];
  let pending = null;

  for (const line of lines) {
    if (line.startsWith('#EXT-X-MEDIA:')) {
      const a = parseAttrs(tagValue(line));
      renditions.push({
        type: a.TYPE,
        group: a['GROUP-ID'],
        name: a.NAME,
        lang: a.LANGUAGE,
        isDefault: a.DEFAULT === 'YES',
        url: a.URI ? resolve(a.URI, baseUrl) : null,
      });
    } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
      pending = parseAttrs(tagValue(line));
    } else if (!line.startsWith('#') && pending) {
      variants.push(buildVariant(pending, resolve(line, baseUrl)));
      pending = null;
    }
  }

  // Variants whose audio lives in a separate rendition (demuxed audio).
  for (const v of variants) {
    if (!v.audioGroup) continue;
    const candidates = renditions.filter((r) => r.type === 'AUDIO' && r.group === v.audioGroup && r.url);
    const pick = candidates.find((r) => r.isDefault) || candidates[0];
    if (pick) v.audio = { url: pick.url, name: pick.name || '', lang: pick.lang || '' };
  }

  // Best resolution first; at equal resolution prefer H.264 (plays everywhere) over HEVC/AV1/VP9.
  variants.sort((a, b) => (b.height - a.height) || (a.codecRank - b.codecRank) || (b.bandwidth - a.bandwidth));
  return { type: 'master', variants };
}

const codecFamily = (codecs) =>
  /hvc1|hev1|dvh/i.test(codecs) ? 'HEVC' : /av01/i.test(codecs) ? 'AV1' : /vp0?9/i.test(codecs) ? 'VP9' : /avc/i.test(codecs) ? 'H.264' : '';

function buildVariant(a, url) {
  const res = /(\d+)x(\d+)/.exec(a.RESOLUTION || '');
  const width = res ? +res[1] : 0;
  const height = res ? +res[2] : 0;
  const bandwidth = +a.BANDWIDTH || +a['AVERAGE-BANDWIDTH'] || 0;
  const codecs = a.CODECS || '';
  const audioOnly = !height && codecs && !/avc|hvc|hev|vp0?9|av01|dvh|mp4v/i.test(codecs);
  const family = codecFamily(codecs);
  const parts = [height ? `${height}p` : audioOnly ? 'Audio only' : 'Stream'];
  if (a['FRAME-RATE'] && +a['FRAME-RATE'] > 30) parts[0] += Math.round(+a['FRAME-RATE']);
  if (family && !audioOnly) parts.push(family);
  if (bandwidth) parts.push(`${(bandwidth / 1e6).toFixed(bandwidth >= 1e7 ? 0 : 1)} Mbps`);
  return {
    url,
    width,
    height,
    bandwidth,
    codecs,
    codecRank: family === 'H.264' || !family ? 0 : 1,
    audioGroup: a.AUDIO || null,
    audio: null,
    label: parts.join(' · '),
  };
}

function parseMedia(lines, baseUrl) {
  let mediaSequence = 0;
  let endList = false;
  let playlistType = '';
  let key = null; // key currently in effect
  let map = null; // init section currently in effect
  let drm = null;
  let pendingDuration = 0;
  let pendingRange = null;
  let discontinuity = false;
  const lastRangeEnd = new Map(); // url -> byte offset after the previous sub-range
  const segments = [];

  const range = (spec, url) => {
    const [len, off] = spec.split('@');
    const length = +len;
    const offset = off !== undefined ? +off : lastRangeEnd.get(url) || 0;
    lastRangeEnd.set(url, offset + length);
    return { off: offset, len: length };
  };

  for (const line of lines) {
    if (line.startsWith('#EXTINF:')) {
      pendingDuration = parseFloat(tagValue(line)) || 0;
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingRange = tagValue(line);
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const a = parseAttrs(tagValue(line));
      const method = a.METHOD || 'NONE';
      if (method === 'NONE') {
        key = null;
      } else if (method === 'AES-128' && (!a.KEYFORMAT || a.KEYFORMAT === 'identity') && a.URI) {
        key = { method, uri: resolve(a.URI, baseUrl), iv: a.IV || null };
      } else {
        // SAMPLE-AES, FairPlay, Widevine, PlayReady… real DRM: out of scope.
        drm = method + (a.KEYFORMAT && a.KEYFORMAT !== 'identity' ? ` / ${a.KEYFORMAT}` : '');
        key = { method, unsupported: true };
      }
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const a = parseAttrs(tagValue(line));
      const url = resolve(a.URI, baseUrl);
      map = { url, range: a.BYTERANGE ? range(a.BYTERANGE, url) : null, key };
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = parseInt(tagValue(line), 10) || 0;
    } else if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) {
      playlistType = tagValue(line).trim();
    } else if (line === '#EXT-X-ENDLIST') {
      endList = true;
    } else if (line === '#EXT-X-DISCONTINUITY') {
      discontinuity = true;
    } else if (!line.startsWith('#')) {
      const url = resolve(line, baseUrl);
      segments.push({
        url,
        duration: pendingDuration,
        seq: mediaSequence + segments.length,
        range: pendingRange ? range(pendingRange, url) : null,
        key,
        map,
        discontinuity,
      });
      pendingDuration = 0;
      pendingRange = null;
      discontinuity = false;
    }
  }

  return {
    type: 'media',
    segments,
    duration: segments.reduce((s, x) => s + x.duration, 0),
    endList,
    live: !endList && playlistType !== 'VOD',
    encrypted: segments.some((s) => s.key && !s.key.unsupported),
    drm,
  };
}

/** Highest resolution, then highest bandwidth (list is already sorted that way). */
export function pickBestVariant(variants) {
  return variants.find((v) => v.height) || variants[0];
}

/** 16-byte AES-CBC IV for a key: explicit IV attribute, else the media sequence number. */
export function ivFor(key, seq) {
  const iv = new Uint8Array(16);
  if (key.iv) {
    const hex = key.iv.replace(/^0x/i, '').padStart(32, '0').slice(-32);
    for (let i = 0; i < 16; i++) iv[i] = parseInt(hex.substr(i * 2, 2), 16);
  } else {
    new DataView(iv.buffer).setUint32(12, seq >>> 0);
  }
  return iv;
}
