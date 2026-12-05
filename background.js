// Service worker: detects videos (network + DOM reports), keeps the per-tab list in
// chrome.storage.session, probes HLS playlists and orchestrates downloads.
//
// Downloads of direct files go straight to chrome.downloads. HLS downloads are done by
// the offscreen document (offscreen.js), which needs DOM APIs (Blob URLs) and can live
// longer than a service worker. Offscreen documents can't use chrome.storage, so they
// report progress to this worker, which owns all job state.

import {
  basenameFromUrl,
  classifyUrl,
  directFileName,
  getSettings,
  hashStr,
  hostOf,
  sanitizeFilename,
  visibleItems,
} from './lib/util.js';
import { parseMpd, summarize } from './lib/dash.js';
import { parsePlaylist } from './lib/hls.js';
import { isNotMediaMime, notMediaKind } from './lib/sniff.js';

const MAX_ITEMS_PER_TAB = 60;
const tabKey = (tabId) => `tab:${tabId}`;
const jobKey = (id) => `job:${id}`;
const ACTIVE = new Set(['starting', 'downloading', 'saving']);

// ---------------------------------------------------------------------------
// Serialised storage writes (service-worker events run concurrently)
// ---------------------------------------------------------------------------

let queue = Promise.resolve();
function serial(fn) {
  const run = queue.then(fn);
  queue = run.catch(() => {});
  return run;
}

async function loadItems(tabId) {
  const key = tabKey(tabId);
  return (await chrome.storage.session.get(key))[key] || [];
}

/** fn(items) mutates the array in place; return false to skip saving. */
function mutateItems(tabId, fn) {
  return serial(async () => {
    const items = await loadItems(tabId);
    if ((await fn(items)) === false) return;
    await chrome.storage.session.set({ [tabKey(tabId)]: items });
    await refreshBadge(tabId, items);
  });
}

async function refreshBadge(tabId, items) {
  const settings = await getSettings();
  const visible = visibleItems(items, settings);
  const n = visible.filter((i) => i.kind !== 'blob').length;
  const playerOnly = !n && visible.some((i) => i.kind === 'blob'); // a MediaSource player we can't read a URL from
  try {
    await chrome.action.setBadgeText({ tabId, text: n ? String(n) : playerOnly ? '?' : '' });
    await chrome.action.setBadgeBackgroundColor({ tabId, color: n ? '#3dff7a' : '#ffd23f' }); // phosphor green / amber, like the popup
    await chrome.action.setBadgeTextColor?.({ tabId, color: '#03120a' });
  } catch {
    /* tab gone */
  }
}

function mergeItem(old, next) {
  const merged = { ...old };
  for (const [k, v] of Object.entries(next)) {
    if (k === 'sources') merged.sources = [...new Set([...(old.sources || []), ...v])];
    else if (k === 'referer') merged.referer = (v || '').length > (old.referer || '').length ? v : old.referer;
    else if (v !== undefined && v !== null && v !== 0 && v !== '') merged[k] = v;
  }
  return merged;
}

/**
 * webRequest often only gives us the initiator *origin*. Browsers would send the full page
 * URL (or at least "origin/") as Referer, and strict CDNs compare it, so prefer the tab's URL.
 */
function pageReferer(referer, tabUrl) {
  try {
    const ref = new URL(referer || tabUrl);
    if (tabUrl && ref.pathname === '/' && !ref.search && new URL(tabUrl).origin === ref.origin) return tabUrl;
    return ref.href;
  } catch {
    return referer || '';
  }
}

function recordItem(tabId, item) {
  return mutateItems(tabId, async (items) => {
    const idx = items.findIndex((i) => i.id === item.id);
    if (idx >= 0) {
      items[idx] = mergeItem(items[idx], item);
    } else {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) return false; // prerender / closed tab
      items.push({ ...item, referer: pageReferer(item.referer, tab.url), detectedAt: Date.now() });
      if (items.length > MAX_ITEMS_PER_TAB) items.shift();
    }
  });
}

// ---------------------------------------------------------------------------
// Detection: network
// ---------------------------------------------------------------------------

const headerMap = (headers = []) => Object.fromEntries(headers.map((h) => [h.name.toLowerCase(), h.value || '']));

