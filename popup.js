import {
  basenameFromUrl,
  formatBytes,
  formatDuration,
  getSettings,
  hostOf,
  saveSettings,
  THEMES,
  visibleItems,
  ytdlpCommand,
} from './lib/util.js';

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------------------
// Look: phosphor colour, CRT effects, typed status line
// ---------------------------------------------------------------------------

const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
let look = { theme: 'green', crt: true, capture: false };

function applyLook(s) {
  look = { theme: THEMES.includes(s.theme) ? s.theme : 'green', crt: s.crt !== false, capture: !!s.capture };
  document.documentElement.dataset.theme = look.theme;
  document.documentElement.classList.toggle('no-crt', !look.crt);
  $('theme').textContent = `theme: ${look.theme}`;
  $('crt').textContent = `crt: ${look.crt ? 'on' : 'off'}`;
  $('capture').textContent = `capture: ${look.capture ? 'on' : 'off'}`;
}

// Applied before anything else is awaited, so there is no flash of the default colours.
applyLook(await getSettings());
$('ver').textContent = `v${chrome.runtime.getManifest().version}`;

let typer = 0;
/** The status line "types" itself whenever its text changes (instantly with reduced motion / CRT off). */
function setStatus(text) {
  const el = $('status');
  if (el.dataset.full === text) return;
  el.dataset.full = text;
  clearInterval(typer);
  if (reduceMotion || !look.crt) {
    el.textContent = text;
    return;
  }
  let n = 0;
  el.textContent = '';
  typer = setInterval(() => {
    el.textContent = text.slice(0, ++n);
    if (n >= text.length) clearInterval(typer);
  }, 20);
}

// `?tabId=` lets the popup be opened as a normal tab for testing.
const params = new URLSearchParams(location.search);
const tabId = params.has('tabId')
  ? Number(params.get('tabId'))
  : (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
const tab = tabId != null ? await chrome.tabs.get(tabId).catch(() => null) : null;

const KEY = `tab:${tabId}`;
const selectedVariant = new Map(); // itemId -> video/variant index (survives re-renders)
const selectedAudio = new Map(); // itemId -> audio track index (DASH)
const probing = new Set(); // itemIds we have already asked the worker to probe
const copied = new Map(); // button id -> timeout (for "Copied!" feedback)
const directProgress = new Map(); // jobId -> {received,total} for direct downloads

/** Tiny DOM builder. Text always goes through textContent: page titles/URLs are untrusted. */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) el[k] = v;
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c);
  return el;
}

const call = (msg) =>
  chrome.runtime.sendMessage(msg).then((res) => {
    if (res && !res.ok) throw new Error(res.error);
    return res?.value;
  });

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const KIND_LABEL = { hls: 'HLS', file: 'FILE', dash: 'DASH', blob: 'BLOB', capture: 'REC' };

function itemTitle(item) {
  if (item.kind === 'file') return basenameFromUrl(item.url) || tab?.title || 'video';
  if (item.kind === 'blob' || item.kind === 'capture') return tab?.title || 'Video player';
  return tab?.title || hostOf(item.url);
}

/** host/…/last/two-segments – enough to tell several playlists of one page apart. */
function shortUrl(url) {
  try {
    const u = new URL(url);
    const segs = u.pathname.split('/').filter(Boolean);
    return `${u.host}${segs.length > 2 ? '/…' : ''}/${segs.slice(-2).join('/')}`;
  } catch {
    return url;
  }
}

function itemMeta(item) {
  const probe = item.probe;
  const parts = [];
  if (item.kind === 'capture') {
    const c = item.capture || {};
    const video = (c.tracks || []).find((t) => t.height);
    if (video) parts.push(`${video.width}×${video.height}`);
    if (c.seconds) parts.push(`${formatDuration(c.seconds)} recorded`);
    if (c.bytes) parts.push(formatBytes(c.bytes));
    return parts.join(' · ');
  }
  if (item.width && item.height) parts.push(`${item.width}×${item.height}`);
  const duration = item.duration || (probe?.type === 'media' || probe?.type === 'dash' ? probe.duration : 0);
  if (duration) parts.push(formatDuration(duration));
  if (item.size && item.kind === 'file') parts.push(formatBytes(item.size)); // a playlist's own byte size is noise
  parts.push(item.kind === 'hls' || item.kind === 'dash' ? shortUrl(item.url) : hostOf(item.url) || item.url);
  return parts.join(' · ');
}

