// Offscreen document: downloads HLS and DASH streams segment by segment, decrypts
// AES-128 (HLS), optionally transmuxes MPEG-TS to MP4, merges separate video and audio
// tracks into one MP4, builds a Blob and hands its URL to the service worker, which
// passes it to chrome.downloads.
//
// The only extension API available here is chrome.runtime, so progress is reported to
// the service worker with messages.

import { buildTrack, parseMpd } from './lib/dash.js';
import './lib/fmp4.js'; // publishes globalThis.StreamSaverFmp4 (a plain script, shared with the content scripts)
import { ivFor, parsePlaylist, pickBestVariant } from './lib/hls.js';
import { notMediaKind, notMediaMessage } from './lib/sniff.js';

const { mergeFmp4 } = globalThis.StreamSaverFmp4;

const CONCURRENCY = 6;
const AHEAD = CONCURRENCY * 3; // how far fetching may run ahead of in-order processing
const REPORT_EVERY_MS = 300;

// lib/mux-mp4.min.js is the MP4-only build: it exposes the API directly as `muxjs`
// (the full mux.js build nests it under `muxjs.mp4`).
const Transmuxer = (globalThis.muxjs?.mp4 ?? globalThis.muxjs)?.Transmuxer;

const running = new Map(); // jobId -> abort()

const send = (msg) => chrome.runtime.sendMessage(msg).catch(() => {});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.target !== 'offscreen') return;
  if (msg.type === 'start-hls') runJob(msg.job);
  else if (msg.type === 'start-dash') runDashJob(msg.job);
  else if (msg.type === 'start-file') runFileJob(msg.job);
  else if (msg.type === 'cancel') running.get(msg.jobId)?.();
  else if (msg.type === 'revoke') URL.revokeObjectURL(msg.blobUrl);
});

// ---------------------------------------------------------------------------

/** Runs `work(ctx)` with cancel support and reports failure/cancellation to the service worker. */
async function tracked(jobId, extra, work) {
  const ac = new AbortController();
  running.set(jobId, () => ac.abort());
  const ctx = { jobId, signal: ac.signal, done: 0, total: 0, bytes: 0, phase: 'fetching', lastReport: 0, keys: new Map(), ...extra };
  try {
    await work(ctx);
  } catch (e) {
    ac.abort(); // stop any requests still in flight
    if (e.name === 'AbortError') await send({ type: 'job-canceled', jobId });
    else await send({ type: 'job-error', jobId, error: e.message || String(e) });
  } finally {
    running.delete(jobId);
  }
}

/** Referer-protected direct file: stream it into disk-backed Blobs, then hand it over. */
function runFileJob({ jobId, url, filename }) {
  return tracked(jobId, { unit: 'bytes' }, async (ctx) => {
    const res = await fetchRetry(url, ctx);
    const type = (res.headers.get('content-type') || 'video/mp4').split(';')[0];
    ctx.total = +res.headers.get('content-length') || 0;
    const refused = (head) => {
      const kind = notMediaKind(head, type);
      return kind && new Error(notMediaMessage(kind, { status: res.status, redirectedTo: redirectedHost(res, url) }));
    };

    const parts = [];
    let pending = [];
    let pendingSize = 0;
    const reader = res.body.getReader();
    let first = true;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (first) {
        first = false;
        const bad = refused(value); // a 200 with a web page / JSON error in it: do not save that as a video
        if (bad) {
          reader.cancel().catch(() => {});
          throw bad;
        }
      }
      pending.push(value);
      pendingSize += value.length;
      ctx.done += value.length;
      ctx.bytes = ctx.done;
      if (pendingSize >= 8 * 1024 * 1024) {
        // Move bytes out of the JS heap into a (disk-backed) Blob regularly.
        parts.push(new Blob(pending));
        pending = [];
        pendingSize = 0;
      }
      report(ctx);
    }
    if (pending.length) parts.push(new Blob(pending));

    ctx.phase = 'saving';
    report(ctx, true);
    await send({ type: 'file-ready', jobId, blobUrl: URL.createObjectURL(new Blob(parts, { type })), filename });
    await send({ type: 'handover-complete', jobId });
  });
}

function runJob({ jobId, playlistUrl, audioUrl, baseName, convert }) {
  return tracked(jobId, { convert }, async (ctx) => {
    const video = await resolveMedia(playlistUrl, ctx);
    const tracks = [{ role: 'video', media: video.media }];
    const audio = audioUrl || video.audioUrl;
    if (audio) tracks.push({ role: 'audio', media: (await resolveMedia(audio, ctx)).media });
    await downloadAndDeliver(ctx, tracks, baseName);
  });
}