chrome.webRequest.onBeforeRequest.addListener(
  (d) => {
    // A new top-level navigation starts a fresh list for the tab.
    if (d.tabId >= 0 && d.frameId === 0) mutateItems(d.tabId, (items) => items.splice(0));
  },
  { urls: ['<all_urls>'], types: ['main_frame'] },
);

chrome.webRequest.onResponseStarted.addListener(
  (d) => {
    if (d.tabId < 0 || d.method !== 'GET') return;
    if (d.statusCode !== 200 && d.statusCode !== 206) return;
    if (d.initiator?.startsWith('chrome-extension://')) return; // our own fetches

    const h = headerMap(d.responseHeaders);
    const kind = classifyUrl(d.url, h['content-type']);
    if (!kind) return;

    let size = +h['content-length'] || 0;
    const range = /bytes (\d+)-\d+\/(\d+|\*)/i.exec(h['content-range'] || '');
    if (range) {
      if (+range[1] > 0) return; // continuation of a file we already saw
      if (range[2] !== '*') size = +range[2];
    }

    recordItem(d.tabId, {
      id: hashStr(d.url),
      url: d.url,
      kind,
      size,
      contentType: (h['content-type'] || '').split(';')[0].trim(),
      referer: d.documentUrl || d.initiator || '',
      sources: ['network'],
    });
  },
  { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other', 'main_frame'] },
  ['responseHeaders'],
);

chrome.tabs.onRemoved.addListener((tabId) => chrome.storage.session.remove(tabKey(tabId)));

// ---------------------------------------------------------------------------
// Detection: <video> elements reported by the content script
// ---------------------------------------------------------------------------

function onDomVideos(msg, sender) {
  const tabId = sender.tab?.id;
  if (tabId == null || tabId < 0) return;
  for (const v of msg.videos || []) {
    let item;
    if (v.url.startsWith('blob:')) {
      // MediaSource / blob players: can't be fetched; key by frame+element so a new
      // blob URL for the same <video> replaces the old entry.
      item = { id: `blob:${sender.frameId}:${v.idx}`, kind: 'blob' };
    } else {
      const kind = classifyUrl(v.url) || (/^https?:/i.test(v.url) ? 'file' : null);
      if (!kind) continue;
      item = { id: hashStr(v.url), kind };
    }
    recordItem(tabId, {
      ...item,
      url: v.url,
      duration: v.duration || 0,
      width: v.width || 0,
      height: v.height || 0,
      referer: sender.url || '',
      sources: ['dom'],
    });
  }
}

// ---------------------------------------------------------------------------
// Referer / Origin rules. Many CDNs reject requests without the page's Referer; the
// extension's own fetches have none, so while a job runs we add a session rule that
// sets it for requests initiated by this extension. Rules are ref-counted per referer
// (several jobs from one page share a rule).
// ---------------------------------------------------------------------------

const normalizeReferer = (r) => {
  try {
    return new URL(r).href;
  } catch {
    return '';
  }
};

function acquireRule(referer) {
  referer = normalizeReferer(referer);
  if (!referer) return Promise.resolve();
  return serial(async () => {
    const origin = new URL(referer).origin;
    const { rules = {} } = await chrome.storage.session.get('rules');
    const entry = rules[referer];
    if (entry) {
      entry.count++;
    } else {
      const id = 1_000_000 + Math.floor(Math.random() * 1_000_000_000);
      await chrome.declarativeNetRequest.updateSessionRules({
        addRules: [
          {
            id,
            priority: 1,
            action: {
              type: 'modifyHeaders',
              requestHeaders: [
                { header: 'referer', operation: 'set', value: referer },
                { header: 'origin', operation: 'set', value: origin },
              ],
            },
            condition: {
              initiatorDomains: [chrome.runtime.id],
              resourceTypes: ['xmlhttprequest', 'media', 'other'],
            },
          },
        ],
      });
      rules[referer] = { id, count: 1 };
    }
    await chrome.storage.session.set({ rules });
  });
}

function releaseRule(referer) {
  referer = normalizeReferer(referer);
  if (!referer) return Promise.resolve();
  return serial(async () => {
    const { rules = {} } = await chrome.storage.session.get('rules');
    const entry = rules[referer];
    if (!entry) return;
    if (--entry.count <= 0) {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [entry.id] }).catch(() => {});
      delete rules[referer];
    }
    await chrome.storage.session.set({ rules });
  });
}

