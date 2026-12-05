// Content script (runs in every frame): reports <video> elements to the service worker.
// Network-level detection lives in background.js; this catches players that use a
// plain <video src> and tells us about blob:/MediaSource players we can't fetch.

(() => {
  // Replacing an orphaned copy left behind by an extension reload/update.
  try {
    window.__streamSaverStop?.();
  } catch {
    /* ignore */
  }

  const reported = new Map(); // video index -> JSON last sent
  let timer = 0;
  let stopped = false;

  function* allVideos(root) {
    yield* root.querySelectorAll('video');
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) yield* allVideos(el.shadowRoot);
    }
  }

  function sourceOf(video) {
    return video.currentSrc || video.src || video.querySelector('source[src]')?.src || '';
  }

  function scan() {
    timer = 0;
    if (stopped) return;
    if (!chrome.runtime?.id) return stop(); // extension was reloaded

    const videos = [];
    let idx = 0;
    for (const v of allVideos(document)) {
      const url = sourceOf(v);
      const i = idx++;
      if (!url || url.startsWith('data:')) continue;
      const info = {
        idx: i,
        url,
        duration: isFinite(v.duration) ? v.duration : 0,
        width: v.videoWidth || 0,
        height: v.videoHeight || 0,
      };
      const sig = JSON.stringify(info);
      if (reported.get(i) === sig) continue;
      reported.set(i, sig);
      videos.push(info);
    }
    if (!videos.length) return;
    try {
      chrome.runtime.sendMessage({ type: 'dom-videos', videos }).catch(() => {});
    } catch {
      stop();
    }
  }

  // Throttle (not debounce): busy pages mutate constantly but we still want updates.
  const schedule = () => {
    if (!timer && !stopped) timer = setTimeout(scan, 600);
  };

  const observer = new MutationObserver(schedule);
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['src'],
  });

  // Media events don't bubble, but they can be captured on the document.
  const events = ['loadstart', 'loadedmetadata', 'durationchange', 'play'];
  for (const e of events) document.addEventListener(e, schedule, true);

  const onMessage = (msg) => {
    if (msg?.type === 'rescan') {
      reported.clear();
      scan();
    }
  };
  chrome.runtime.onMessage.addListener(onMessage);

  function stop() {
    stopped = true;
    observer.disconnect();
    clearTimeout(timer);
    for (const e of events) document.removeEventListener(e, schedule, true);
    try {
      chrome.runtime.onMessage.removeListener(onMessage);
    } catch {
      /* context already gone */
    }
  }
  window.__streamSaverStop = stop;

  scan();
})();
