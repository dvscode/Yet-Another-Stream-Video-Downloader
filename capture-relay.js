// Content script (isolated world, only registered while "capture" is on): collects what capture-hook.js saw in
// the page into one Recorder per SourceBuffer (lib/capture.js), reports a summary to the service worker so the
// popup can show it, and — when asked — assembles the recording into file(s) and hands blob: URLs to the worker.
// The media itself never leaves this page's process except as the file the user saves.

(() => {
  const CH = '__streamSaverCapture';
  const lib = globalThis.StreamSaverCapture;
  if (!lib || !chrome.runtime?.id) return;
  try {
    window.__streamSaverCaptureStop?.(); // an orphaned copy from before an extension reload
  } catch {
    /* ignore */
  }

  const CAP_BYTES = 2 * 2 ** 30; // stop recording beyond this: a page can play for hours
  const sources = new Map(); // MediaSource id -> { id, url, duration, ended, recs: Map(SourceBuffer id -> Recorder) }
  const sourceOfBuffer = new Map(); // SourceBuffer id -> MediaSource id
  let total = 0;
  let capped = false;
  let stopped = false;
  const issued = new Set(); // blob: URLs we created for saves

  const alive = () => {
    if (stopped) return false;
    if (!chrome.runtime?.id) {
      stop();
      return false;
    }
    return true;
  };
  const send = (msg) => {
    try {
      return chrome.runtime.sendMessage(msg).catch(() => {});
    } catch {
      stop();
    }
  };

  // The page can fire the hook's events too, so bound what it can make us keep (it only ever affects its own tab).
  const MAX_SOURCES = 32;
  const MAX_BUFFERS = 16;
  const sourceFor = (id) => {
    let s = sources.get(id);
    if (!s) {
      if (sources.size >= MAX_SOURCES) return null;
      sources.set(id, (s = { id, url: '', duration: 0, ended: false, recs: new Map(), sig: '' }));
    }
    return s;
  };
  const recorderFor = (s, sb, mime = '') => {
    let r = s.recs.get(sb);
    if (!r) {
      if (s.recs.size >= MAX_BUFFERS) return null;
      r = new lib.Recorder(String(mime).slice(0, 200));
      r.queue = Promise.resolve(); // appends are parsed strictly in order
      s.recs.set(sb, r);
      sourceOfBuffer.set(sb, s.id);
    }
    return r;
  };

  // ---- events from the hook
  function onHook(e) {
    if (!alive()) return;
    const m = e.detail;
    if (!m || typeof m !== 'object') return;
    switch (m.t) {
      case 'url': {
        const s = sourceFor(m.ms);
        if (s) s.url = String(m.url).slice(0, 2000);
        report();
        break;
      }
      case 'sb': {
        const s = sourceFor(m.ms);
        if (s) recorderFor(s, m.sb, m.mime);
        break;
      }
      case 'append': {
        if (!(m.blob instanceof Blob)) return;
        const s = sourceFor(m.ms);
        if (!s) return;
        s.duration = Number(m.dur) || s.duration;
        if (total + m.blob.size > CAP_BYTES) {
          capped = true;
          report();
          return;
        }
        const r = recorderFor(s, m.sb);
        if (!r) return;
        total += m.blob.size;
        r.queue = r.queue.then(() => r.append(m.blob, Number(m.to) || 0)).catch(() => {});
        report();
        break;
      }
      case 'abort':
        sources.get(sourceOfBuffer.get(m.sb))?.recs.get(m.sb)?.abort();
        break;
      case 'type':
        sources.get(sourceOfBuffer.get(m.sb))?.recs.get(m.sb)?.changeType(String(m.mime).slice(0, 200));
        break;
      case 'end': {
        const s = sourceFor(m.ms);
        if (!s) return;
        s.ended = true;
        s.duration = Number(m.dur) || s.duration;
        report();
        break;
      }
    }
  }
  window.addEventListener(CH, onHook);
  const hello = () => window.dispatchEvent(new CustomEvent(`${CH}:hello`));
  window.addEventListener(`${CH}:hook`, hello); // the hook came up after us
  hello(); // …or before us: deliver what it has queued

  // ---- status for the popup (throttled; only what changed)
  function statusOf(s) {
    const tracks = [...s.recs.values()].map((r) => r.summary()).filter((t) => t.appended);
    const playing = tracks.filter((t) => t.seconds > 0);
    return {
      url: s.url,
      duration: s.duration,
      ended: s.ended,
      seconds: playing.length ? Math.min(...playing.map((t) => t.seconds)) : 0,
      bytes: tracks.reduce((n, t) => n + t.bytes, 0),
      tracks,
      drm: tracks.some((t) => t.encrypted),
      capped,
    };
  }

  let timer = 0;
  function report() {
    if (!timer && alive()) timer = setTimeout(flushReports, 1000);
  }
  async function flushReports() {
    timer = 0;
    if (!alive()) return;
    for (const s of sources.values()) {
      if (![...s.recs.values()].some((r) => r.appended)) continue;
      await Promise.all([...s.recs.values()].map((r) => r.queue));
      const status = statusOf(s);
      const sig = JSON.stringify(status);
      if (sig === s.sig) continue;
      s.sig = sig;
      send({ type: 'capture-status', ms: s.id, status });
    }
  }

  // ---- saving
  async function save({ jobId, ms }) {
    try {
      const s = sources.get(ms);
      if (!s) throw new Error('This recording is gone – reload the page and let the video play again.');
      send({ type: 'capture-progress', jobId, phase: 'assembling' });
      await Promise.all([...s.recs.values()].map((r) => r.queue)); // let the parser catch up with the player
      const { files, notes } = await lib.assemble([...s.recs.values()]);
      const out = files.map((f) => {
        const url = URL.createObjectURL(f.blob);
        issued.add(url);
        return { url, ext: f.ext, label: f.label, bytes: f.blob.size };
      });
      send({ type: 'capture-files', jobId, files: out, notes });
    } catch (e) {
      send({ type: 'capture-error', jobId, error: e?.message || String(e) });
    }
  }

  const onMessage = (msg, sender, reply) => {
    if (msg?.type === 'capture-save') {
      reply?.({ ok: true });
      save(msg);
    } else if (msg?.type === 'capture-revoke') {
      URL.revokeObjectURL(msg.url);
      issued.delete(msg.url);
    }
  };
  chrome.runtime.onMessage.addListener(onMessage);

  function stop() {
    stopped = true;
    clearTimeout(timer);
    window.removeEventListener(CH, onHook);
    window.removeEventListener(`${CH}:hook`, hello);
    for (const u of issued) URL.revokeObjectURL(u);
    issued.clear();
    try {
      chrome.runtime.onMessage.removeListener(onMessage);
    } catch {
      /* the context is already gone */
    }
  }
  window.__streamSaverCaptureStop = stop;
})();