// ---------------------------------------------------------------------------
// Probing (quality list, duration, DRM check) for HLS and DASH – lazily, when the popup opens
// ---------------------------------------------------------------------------

/**
 * A direct file whose type we never saw on the wire (a <video src> the network hook missed): ask the
 * server for its first bytes, so we can show size/type and drop "videos" that are really web pages.
 */
async function probeFile(url) {
  const ac = new AbortController();
  try {
    const res = await fetch(url, { credentials: 'include', cache: 'no-store', headers: { Range: 'bytes=0-1023' }, signal: ac.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const reader = res.body.getReader();
    const { value } = await reader.read(); // first chunk only – never pull a whole video just to look at it
    const contentType = (res.headers.get('content-type') || '').split(';')[0].trim();
    const total = /\/(\d+)\s*$/.exec(res.headers.get('content-range') || '')?.[1] || (res.status === 200 ? res.headers.get('content-length') : 0);
    return { status: 'ok', type: 'file', contentType, size: +total || 0, notMedia: notMediaKind(value || new Uint8Array(0), contentType) };
  } finally {
    ac.abort();
  }
}

async function probe(tabId, itemId) {
  let item;
  await mutateItems(tabId, (items) => {
    item = items.find((i) => i.id === itemId);
    if (!item || !['hls', 'dash', 'file'].includes(item.kind) || item.probe) return false; // unknown or already probed
    item.probe = { status: 'loading' };
  });
  if (!item?.probe) return;

  let result;
  await acquireRule(item.referer);
  try {
    result = item.kind === 'file' ? await probeFile(item.url) : await probeManifest(item);
  } catch (e) {
    result = { status: 'error', error: String(e.message || e) };
  } finally {
    await releaseRule(item.referer);
  }
  await mutateItems(tabId, (items) => {
    const it = items.find((i) => i.id === itemId);
    if (!it) return false;
    it.probe = result;
    // what the probe learned about a file is worth keeping on the item itself
    if (result.type === 'file') {
      if (result.size) it.size = result.size;
      if (result.contentType) it.contentType = result.contentType;
    }
  });
}

async function probeManifest(item) {
  const res = await fetch(item.url, { credentials: 'include', cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  if (item.kind === 'dash') return summarize(parseMpd(text, res.url || item.url));
  const pl = parsePlaylist(text, item.url);
  return pl.type === 'master'
    ? { status: 'ok', type: 'master', variants: pl.variants }
    : { status: 'ok', type: 'media', duration: pl.duration, segments: pl.segments.length, live: pl.live, encrypted: pl.encrypted, drm: pl.drm };
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

const saveJob = (job) => serial(() => chrome.storage.session.set({ [jobKey(job.id)]: job }));

function updateJob(id, fn) {
  return serial(async () => {
    const key = jobKey(id);
    const job = (await chrome.storage.session.get(key))[key];
    if (!job) return null;
    await fn(job);
    job.updatedAt = Date.now();
    await chrome.storage.session.set({ [key]: job });
    return job;
  });
}

async function allJobs() {
  const all = await chrome.storage.session.get(null);
  return Object.entries(all)
    .filter(([k]) => k.startsWith('job:'))
    .map(([, v]) => v);
}

/** Derive the job status from the state of its files. */
function recompute(job) {
  if (job.status === 'error' || job.status === 'canceled') return;
  const interrupted = job.files.find((f) => f.state === 'interrupted');
  if (interrupted) {
    job.status = 'error';
    job.error = `Browser download failed${interrupted.error ? `: ${interrupted.error}` : ''}`;
  } else if (job.handover && job.files.length && job.files.every((f) => f.state === 'complete')) {
    job.status = 'done';
  } else if (job.handover) {
    job.status = job.kind === 'file' ? 'downloading' : 'saving';
  }
}

// chrome.downloads requests bypass the extension request hooks, so we can't give them the
// page's Referer. When a server refuses one, retry through fetch() in the offscreen
// document (which does get the Referer/Origin rule) and hand the result over as a blob.
const AUTH_ERRORS = new Set(['SERVER_FORBIDDEN', 'SERVER_UNAUTHORIZED']);
const usesOffscreen = (job) => job.kind === 'hls' || job.kind === 'dash' || job.fallback;

function shouldFallback(job, file, mime = '') {
  if (job.kind !== 'file' || job.fallback) return false;
  if (isNotMediaMime(mime)) return true; // the browser got a web page / error text, not media (soft-failing servers answer 200)
  return file.state === 'interrupted' && AUTH_ERRORS.has(file.error);
}

/** Stop a browser download, delete whatever it wrote and forget it (used when it turned out not to be a video). */
async function discardDownload(id) {
  await chrome.downloads.cancel(id).catch(() => {});
  await chrome.downloads.removeFile(id).catch(() => {});
  await chrome.downloads.erase({ id }).catch(() => {});
}

function switchToFetch(job) {
  job.fallback = true;
  job.files = [];
  job.handover = false;
  job.status = 'downloading';
  job.error = undefined;
  job.ruleHeld = !!job.referer;
  job.progress = { done: 0, total: 0, bytes: 0, unit: 'bytes' };
}

async function startFetchFallback(job) {
  try {
    await acquireRule(job.referer);
    await ensureOffscreen();
    await toOffscreen({ type: 'start-file', job: { jobId: job.id, url: job.url, filename: job.title } });
  } catch (e) {
    await failJob(job.id, e.message || String(e));
  }
}

async function trackDownload(jobId, downloadId, name, blobUrl, extra = {}) {
  // Look the download up *after* it is registered on the job: it may already be finished
  // and its onChanged event would have found no owner.
  let fallback = false;
  const job = await updateJob(jobId, async (j) => {
    const [d] = await chrome.downloads.search({ id: downloadId });
    const file = { name, downloadId, blobUrl: blobUrl || null, state: d?.state || 'in_progress', error: d?.error, ...extra };
    j.files.push(file);
    if (shouldFallback(j, file, d?.mime)) {
      switchToFetch(j);
      fallback = true;
    } else {
      recompute(j);
    }
  });
  if (fallback) {
    await discardDownload(downloadId);
    await startFetchFallback(job);
  } else if (job && !ACTIVE.has(job.status)) {
    await finishJob(job);
  }
}

/** Idempotent: drops the job's hold on the Referer rule (if it still has one). */
async function releaseJobRule(id) {
  let referer = null;
  await updateJob(id, (j) => {
    if (j.ruleHeld) {
      j.ruleHeld = false;
      referer = j.referer;
    }
  });
  if (referer) await releaseRule(referer);
}

async function finishJob(job) {
  await releaseJobRule(job.id);
  await maybeCloseOffscreen();
}

chrome.downloads.onChanged.addListener(async (delta) => {
  if (!delta.state && !delta.error && !delta.mime) return;
  const owner = (await allJobs()).find((j) => j.files.some((f) => f.downloadId === delta.id));
  if (!owner) return;
  // The content type may arrive in a different event than the state change; ask the browser.
  const mime = owner.kind === 'file' && !owner.fallback ? (await chrome.downloads.search({ id: delta.id }))[0]?.mime : '';
  let revoke = null;
  let pageRevoke = null;
  let fallback = false;
  const wasActive = ACTIVE.has(owner.status);
  const job = await updateJob(owner.id, (j) => {
    const f = j.files.find((x) => x.downloadId === delta.id);
    if (delta.state) f.state = delta.state.current;
    if (delta.error) f.error = delta.error.current;
    if ((f.state === 'complete' || f.state === 'interrupted') && f.blobUrl) {
      revoke = f.blobUrl;
      f.blobUrl = null;
    }
    if ((f.state === 'complete' || f.state === 'interrupted') && f.pageUrl) {
      pageRevoke = { page: f.page, url: f.pageUrl }; // a captured recording: its blob: URL lives in the page
      f.pageUrl = null;
    }
    if (shouldFallback(j, f, mime)) {
      switchToFetch(j);
      fallback = true;
    } else {
      recompute(j);
    }
  });
  if (revoke) toOffscreen({ type: 'revoke', blobUrl: revoke });
  if (pageRevoke) revokeInPage(pageRevoke.page, pageRevoke.url);
  if (fallback) {
    await discardDownload(delta.id);
    await startFetchFallback(job);
  } else if (job && wasActive && !ACTIVE.has(job.status)) {
    await finishJob(job);
  } else if (job && usesOffscreen(job)) {
    await maybeCloseOffscreen();
  }
});

async function startDownload({ tabId, itemId, variantIndex = 0, audioIndex = 0 }) {
  const item = (await loadItems(tabId)).find((i) => i.id === itemId);
  if (!item) throw new Error('Video not found – reload the page and try again.');
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const pageTitle = tab?.title || '';
  const settings = await getSettings();

  const job = {
    id: crypto.randomUUID(),
    tabId,
    itemId,
    kind: item.kind,
    referer: item.referer || '',
    status: 'starting',
    progress: { done: 0, total: 0, bytes: 0 },
    files: [],
    handover: false,
    createdAt: Date.now(),
  };

  if (item.kind === 'capture') {
    const c = item.capture || {};
    if (c.drm) throw new Error("This player's media is DRM-protected (encrypted), so it can't be saved.");
    if (!c.seconds) throw new Error('Nothing has been recorded from this player yet – let it play for a moment.');
    job.title = sanitizeFilename(pageTitle || hostOf(item.referer) || 'video');
    job.progress = { phase: 'assembling' };
    await saveJob(job);
    try {
      // The recording lives in the page (as blobs); it assembles the file there and sends back blob: URLs.
      await chrome.tabs.sendMessage(tabId, { type: 'capture-save', jobId: job.id, ms: item.msId }, { frameId: item.frameId });
    } catch {
      await failJob(job.id, "The page can't be reached any more – reload it, let the video play and try again.");
    }
    return job.id;
  }

  if (item.kind === 'file') {
    job.title = directFileName(item, pageTitle);
    job.url = item.url;
    job.handover = true; // nothing for us to fetch: the browser does it all
    await saveJob(job);
    try {
      const downloadId = await chrome.downloads.download({
        url: item.url,
        filename: job.title,
        conflictAction: 'uniquify',
      });
      await trackDownload(job.id, downloadId, job.title, null);
    } catch (e) {
      await failJob(job.id, e.message || String(e));
    }
    return job.id;
  }

  if (item.kind === 'hls') {
    let playlistUrl = item.url;
    let audioUrl = null;
    let quality = '';
    if (item.probe?.type === 'master') {
      const v = item.probe.variants[variantIndex] || item.probe.variants[0];
      playlistUrl = v.url;
      audioUrl = v.audio?.url || null;
      quality = v.height ? `${v.height}p` : '';
    }
    const title = pageTitle || hostOf(item.url) || basenameFromUrl(item.url);
    const baseName = sanitizeFilename(quality ? `${title} ${quality}` : title);
    job.title = baseName;
    job.ruleHeld = !!job.referer;
    await saveJob(job);
    await acquireRule(job.referer);
    try {
      await ensureOffscreen();
      await toOffscreen({
        type: 'start-hls',
        job: { jobId: job.id, playlistUrl, audioUrl, baseName, convert: settings.convertMp4 },
      });
    } catch (e) {
      await failJob(job.id, e.message || String(e));
    }
    return job.id;
  }

  if (item.kind === 'dash') {
    const p = item.probe;
    if (!p || p.status !== 'ok') throw new Error('The manifest is still being analysed – try again in a moment.');
    if (p.drm) throw new Error(`This stream is DRM-protected (${p.drm}) and can't be downloaded.`);
    const video = p.video[variantIndex] || p.video[0] || null;
    const audio = p.audio[audioIndex] || p.audio[0] || null;
    if (!video && !audio) throw new Error('The manifest has no downloadable video or audio streams.');
    const title = pageTitle || hostOf(item.url) || basenameFromUrl(item.url);
    const quality = video?.height ? `${video.height}p` : '';
    job.title = sanitizeFilename(quality ? `${title} ${quality}` : title);
    job.ruleHeld = !!job.referer;
    await saveJob(job);
    await acquireRule(job.referer);
    try {
      await ensureOffscreen();
      await toOffscreen({
        type: 'start-dash',
        job: { jobId: job.id, mpdUrl: item.url, videoKey: video?.key || null, audioKey: audio?.key || null, baseName: job.title },
      });
    } catch (e) {
      await failJob(job.id, e.message || String(e));
    }
    return job.id;
  }

  throw new Error('This stream type cannot be downloaded directly.');
}

async function failJob(id, error, status = 'error') {
  const job = await updateJob(id, (j) => {
    if (j.status === 'error' || j.status === 'canceled') return;
    j.status = status;
    j.error = status === 'error' ? error : undefined;
  });
  if (job) await finishJob(job);
}

async function cancelJob(id) {
  const job = (await chrome.storage.session.get(jobKey(id)))[jobKey(id)];
  if (!job || !ACTIVE.has(job.status)) return;
  if (usesOffscreen(job)) await toOffscreen({ type: 'cancel', jobId: id });
  await failJob(id, '', 'canceled');
  for (const f of job.files) if (f.state === 'in_progress') chrome.downloads.cancel(f.downloadId).catch(() => {});
}

// ---------------------------------------------------------------------------
// Capture: recordings of MediaSource players. The content script that holds the recording builds the
// file(s) and gives us blob: URLs (of the page's origin); the browser's download manager can read those.
// ---------------------------------------------------------------------------

const revokeInPage = (page, url) =>
  chrome.tabs.sendMessage(page.tabId, { type: 'capture-revoke', url }, { frameId: page.frameId }).catch(() => {});

async function onCaptureFiles(msg, page) {
  const job = (await chrome.storage.session.get(jobKey(msg.jobId)))[jobKey(msg.jobId)];
  if (!job || job.status === 'canceled' || job.status === 'error') {
    for (const f of msg.files) revokeInPage(page, f.url);
    return;
  }
  try {
    for (const f of msg.files) {
      const name = `${job.title}${f.label ? ` (${f.label})` : ''}.${f.ext}`;
      const downloadId = await chrome.downloads.download({ url: f.url, filename: name, conflictAction: 'uniquify' });
      await trackDownload(job.id, downloadId, name, null, { page, pageUrl: f.url });
    }
    const updated = await updateJob(job.id, (j) => {
      j.handover = true;
      j.notes = msg.notes || [];
      recompute(j);
    });
    if (updated && !ACTIVE.has(updated.status)) await finishJob(updated);
  } catch (e) {
    for (const f of msg.files) revokeInPage(page, f.url);
    await failJob(job.id, e.message || String(e));
  }
}

// Recording is opt-in (popup footer): the page-world hook and the relay are only registered while it is on,
// so with it off nothing is injected and no page is touched. Pages need a reload after switching it on,
// because the hook has to be there before the player starts.
const CAPTURE_SCRIPTS = [
  { id: 'capture-relay', js: ['lib/fmp4.js', 'lib/capture.js', 'capture-relay.js'], world: 'ISOLATED' },
  { id: 'capture-hook', js: ['capture-hook.js'], world: 'MAIN' },
].map((s) => ({ ...s, matches: ['http://*/*', 'https://*/*'], allFrames: true, runAt: 'document_start', persistAcrossSessions: true }));

let captureSync = Promise.resolve();
/** Makes the registered scripts match the setting. `refresh` re-registers them (after an update, so they run the new files). */
function syncCapture(refresh = false) {
  captureSync = captureSync
    .then(async () => {
      const { capture } = await getSettings();
      const ids = CAPTURE_SCRIPTS.map((s) => s.id);
      const have = await chrome.scripting.getRegisteredContentScripts({ ids });
      if (capture && have.length === ids.length && !refresh) return;
      if (have.length) await chrome.scripting.unregisterContentScripts({ ids: have.map((s) => s.id) });
      if (!capture) return;
      try {
        // frames created from about:blank / srcdoc / blob: (some players live in them) need the origin fallback
        await chrome.scripting.registerContentScripts(CAPTURE_SCRIPTS.map((s) => ({ ...s, matchOriginAsFallback: true })));
      } catch {
        await chrome.scripting.registerContentScripts(CAPTURE_SCRIPTS);
      }
    })
    .catch((e) => console.warn('capture scripts:', e));
  return captureSync;
}
syncCapture();
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings && !!changes.settings.oldValue?.capture !== !!changes.settings.newValue?.capture) syncCapture();
});

// ---------------------------------------------------------------------------
// Offscreen document
// ---------------------------------------------------------------------------

let creating = null;
async function ensureOffscreen() {
  if ((await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length) return;
  creating ??= chrome.offscreen
    .createDocument({
      url: 'offscreen.html',
      reasons: ['BLOBS'],
      justification: 'Assemble downloaded video segments into a single file and hand it to the downloads API.',
    })
    .finally(() => {
      creating = null;
    });
  await creating;
}

async function toOffscreen(msg) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await chrome.runtime.sendMessage({ target: 'offscreen', ...msg });
    } catch (e) {
      if (attempt >= 4) throw e;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

async function maybeCloseOffscreen() {
  const busy = (await allJobs()).some((j) => usesOffscreen(j) && (ACTIVE.has(j.status) || j.files.some((f) => f.blobUrl)));
  if (busy) return;
  if ((await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length) {
    await chrome.offscreen.closeDocument().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

const handlers = {
  // content script
  'dom-videos': (msg, sender) => onDomVideos(msg, sender),

  // popup
  probe: (msg) => probe(msg.tabId, msg.itemId),
  download: (msg) => startDownload(msg),
  cancel: (msg) => cancelJob(msg.jobId),
  'clear-jobs': () =>
    serial(async () => {
      const finished = (await allJobs()).filter((j) => !ACTIVE.has(j.status));
      await chrome.storage.session.remove(finished.map((j) => jobKey(j.id)));
    }),

  // capture relay (content script of the page that holds the recording)
  'capture-status': (msg, sender) => {
    const tabId = sender.tab?.id;
    if (tabId == null || tabId < 0 || !msg.status) return;
    return recordItem(tabId, {
      id: `capture:${sender.frameId}:${msg.ms}`,
      kind: 'capture',
      url: msg.status.url || '',
      frameId: sender.frameId,
      msId: msg.ms,
      capture: msg.status,
      referer: sender.url || '',
      sources: ['capture'],
    });
  },
  'capture-progress': (msg) =>
    updateJob(msg.jobId, (j) => {
      if (j.status === 'canceled' || j.status === 'error') return;
      j.status = 'downloading';
      j.progress = { phase: msg.phase };
    }),
  'capture-error': (msg) => failJob(msg.jobId, msg.error),
  'capture-files': (msg, sender) => onCaptureFiles(msg, { tabId: sender.tab?.id, frameId: sender.frameId }),

  // offscreen document
  progress: (msg) =>
    updateJob(msg.jobId, (j) => {
      if (j.status === 'canceled' || j.status === 'error') return;
      j.status = 'downloading';
      j.progress = msg.progress;
    }),
  'file-ready': async (msg) => {
    const job = (await chrome.storage.session.get(jobKey(msg.jobId)))[jobKey(msg.jobId)];
    if (!job || job.status === 'canceled') {
      toOffscreen({ type: 'revoke', blobUrl: msg.blobUrl });
      return;
    }
    try {
      const downloadId = await chrome.downloads.download({
        url: msg.blobUrl,
        filename: msg.filename,
        conflictAction: 'uniquify',
      });
      await trackDownload(msg.jobId, downloadId, msg.filename, msg.blobUrl);
    } catch (e) {
      toOffscreen({ type: 'revoke', blobUrl: msg.blobUrl });
      await failJob(msg.jobId, e.message || String(e));
    }
  },
  'handover-complete': async (msg) => {
    // Everything has been fetched; the browser may still be writing the file(s) to disk.
    const job = await updateJob(msg.jobId, (j) => {
      j.handover = true;
      recompute(j);
    });
    await releaseJobRule(msg.jobId);
    if (job && !ACTIVE.has(job.status)) await finishJob(job);
  },
  'job-error': (msg) => failJob(msg.jobId, msg.error),
  'job-canceled': (msg) => failJob(msg.jobId, '', 'canceled'),
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target === 'offscreen') return;
  const handler = handlers[msg?.type];
  if (!handler) return;
  Promise.resolve()
    .then(() => handler(msg, sender))
    .then((value) => sendResponse({ ok: true, value }))
    .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
  return true;
});

// ---------------------------------------------------------------------------
// Install: inject into tabs that were open before the extension was installed
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(async () => {
  syncCapture(true);
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
  for (const t of tabs) {
    chrome.scripting.executeScript({ target: { tabId: t.id, allFrames: true }, files: ['content.js'] }).catch(() => {});
  }
});
