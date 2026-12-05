// Page-world hook (only registered while "capture" is on in the popup): copies every chunk a player
// passes to SourceBuffer.appendBuffer() and tells capture-relay.js (the extension's content script) about it.
// Nothing else is changed: every call still goes to the original method, and an error in this file can
// never reach the page. Chunks are copied into Blobs (browser-managed storage, not the JS heap).
//
// Events travel as CustomEvents on `window`; the relay answers a "hello" so that chunks appended before it
// had started are delivered afterwards (both scripts run at document_start, in no fixed order).

(() => {
  'use strict';
  const FLAG = Symbol.for('streamSaver.captureHook');
  if (window[FLAG]) return;
  const MS = window.MediaSource;
  const SB = window.SourceBuffer;
  if (!MS || !SB || !MS.prototype.addSourceBuffer || !SB.prototype.appendBuffer) return;
  Object.defineProperty(window, FLAG, { value: true });

  const CH = '__streamSaverCapture';
  let seq = 0;
  const ids = new WeakMap();
  const idOf = (o) => {
    let id = ids.get(o);
    if (!id) ids.set(o, (id = ++seq));
    return id;
  };
  const owner = new WeakMap(); // SourceBuffer -> MediaSource

  let connected = false;
  const queue = [];
  let queued = 0;
  const deliver = (m) => window.dispatchEvent(new CustomEvent(CH, { detail: m }));
  const post = (m) => {
    if (connected) return deliver(m);
    const size = m.blob ? m.blob.size : 0;
    if (queue.length < 256 && queued + size < 64 * 2 ** 20) {
      queue.push(m); // the relay is not up yet: keep it for a moment
      queued += size;
    }
  };
  window.addEventListener(`${CH}:hello`, () => {
    connected = true;
    for (const m of queue.splice(0)) deliver(m);
    queued = 0;
  });

  const safely = (fn) => {
    try {
      fn();
    } catch {
      /* never let the hook disturb the page */
    }
  };
  const wrap = (proto, name, make) => {
    const original = proto[name];
    if (typeof original !== 'function') return;
    const wrapped = make(original);
    Object.defineProperty(wrapped, 'name', { value: name });
    proto[name] = wrapped;
  };

  wrap(MS.prototype, 'addSourceBuffer', (original) =>
    function () {
      const sb = original.apply(this, arguments);
      safely(() => {
        owner.set(sb, this);
        post({ t: 'sb', ms: idOf(this), sb: idOf(sb), mime: String(arguments[0]) });
      });
      return sb;
    },
  );

  wrap(SB.prototype, 'appendBuffer', (original) =>
    function (data) {
      const result = original.apply(this, arguments); // throws → nothing was accepted → nothing is recorded
      safely(() => {
        const ms = owner.get(this);
        if (!ms) return;
        post({
          t: 'append',
          ms: idOf(ms),
          sb: idOf(this),
          blob: new Blob([data]), // a copy: the player may reuse its buffer
          to: this.timestampOffset || 0,
          dur: Number.isFinite(ms.duration) ? ms.duration : 0,
        });
      });
      return result;
    },
  );

  wrap(SB.prototype, 'abort', (original) =>
    function () {
      const result = original.apply(this, arguments);
      safely(() => owner.has(this) && post({ t: 'abort', sb: idOf(this) }));
      return result;
    },
  );

  wrap(SB.prototype, 'changeType', (original) =>
    function () {
      const result = original.apply(this, arguments);
      safely(() => owner.has(this) && post({ t: 'type', sb: idOf(this), mime: String(arguments[0]) }));
      return result;
    },
  );

  wrap(MS.prototype, 'endOfStream', (original) =>
    function () {
      const result = original.apply(this, arguments);
      safely(() => post({ t: 'end', ms: idOf(this), dur: Number.isFinite(this.duration) ? this.duration : 0 }));
      return result;
    },
  );

  // blob: URL of the MediaSource <-> the <video> that plays it
  wrap(URL, 'createObjectURL', (original) =>
    function (obj) {
      const url = original.apply(this, arguments);
      safely(() => obj instanceof MS && post({ t: 'url', ms: idOf(obj), url }));
      return url;
    },
  );

  safely(() => window.dispatchEvent(new CustomEvent(`${CH}:hook`)));
})();
