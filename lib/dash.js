// MPEG-DASH manifest (MPD) parsing → list of downloadable tracks. Pure functions, no
// extension APIs. Covers what static (VOD) manifests use in practice:
//   SegmentTemplate ($Number$ / $Time$, with or without SegmentTimeline), SegmentList,
//   SegmentBase / plain BaseURL (single file), BaseURL inheritance, multiple periods
//   (the longest one is used), DRM detection.

import { child, children, parseXml } from './xml.js';

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** ISO-8601 duration ("PT1H2M3.5S") → seconds, or null. */
export function parseDuration(s) {
  if (!s) return null;
  const m = /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(
    s.trim(),
  );
  if (!m) return null;
  const n = (i) => (m[i] ? parseFloat(m[i]) : 0);
  return n(1) * 31536000 + n(2) * 2592000 + n(3) * 86400 + n(4) * 3600 + n(5) * 60 + n(6);
}

/** Expand $RepresentationID$, $Number%05d$, $Time$, $Bandwidth$ and $$. */
export function expandTemplate(tpl, vars) {
  return tpl.replace(/\$(\w*)(?:%0(\d+)d)?\$/g, (m, name, width) => {
    if (name === '') return '$';
    if (vars[name] == null) return m;
    const v = String(vars[name]);
    return width ? v.padStart(+width, '0') : v;
  });
}

/** "a-b" (inclusive byte range) → {off, len}. */
function parseRange(spec) {
  const m = /^(\d+)-(\d+)$/.exec(spec || '');
  return m ? { off: +m[1], len: +m[2] - +m[1] + 1 } : null;
}

function baseUrl(el, parent) {
  const t = child(el, 'BaseURL')?.text.trim();
  return t ? new URL(t, parent).href : parent;
}

const DRM_SYSTEMS = {
  'edef8ba9-79d6-4ace-a3c8-27dcd51d21ed': 'Widevine',
  '9a04f079-9840-4286-ab92-e65be0885f95': 'PlayReady',
  '94ce86fb-07ff-4f43-adb8-93d2fa968ca2': 'FairPlay',
  '1077efec-c0b2-4d02-ace3-3c1e52e2fb4b': 'ClearKey',
  'e2719d58-a985-b3c9-781a-b030af78d30e': 'ClearKey',
};

function drmName(protection) {
  const names = new Set();
  for (const cp of protection) {
    const id = (cp.attrs.schemeIdUri || '').replace(/^urn:uuid:/i, '').toLowerCase();
    if (DRM_SYSTEMS[id]) names.add(DRM_SYSTEMS[id]);
  }
  return names.size ? [...names].join(' / ') : 'Common Encryption';
}

const videoFamily = (c) =>
  /hvc1|hev1|dvh/i.test(c) ? 'HEVC' : /av01/i.test(c) ? 'AV1' : /vp0?9/i.test(c) ? 'VP9' : /avc/i.test(c) ? 'H.264' : '';
const audioFamily = (c) =>
  /mp4a/i.test(c) ? 'AAC' : /opus/i.test(c) ? 'Opus' : /ec-3/i.test(c) ? 'E-AC-3' : /ac-3/i.test(c) ? 'AC-3' : /flac/i.test(c) ? 'FLAC' : /vorbis/i.test(c) ? 'Vorbis' : '';

// ---------------------------------------------------------------------------
// Manifest → model
// ---------------------------------------------------------------------------

/**
 * @returns {{live:boolean, drm:string|null, duration:number|null, periodCount:number,
 *            video:object[], audio:object[]}}
 * Each rep: {key, id, kind, label, width, height, bandwidth, codecs, mimeType, lang, drm, _ctx}
 * (`_ctx` holds XML nodes for buildTrack(); use summarize() for something serialisable.)
 */