function runDashJob({ jobId, mpdUrl, videoKey, audioKey, baseName }) {
  return tracked(jobId, {}, async (ctx) => {
    // Re-read the manifest now (the popup's copy may be stale) and pick the same
    // representations by key.
    const res = await fetchRetry(mpdUrl, ctx);
    const model = parseMpd(await res.text(), res.url || mpdUrl);
    if (model.drm) throw new Error(`This stream is DRM-protected (${model.drm}) and can't be downloaded.`);

    const tracks = [];
    for (const [role, key] of [['video', videoKey], ['audio', audioKey]]) {
      if (!key) continue;
      const rep = [...model.video, ...model.audio].find((r) => r.key === key);
      if (!rep) throw new Error('The selected stream is no longer in the manifest – reload the page and try again.');
      const built = buildTrack(rep);
      tracks.push({ role, media: { segments: built.segments, container: built.container, drm: null } });
    }
    if (!tracks.length) throw new Error('The manifest has no downloadable video or audio streams.');
    await downloadAndDeliver(ctx, tracks, baseName);
  });
}

/**
 * Download every track, then hand over ONE file when video and audio are both fragmented
 * MP4 (merged without re-encoding), otherwise one file per track.
 */
async function downloadAndDeliver(ctx, tracks, baseName) {
  for (const t of tracks) {
    if (t.media.drm) throw new Error(`This stream is DRM-protected (${t.media.drm}) and can't be downloaded.`);
    if (!t.media.segments.length) throw new Error('The stream contains no segments.');
    ctx.total += t.media.segments.length + (t.media.segments[0].map ? 1 : 0);
  }

  const outputs = [];
  for (const track of tracks) outputs.push({ role: track.role, ...(await downloadTrack(track, ctx)) });

  let files = null;
  if (outputs.length === 2 && outputs.every((o) => o.ext === 'mp4')) {
    ctx.phase = 'assembling';
    report(ctx, true);
    try {
      files = [{ blob: await mergeFmp4(outputs[0].blob, outputs[1].blob), name: `${baseName}.mp4` }];
    } catch {
      /* not something we can merge – keep the tracks as separate files */
    }
  }
  files ??= outputs.map((o) => ({
    blob: o.blob,
    name: `${baseName}${outputs.length > 1 && o.role === 'audio' ? ' (audio)' : ''}.${o.ext}`,
  }));

  for (const f of files) {
    ctx.phase = 'saving';
    report(ctx, true);
    await send({ type: 'file-ready', jobId: ctx.jobId, blobUrl: URL.createObjectURL(f.blob), filename: f.name });
  }
  report(ctx, true);
  await send({ type: 'handover-complete', jobId: ctx.jobId });
}