function copyButton(id, label, text) {
  const btn = h('button', { class: 'btn secondary', title: text }, label);
  btn.addEventListener('click', async () => {
    await navigator.clipboard.writeText(text);
    btn.textContent = 'Copied!';
    clearTimeout(copied.get(id));
    copied.set(id, setTimeout(() => (btn.textContent = label), 1200));
  });
  return btn;
}

function actionsFor(item) {
  const id = item.id;
  const dl = (extra = {}, label = 'Download') =>
    h(
      'button',
      {
        class: 'btn',
        onclick: async (e) => {
          const btn = e.target;
          btn.disabled = true;
          setTimeout(() => (btn.disabled = false), 1200); // guard against double clicks
          try {
            await call({ type: 'download', tabId, itemId: id, variantIndex: selectedVariant.get(id) ?? 0, audioIndex: selectedAudio.get(id) ?? 0, ...extra });
          } catch (err) {
            alert(err.message);
          }
        },
      },
      label,
    );
  const tools = [copyButton(`url:${id}`, 'Copy URL', item.url), copyButton(`ytdlp:${id}`, 'yt-dlp', ytdlpCommand(item))];
  const notes = [];
  let button = null;

  if (item.kind === 'file') {
    button = dl();
  } else if (item.kind === 'hls') {
    const p = item.probe;
    if (!p || p.status === 'loading') {
      notes.push(h('div', { class: 'note' }, h('span', { class: 'spin' }), 'Analysing playlist…'));
    } else if (p.status === 'error') {
      notes.push(h('div', { class: 'note err' }, `Couldn't read playlist: ${p.error}`));
    } else if (p.type === 'master') {
      const select = h(
        'select',
        { onchange: (e) => selectedVariant.set(id, Number(e.target.value)) },
        p.variants.map((v, i) => h('option', { value: i, selected: (selectedVariant.get(id) ?? 0) === i }, v.label)),
      );
      notes.push(h('div', { class: 'row' }, h('span', { class: 'note' }, 'Quality'), select));
      button = dl();
    } else if (p.drm) {
      notes.push(h('div', { class: 'note err' }, `DRM-protected (${p.drm}) – can't be downloaded.`));
    } else {
      if (p.live) notes.push(h('div', { class: 'note warn' }, 'Live stream – only the segments currently listed will be saved.'));
      button = dl();
    }
  } else if (item.kind === 'dash') {
    const p = item.probe;
    const picker = (label, options, store) =>
      h(
        'div',
        { class: 'row' },
        h('span', { class: 'note' }, label),
        h(
          'select',
          { onchange: (e) => store.set(id, Number(e.target.value)) },
          options.map((o, i) => h('option', { value: i, selected: (store.get(id) ?? 0) === i }, o.label)),
        ),
      );
    if (!p || p.status === 'loading') {
      notes.push(h('div', { class: 'note' }, h('span', { class: 'spin' }), 'Analysing manifest…'));
    } else if (p.status === 'error') {
      notes.push(h('div', { class: 'note err' }, `Couldn't read manifest: ${p.error}`));
    } else if (p.drm) {
      notes.push(h('div', { class: 'note err' }, `DRM-protected (${p.drm}) – can't be downloaded.`));
    } else if (!p.video.length && !p.audio.length) {
      notes.push(h('div', { class: 'note' }, 'No downloadable video or audio streams in this manifest.'));
    } else {
      if (p.live) notes.push(h('div', { class: 'note warn' }, 'Live stream – only the segments currently listed will be saved.'));
      if (p.periodCount > 1) notes.push(h('div', { class: 'note warn' }, 'Several periods (ad breaks?) – only the longest one is saved.'));
      if (p.video.length > 1) notes.push(picker('Video', p.video, selectedVariant));
      if (p.audio.length > 1) notes.push(picker('Audio', p.audio, selectedAudio));
      button = dl();
    }
  } else if (item.kind === 'capture') {
    const c = item.capture || {};
    const parts = (c.tracks || [])
      .filter((t) => t.seconds > 0)
      .map((t) => `${t.kind === 'muxed' ? 'video+audio' : t.kind} ${formatDuration(t.seconds)}${t.height ? ` · ${t.height}p` : ''}`);
    notes.push(
      h(
        'div',
        { class: 'note' },
        `Recorded from the player while it played: ${parts.join(' · ') || 'starting…'}${c.duration && !c.ended ? ` (the player reports ${formatDuration(c.duration)})` : ''}. Only the part that has been played or buffered is saved.`,
      ),
    );
    if (c.drm) {
      notes.push(h('div', { class: 'note err' }, "DRM-protected (encrypted) – can't be saved."));
    } else {
      if (c.capped) notes.push(h('div', { class: 'note warn' }, 'Recording stopped at its 2 GB limit.'));
      if ((c.tracks || []).some((t) => t.gaps)) notes.push(h('div', { class: 'note warn' }, 'Parts were skipped or never loaded – the file will have gaps.'));
      button = dl({}, 'Save recording');
    }
    tools.length = 0;
  } else if (item.kind === 'blob') {
    notes.push(
      h(
        'div',
        { class: 'note' },
        look.capture
          ? "Capture is on, but nothing has been recorded from this player. It has to be switched on before the player starts: reload the page and press play."
          : "A player was found, but it feeds the video through MediaSource and no stream address has been seen. Press play and rescan (↻): an HLS/DASH/MP4 entry usually appears above. If none does, switch 'capture' on (bottom right) and reload the page: the extension can then record what the player plays and save it.",
      ),
    );
    if (look.capture) button = h('button', { class: 'btn', onclick: () => chrome.tabs.reload(tabId) }, 'Reload page');
    // Nothing to fetch ourselves – but a page-level tool may understand the site.
    if (/^https?:/i.test(tab?.url || '')) tools.splice(0, tools.length, copyButton(`page:${id}`, 'yt-dlp (page)', ytdlpCommand({ url: tab.url })));
    else tools.length = 0;
  }

  return { button, tools, notes };
}