export function parseMpd(text, mpdUrl) {
  const root = parseXml(text);
  if (root.name !== 'MPD') throw new Error('Not a DASH manifest');
  const live = root.attrs.type === 'dynamic';
  const total = parseDuration(root.attrs.mediaPresentationDuration);

  const periodEls = children(root, 'Period');
  if (!periodEls.length) throw new Error('The manifest has no periods.');
  const periods = periodEls.map((el, i) => {
    const start = parseDuration(el.attrs.start) ?? 0;
    let duration = parseDuration(el.attrs.duration);
    if (duration == null) {
      const nextStart = periodEls[i + 1] ? parseDuration(periodEls[i + 1].attrs.start) : null;
      if (nextStart != null) duration = nextStart - start;
      else if (total != null) duration = total - start;
    }
    return { el, duration };
  });
  // Several periods usually mean ad breaks; the main content is the longest one.
  const period = periods.reduce((best, p) => ((p.duration ?? 0) > (best.duration ?? 0) ? p : best), periods[0]);

  const periodBase = baseUrl(period.el, baseUrl(root, mpdUrl));
  const video = [];
  const audio = [];
  let drm = null;

  children(period.el, 'AdaptationSet').forEach((as, asIndex) => {
    const asBase = baseUrl(as, periodBase);
    for (const rep of children(as, 'Representation')) {
      const mimeType = rep.attrs.mimeType || as.attrs.mimeType || '';
      const kind = rep.attrs.contentType || as.attrs.contentType || mimeType.split('/')[0];
      if (kind !== 'video' && kind !== 'audio') continue; // subtitles, thumbnails…

      const protection = [...children(as, 'ContentProtection'), ...children(rep, 'ContentProtection')];
      const repDrm = protection.length ? drmName(protection) : null;
      drm ??= repDrm;

      const attr = (name) => rep.attrs[name] ?? as.attrs[name];
      const codecs = attr('codecs') || '';
      const bandwidth = +attr('bandwidth') || 0;
      const width = +attr('width') || 0;
      const height = +attr('height') || 0;
      const lang = (as.attrs.lang && as.attrs.lang !== 'und' ? as.attrs.lang : '') || child(as, 'Label')?.text.trim() || '';
      const mbps = bandwidth ? `${(bandwidth / 1e6).toFixed(bandwidth >= 1e7 ? 0 : 1)} Mbps` : '';
      const kbps = bandwidth ? `${Math.round(bandwidth / 1000)} kbps` : '';

      let label;
      if (kind === 'video') {
        const fps = fraction(attr('frameRate'));
        label = [height ? `${height}p${fps > 30 ? Math.round(fps) : ''}` : 'Video', videoFamily(codecs), mbps].filter(Boolean).join(' · ');
      } else {
        label = [lang || 'Audio', audioFamily(codecs), kbps].filter(Boolean).join(' · ');
      }

      (kind === 'video' ? video : audio).push({
        key: `${asIndex}:${rep.attrs.id ?? video.length + audio.length}`,
        id: rep.attrs.id,
        kind,
        label,
        width,
        height,
        bandwidth,
        codecs,
        codecRank: kind === 'video' && videoFamily(codecs) !== 'H.264' && videoFamily(codecs) ? 1 : 0,
        mimeType,
        lang,
        drm: repDrm,
        _ctx: { period, as, rep, base: baseUrl(rep, asBase), live },
      });
    }
  });

  // Best resolution first, H.264 preferred at equal height (plays everywhere).
  video.sort((a, b) => (b.height - a.height) || (a.codecRank - b.codecRank) || (b.bandwidth - a.bandwidth));
  return { live, drm, duration: period.duration, periodCount: periods.length, video, audio };
}

function fraction(s) {
  if (!s) return 0;
  const [a, b] = String(s).split('/').map(Number);
  return b ? a / b : a || 0;
}

/** JSON-safe description for the popup (no XML nodes, no segment lists). */
export function summarize(model) {
  const pick = ({ key, label, width, height, bandwidth, codecs, lang }) => ({ key, label, width, height, bandwidth, codecs, lang });
  return {
    status: 'ok',
    type: 'dash',
    live: model.live,
    drm: model.drm,
    duration: model.duration,
    periodCount: model.periodCount,
    video: model.video.map(pick),
    audio: model.audio.map(pick),
  };
}

// ---------------------------------------------------------------------------
// Representation → segment list (same shape the HLS downloader uses)
// ---------------------------------------------------------------------------