function report(ctx, force = false) {
  const now = performance.now();
  if (!force && now - ctx.lastReport < REPORT_EVERY_MS) return;
  ctx.lastReport = now;
  send({
    type: 'progress',
    jobId: ctx.jobId,
    progress: {
      done: ctx.total ? Math.min(ctx.done, ctx.total) : ctx.done,
      total: ctx.total,
      bytes: ctx.bytes,
      phase: ctx.phase,
      unit: ctx.unit,
    },
  });
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

class HttpError extends Error {
  constructor(status, url) {
    super(`HTTP ${status} for ${new URL(url).host}${new URL(url).pathname.slice(-40)}`);
    this.status = status;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Host the request ended up at when it was redirected to another host/page, else ''. */
function redirectedHost(res, requested) {
  if (!res.redirected) return '';
  try {
    const to = new URL(res.url);
    return to.host !== new URL(requested).host ? to.host : to.pathname.slice(-40);
  } catch {
    return '';
  }
}

async function fetchRetry(url, ctx, range = null, tries = 4) {
  let last;
  for (let attempt = 0; attempt < tries; attempt++) {
    ctx.signal.throwIfAborted();
    try {
      const res = await fetch(url, {
        signal: ctx.signal,
        credentials: 'include',
        cache: 'no-store',
        headers: range ? { Range: `bytes=${range.off}-${range.off + range.len - 1}` } : undefined,
      });
      if (!res.ok) throw new HttpError(res.status, url);
      return res;
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      last = e;
      const permanent = e instanceof HttpError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429;
      if (permanent) break;
      await sleep(400 * 2 ** attempt);
    }
  }
  throw last;
}

/** Follow a master playlist down to a media playlist (best variant). */
async function resolveMedia(url, ctx, depth = 0) {
  const res = await fetchRetry(url, ctx);
  const pl = parsePlaylist(await res.text(), url);
  if (pl.type === 'master') {
    if (depth > 2) throw new Error('Too many nested master playlists.');
    const variant = pickBestVariant(pl.variants);
    if (!variant) throw new Error('Master playlist has no variants.');
    const inner = await resolveMedia(variant.url, ctx, depth + 1);
    return { media: inner.media, audioUrl: inner.audioUrl || variant.audio?.url || null };
  }
  return { media: pl, audioUrl: null };
}

async function aesKey(uri, ctx) {
  if (!ctx.keys.has(uri)) {
    ctx.keys.set(
      uri,
      (async () => {
        const raw = await (await fetchRetry(uri, ctx)).arrayBuffer();
        if (raw.byteLength !== 16) throw new Error('Unexpected AES-128 key size.');
        return crypto.subtle.importKey('raw', raw, { name: 'AES-CBC' }, false, ['decrypt']);
      })(),
    );
  }
  return ctx.keys.get(uri);
}

async function decrypt(buffer, key, seq, ctx) {
  const cryptoKey = await aesKey(key.uri, ctx);
  return crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivFor(key, seq) }, cryptoKey, buffer);
}

/** Fetch (a byte range of) a resource and decrypt it if needed. Returns a Blob. */
async function fetchPart({ url, range, key, seq }, ctx) {
  const res = await fetchRetry(url, ctx, range);
  let blob = await res.blob();
  const bad = notMediaKind(new Uint8Array(await blob.slice(0, 512).arrayBuffer()), res.headers.get('content-type') || '');
  if (bad) throw new Error(notMediaMessage(bad, { status: res.status, redirectedTo: redirectedHost(res, url) }));
  // A server that ignores Range answers 200 with the whole file.
  if (range && res.status === 200 && blob.size > range.len) blob = blob.slice(range.off, range.off + range.len);
  ctx.bytes += blob.size;
  if (key && !key.unsupported) blob = new Blob([await decrypt(await blob.arrayBuffer(), key, seq, ctx)]);
  return blob;
}

// ---------------------------------------------------------------------------
// One track (video+audio muxed, or a separate audio rendition)
// ---------------------------------------------------------------------------

async function sniff(blob, hasInitSection) {
  if (hasInitSection) return 'fmp4';
  const b = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
  const tag = String.fromCharCode(...b.slice(4, 8));
  if (['ftyp', 'styp', 'moof', 'sidx'].includes(tag)) return 'fmp4';
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'webm'; // EBML header
  if (b[0] === 0x47) return 'ts';
  if (String.fromCharCode(...b.slice(0, 3)) === 'ID3' || (b[0] === 0xff && (b[1] & 0xf0) === 0xf0)) return 'aac';
  return 'unknown';
}

async function downloadTrack({ media }, ctx) {
  const segs = media.segments;
  const results = new Array(segs.length);
  let consumed = 0;
  let started = 0;
  let active = 0;

  // Bounded read-ahead: up to CONCURRENCY requests in flight, never more than AHEAD
  // segments past the one being processed (keeps memory bounded on long streams).
  const pump = () => {
    while (started < segs.length && active < CONCURRENCY && started < consumed + AHEAD) {
      const seg = segs[started];
      active++;
      const p = fetchPart(seg, ctx)
        .then((blob) => {
          ctx.done++;
          report(ctx);
          return blob;
        })
        .finally(() => {
          active--;
          pump();
        });
      p.catch(() => {}); // the consumer below observes the rejection
      results[started++] = p;
    }
  };

  const raw = []; // downloaded (decrypted) segments, in order
  const initSections = []; // fMP4 initialisation sections, in order of appearance
  let currentMap = null;
  let kind = null;
  let transmuxer = null;
  let mp4Parts = [];
  let mp4Failed = false;
  let sawInit = false;

  try {
    pump();
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      if (seg.map && seg.map.url !== currentMap) {
        currentMap = seg.map.url;
        const init = await fetchPart({ url: seg.map.url, range: seg.map.range, key: seg.map.key, seq: 0 }, ctx);
        ctx.done++;
        raw.push(init);
        initSections.push(init);
      }

      const blob = await results[i];
      results[i] = null;
      consumed = i + 1;
      pump();
      ctx.signal.throwIfAborted();

      if (i === 0) {
        kind = media.container === 'webm' ? 'webm' : await sniff(blob, !!seg.map);
        if (kind === 'ts' && ctx.convert && Transmuxer) {
          transmuxer = new Transmuxer({ keepOriginalTimestamps: false });
          transmuxer.on('data', (out) => {
            if (!sawInit) {
              sawInit = true;
              mp4Parts.push(new Blob([out.initSegment]));
            }
            mp4Parts.push(new Blob([out.data]));
          });
        }
      }

      raw.push(blob);
      if (transmuxer && !mp4Failed) {
        try {
          transmuxer.push(new Uint8Array(await blob.arrayBuffer()));
          transmuxer.flush();
        } catch {
          mp4Failed = true; // fall back to the untouched .ts below
        }
      }
    }
  } catch (e) {
    ctx.signal.throwIfAborted();
    throw e;
  }

  ctx.phase = 'assembling';
  report(ctx, true);

  if (transmuxer && !mp4Failed && mp4Parts.length > 1) {
    return { blob: new Blob(mp4Parts, { type: 'video/mp4' }), ext: 'mp4' };
  }
  switch (kind) {
    case 'fmp4':
      return { blob: new Blob(raw, { type: 'video/mp4' }), ext: 'mp4' };
    case 'webm':
      return { blob: new Blob(raw, { type: 'video/webm' }), ext: 'webm' };
    case 'aac':
      return { blob: new Blob(raw, { type: 'audio/aac' }), ext: 'aac' };
    default:
      // MPEG-TS (or something we can't identify): plain concatenation plays fine in VLC/ffmpeg.
      return { blob: new Blob(raw, { type: 'video/mp2t' }), ext: 'ts' };
  }
}