/** @param {number|null} enterIndex position in the list for the wipe-in animation; null = no animation */
function renderItem(item, enterIndex = null) {
  const { button, tools, notes } = actionsFor(item);
  const card = renderCard(item, { button, tools, notes });
  if (enterIndex != null) {
    card.classList.add('enter');
    card.style.setProperty('--i', enterIndex);
    // Re-inserting a node restarts its CSS animation, so drop the class once it has played.
    card.addEventListener('animationend', (e) => {
      if (e.target === card) card.classList.remove('enter');
    });
  }
  return card;
}

function renderCard(item, { button, tools, notes }) {
  return h(
    'div',
    { class: `card${item.kind === 'blob' ? ' dim' : ''}` },
    h(
      'div',
      { class: 'row' },
      h('span', { class: `badge ${item.kind}` }, KIND_LABEL[item.kind]),
      h('div', { class: 'title', title: item.url }, itemTitle(item)),
    ),
    h('div', { class: 'meta', title: item.url }, itemMeta(item)),
    notes,
    h('div', { class: 'row' }, button, h('span', { class: 'spacer' }), tools),
  );
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

function jobProgress(job) {
  if (job.status === 'done') return { text: 'Saved', pct: 100, cls: 'ok' };
  if (job.status === 'error') return { text: job.error || 'Failed', cls: 'err' };
  if (job.status === 'canceled') return { text: 'Canceled' };
  if (job.status === 'saving') return { text: 'Saving to disk…', pct: 100 };
  if (job.progress?.unit === 'bytes') {
    const p = job.progress;
    if (p.phase === 'saving') return { text: 'Saving to disk…', pct: 100 };
    return p.total ? { text: `${formatBytes(p.done)} of ${formatBytes(p.total)}`, pct: (p.done / p.total) * 100 } : { text: formatBytes(p.done) || 'Starting…' };
  }
  if (job.kind === 'file') {
    const d = directProgress.get(job.id);
    if (d?.total) return { text: `${formatBytes(d.received)} of ${formatBytes(d.total)}`, pct: (d.received / d.total) * 100 };
    return { text: d?.received ? formatBytes(d.received) : 'Starting…' };
  }
  const p = job.progress || {};
  if (p.phase === 'assembling') return { text: 'Assembling file…', pct: 100 };
  if (!p.total) return { text: 'Reading playlist…' };
  return { text: `${p.done}/${p.total} segments · ${formatBytes(p.bytes)}`, pct: (p.done / p.total) * 100 };
}

// Job rows are built once per (status, file count) and then patched in place, so progress
// ticks never replace a button the user is in the middle of clicking.
const jobRows = new Map(); // jobId -> {sig, el, bar, fill, text}

function buildJobRow(job) {
  const active = ['starting', 'downloading', 'saving'].includes(job.status);
  const bar = h('div', { class: 'bar' }, h('i'));
  const text = h('div', { class: 'note' });
  const el = h(
    'div',
    { class: 'job' },
    h(
      'div',
      { class: 'row' },
      h('div', { class: 'title', title: job.files?.map((f) => f.name).join('\n') || job.title }, job.files?.[0]?.name || job.title || 'Video'),
      active && job.status !== 'saving'
        ? h('button', { class: 'link-btn', onclick: () => call({ type: 'cancel', jobId: job.id }) }, 'Cancel')
        : null,
      job.status === 'done' && job.files?.[0]
        ? h('button', { class: 'link-btn', onclick: () => chrome.downloads.show(job.files[0].downloadId) }, 'Show')
        : null,
    ),
    active || job.status === 'done' ? bar : null,
    text,
    job.files?.length > 1 && job.status === 'done' && job.kind !== 'capture'
      ? h('div', { class: 'note' }, 'Video and audio were saved as separate files (the stream keeps them apart).')
      : null,
    (job.notes || []).map((n) => h('div', { class: 'note' }, n)),
  );
  return { sig: jobSig(job), el, bar, fill: bar.firstChild, text };
}

const jobSig = (job) => `${job.status}|${job.files?.length || 0}|${job.error || ''}|${job.notes?.length || 0}`;

function syncJobRows(jobs) {
  const rows = jobs.map((job) => {
    let row = jobRows.get(job.id);
    if (!row || row.sig !== jobSig(job)) {
      row = buildJobRow(job);
      jobRows.set(job.id, row);
    }
    const prog = jobProgress(job);
    row.text.textContent = prog.text;
    row.text.className = `note ${prog.cls || ''}`;
    row.bar.classList.toggle('indeterminate', prog.pct == null);
    row.fill.style.width = prog.pct != null ? `${prog.pct}%` : '';
    return row;
  });
  for (const id of [...jobRows.keys()]) if (!jobs.some((j) => j.id === id)) jobRows.delete(id);
  setChildren($('jobs'), rows.map((r) => r.el));
}

/** replaceChildren, but a no-op when nothing changed (avoids detaching nodes mid-click). */
function setChildren(parent, nodes) {
  const same = parent.childNodes.length === nodes.length && nodes.every((n, i) => parent.childNodes[i] === n);
  if (!same) parent.replaceChildren(...nodes);
}

// ---------------------------------------------------------------------------
// Render loop
// ---------------------------------------------------------------------------

let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    render();
  });
}