/** @returns {{segments: object[], container: 'mp4'|'webm', duration: number}} */
export function buildTrack(rep) {
  const { period, as, rep: repEl, base, live } = rep._ctx;
  const container = /webm/i.test(rep.mimeType) ? 'webm' : 'mp4';
  const vars = { RepresentationID: repEl.attrs.id, Bandwidth: repEl.attrs.bandwidth };
  const resolve = (u) => new URL(u, base).href;

  const levels = [repEl, as, period.el]; // most specific first
  const has = (l) => child(l, 'SegmentTemplate') || child(l, 'SegmentList') || child(l, 'SegmentBase');
  const level = levels.find(has);

  const done = (segments) => ({ segments, container, duration: segments.reduce((s, x) => s + x.duration, 0) });
  const seg = (url, range, init, seq, duration) => ({ url, range, key: null, map: init, seq, duration });

  // --- SegmentTemplate -------------------------------------------------------
  if (level && child(level, 'SegmentTemplate')) {
    const tpls = levels.map((l) => child(l, 'SegmentTemplate')).filter(Boolean);
    const t = Object.assign({}, ...tpls.slice().reverse().map((x) => x.attrs)); // specific wins
    const timeline = tpls.map((x) => child(x, 'SegmentTimeline')).find(Boolean);
    const timescale = +t.timescale || 1;
    const startNumber = t.startNumber !== undefined ? +t.startNumber : 1;
    const pto = +t.presentationTimeOffset || 0;
    if (!t.media) throw new Error('SegmentTemplate without a media URL.');

    const initUrl = t.initialization || tpls.map((x) => child(x, 'Initialization')?.attrs.sourceURL).find(Boolean);
    const init = initUrl ? { url: resolve(expandTemplate(initUrl, vars)), range: null, key: null } : null;

    const entries = []; // {number, time, d}
    if (timeline) {
      let time = 0;
      let number = startNumber;
      for (const S of children(timeline, 'S')) {
        const d = +S.attrs.d;
        if (!d) continue;
        if (S.attrs.t !== undefined) time = +S.attrs.t;
        let r = +(S.attrs.r ?? 0);
        if (r < 0) {
          if (period.duration == null) throw new Error('Cannot size an open-ended segment timeline.');
          r = Math.max(0, Math.ceil((pto + period.duration * timescale - time) / d - 1e-9) - 1);
        }
        for (let i = 0; i <= r; i++, number++, time += d) entries.push({ number, time, d });
      }
    } else {
      if (live) throw new Error('Live DASH streams without a segment timeline are not supported.');
      const d = +t.duration;
      if (!d) throw new Error('SegmentTemplate has neither a duration nor a timeline.');
      let count;
      if (t.endNumber !== undefined) count = +t.endNumber - startNumber + 1;
      else if (period.duration != null) count = Math.ceil((period.duration * timescale) / d - 1e-9);
      else throw new Error('Cannot determine the length of the stream.');
      for (let i = 0; i < count; i++) entries.push({ number: startNumber + i, time: pto + i * d, d });
    }
    return done(
      entries.map((e) =>
        seg(resolve(expandTemplate(t.media, { ...vars, Number: e.number, Time: e.time })), null, init, e.number, e.d / timescale),
      ),
    );
  }

  // --- SegmentList -----------------------------------------------------------
  if (level && child(level, 'SegmentList')) {
    const list = child(level, 'SegmentList');
    const timescale = +list.attrs.timescale || 1;
    const dur = (+list.attrs.duration || 0) / timescale;
    const i0 = child(list, 'Initialization');
    const init = i0 ? { url: i0.attrs.sourceURL ? resolve(i0.attrs.sourceURL) : base, range: parseRange(i0.attrs.range), key: null } : null;
    const startNumber = +list.attrs.startNumber || 1;
    return done(
      children(list, 'SegmentURL').map((u, i) =>
        seg(u.attrs.media ? resolve(u.attrs.media) : base, parseRange(u.attrs.mediaRange), init, startNumber + i, dur),
      ),
    );
  }

  // --- SegmentBase / bare BaseURL: the representation is one complete file -----
  return done([seg(base, null, null, 0, period.duration || 0)]);
}