async function render() {
  const [settings, stored] = await Promise.all([getSettings(), chrome.storage.session.get(null)]);
  const items = visibleItems(stored[KEY] || [], settings);
  const jobs = Object.entries(stored)
    .filter(([k]) => k.startsWith('job:'))
    .map(([, v]) => v)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 8);

  // The popup is the only place that needs variant lists, so probe lazily.
  for (const it of items) {
    // Playlists/manifests: variants, duration, DRM. Direct files only when we never saw their type on the wire.
    const needsProbe = it.kind === 'hls' || it.kind === 'dash' || (it.kind === 'file' && !it.contentType);
    if (needsProbe && !it.probe && !probing.has(it.id)) {
      probing.add(it.id);
      call({ type: 'probe', tabId, itemId: it.id }).catch(() => {});
    }
  }

  const real = items.filter((i) => i.kind !== 'blob').length;
  $('count').hidden = !real;
  $('count').textContent = real;

  const running = jobs.filter((j) => ['starting', 'downloading', 'saving'].includes(j.status)).length;
  setStatus(
    real
      ? `${real} stream${real === 1 ? '' : 's'} detected${running ? ` · ${running} download${running === 1 ? '' : 's'} running` : ''}`
      : items.length
        ? 'player found, no stream URL seen yet'
        : look.capture
          ? 'capture on – reload the page, then press play'
          : 'no streams yet – press play on the page',
  );

  // Cards are cached by content signature so an open <select> isn't torn down by
  // unrelated updates (e.g. download progress). A card wipes in the first time its item
  // is seen; rebuilds after a probe finishes do not replay the animation.
  const cards = items.map((item, i) => {
    const c = item.capture;
    const recording = c && [Math.floor(c.seconds), c.tracks?.length, Math.round(c.bytes / 1e6), c.drm, c.capped, c.ended, c.tracks?.some((t) => t.gaps)];
    const sig = JSON.stringify([item.url, item.probe, item.size, item.duration, item.width, item.height, recording, item.kind === 'blob' && look.capture]);
    let entry = cardCache.get(item.id);
    if (!entry || entry.sig !== sig) {
      entry = { sig, el: renderItem(item, seen.has(item.id) || reduceMotion ? null : i) };
      cardCache.set(item.id, entry);
      seen.add(item.id);
    }
    return entry.el;
  });
  for (const id of [...cardCache.keys()]) if (!items.some((i) => i.id === id)) cardCache.delete(id);

  setChildren($('list'), cards.length ? cards : [emptyState]);

  $('jobs-section').hidden = !jobs.length;
  syncJobRows(jobs);
}

const cardCache = new Map(); // itemId -> {sig, el}
const seen = new Set(); // itemIds that already got their wipe-in animation
const emptyState = h(
  'div',
  { class: 'empty' },
  h('b', {}, 'No videos detected yet'),
  'Start playing a video on the page – streams show up here as soon as the player requests them.',
);

// Direct downloads are handled by the browser; poll it for progress while we're open.
async function pollDirectDownloads() {
  const stored = await chrome.storage.session.get(null);
  let changed = false;
  for (const [k, job] of Object.entries(stored)) {
    if (!k.startsWith('job:') || job.kind !== 'file' || job.fallback || job.status !== 'downloading' || !job.files?.[0]) continue;
    const [d] = await chrome.downloads.search({ id: job.files[0].downloadId });
    if (!d) continue;
    const prev = directProgress.get(job.id);
    if (!prev || prev.received !== d.bytesReceived) {
      directProgress.set(job.id, { received: d.bytesReceived, total: d.totalBytes > 0 ? d.totalBytes : 0 });
      changed = true;
    }
  }
  if (changed) scheduleRender();
}
setInterval(pollDirectDownloads, 700);

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && Object.keys(changes).some((k) => k === KEY || k.startsWith('job:'))) scheduleRender();
  if (area === 'local' && changes.settings) {
    applyLook({ ...look, ...changes.settings.newValue });
    scheduleRender();
  }
});

// ---------------------------------------------------------------------------
// Footer controls
// ---------------------------------------------------------------------------

const settings = await getSettings();
$('convert').checked = settings.convertMp4;
$('minsize').value = settings.minSizeKB;
$('convert').addEventListener('change', (e) => saveSettings({ convertMp4: e.target.checked }));
$('minsize').addEventListener('change', (e) => saveSettings({ minSizeKB: Math.max(0, Number(e.target.value) || 0) }));
$('theme').addEventListener('click', () => saveSettings({ theme: THEMES[(THEMES.indexOf(look.theme) + 1) % THEMES.length] }));
$('crt').addEventListener('click', () => saveSettings({ crt: !look.crt }));
$('capture').addEventListener('click', () => saveSettings({ capture: !look.capture }));
$('clear').addEventListener('click', () => call({ type: 'clear-jobs' }));
$('rescan').addEventListener('click', () => {
  if (tabId != null) chrome.tabs.sendMessage(tabId, { type: 'rescan' }).catch(() => {});
});

render();
