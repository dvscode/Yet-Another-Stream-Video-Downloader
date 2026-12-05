// Recording what a MediaSource player is fed, and turning it back into a file.
//
// Players that stream through MediaSource have no file to fetch: they download signed or wrapped chunks,
// unwrap them and hand the media bytes to SourceBuffer.appendBuffer(). capture-hook.js (page world) sees
// those calls, capture-relay.js (content script) feeds every appended chunk to a Recorder, and `assemble()`
// writes what was recorded as one MP4 (video + audio joined, no re-encoding) or as WebM files.
//
// What a Recorder copes with, because real players do all of it:
//   * chunks that are not segment-aligned (a fragment arriving in several appendBuffer calls),
//   * the same segment appended again (seeking, quota retries) and segments appended out of order,
//   * the init segment re-appended before every segment, or a new init for another quality
//     (the longest consistent run wins; the rest is reported, not mixed in),
//   * encrypted media (CENC / WebM ContentEncryption): detected, and refused by `assemble()`.
// Only MP4 (fragmented) and WebM are understood. Bytes are kept as Blob slices, so memory use is the
// browser's own (disk-backed) blob storage, not JS heap.
//
// A plain script publishing `globalThis.StreamSaverCapture` (see lib/fmp4.js for why).

globalThis.StreamSaverCapture = (() => {
  const u16 = (b, o) => (b[o] << 8) | b[o + 1];
  const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
  const u64 = (b, o) => u32(b, o) * 2 ** 32 + u32(b, o + 4);
  const type4 = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

  /** FNV-1a: only used to tell identical init segments from different ones. */
  function fnv(bytes) {
    let h = 0x811c9dc5;
    for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 0x01000193) >>> 0;
    return `${h.toString(36)}.${bytes.length}`;
  }

  function hasAscii(b, start, end, word) {
    const c = [...word].map((ch) => ch.charCodeAt(0));
    for (let i = start; i + c.length <= end; i++) if (c.every((x, k) => b[i + k] === x)) return true;
    return false;
  }

  class CaptureError extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
    }
  }

  // -------------------------------------------------------------------------
  // MP4
  // -------------------------------------------------------------------------

  /** Boxes in b[start, end); stops quietly at anything malformed. */
  function* boxes(b, start = 0, end = b.length) {
    let o = start;
    while (o + 8 <= end) {
      let size = u32(b, o);
      let hdr = 8;
      if (size === 1) {
        if (o + 16 > end) return;
        size = u64(b, o + 8);
        hdr = 16;
      } else if (size === 0) {
        size = end - o;
      }
      if (size < hdr || o + size > end) return;
      yield { type: type4(b, o + 4), start: o, size, payload: o + hdr, end: o + size };
      o += size;
    }
  }
  const kids = (b, box) => [...boxes(b, box.payload, box.end)];
  const kid = (b, box, type) => kids(b, box).find((k) => k.type === type);
  const dig = (b, box, ...path) => path.reduce((x, t) => x && kid(b, x, t), box);

  /** Tracks of an init segment (ftyp + moov): id, kind, timescale, size, encryption. null if there is no moov yet. */
  function parseMp4Init(b) {
    const moov = [...boxes(b)].find((x) => x.type === 'moov');
    if (!moov) return null;
    const trexDuration = new Map();
    const mvex = kid(b, moov, 'mvex');
    if (mvex) for (const t of kids(b, mvex)) if (t.type === 'trex') trexDuration.set(u32(b, t.payload + 4), u32(b, t.payload + 12));

    const tracks = [];
    for (const trak of kids(b, moov).filter((x) => x.type === 'trak')) {
      const tkhd = kid(b, trak, 'tkhd');
      const mdia = kid(b, trak, 'mdia');
      const mdhd = mdia && kid(b, mdia, 'mdhd');
      const hdlr = mdia && kid(b, mdia, 'hdlr');
      if (!tkhd || !mdhd || !hdlr) continue;
      const id = u32(b, tkhd.payload + (b[tkhd.payload] === 1 ? 20 : 12));
      const timescale = u32(b, mdhd.payload + (b[mdhd.payload] === 1 ? 20 : 12));
      const handler = type4(b, hdlr.payload + 8);
      const kind = handler === 'vide' ? 'video' : handler === 'soun' ? 'audio' : 'text';
      const stsd = dig(b, mdia, 'minf', 'stbl', 'stsd');
      const entry = stsd && [...boxes(b, stsd.payload + 8, stsd.end)][0];
      const t = { id, kind, timescale, codec: entry?.type || '', defaultDuration: trexDuration.get(id) || 0, width: 0, height: 0, encrypted: false };
      if (entry) {
        t.encrypted = /^enc[vatsm]$/.test(entry.type) || hasAscii(b, entry.start, entry.end, 'sinf');
        if (kind === 'video' && entry.size >= 36) {
          t.width = u16(b, entry.start + 32);
          t.height = u16(b, entry.start + 34);
        }
      }
      tracks.push(t);
    }
    if (!tracks.length) return null;
    return { container: 'mp4', tracks, encrypted: tracks.some((t) => t.encrypted) };
  }

  /** Start time and length (seconds) of one moof; for a muxed fragment the video track's, else the first track's. */
  function fragmentTiming(moof, init) {
    const top = [...boxes(moof)][0];
    if (!top || top.type !== 'moof') return null;
    let first = null;
    for (const traf of kids(moof, top).filter((x) => x.type === 'traf')) {
      const tfhd = kid(moof, traf, 'tfhd');
      if (!tfhd) continue;
      const flags = u32(moof, tfhd.payload) & 0xffffff;
      const trackId = u32(moof, tfhd.payload + 4);
      const track = init?.tracks.find((t) => t.id === trackId);
      let p = tfhd.payload + 8;
      if (flags & 0x1) p += 8; // base_data_offset
      if (flags & 0x2) p += 4; // sample_description_index
      const defaultDuration = flags & 0x8 ? u32(moof, p) : track?.defaultDuration || 0;
      const tfdt = kid(moof, traf, 'tfdt');
      const ticks = tfdt ? (moof[tfdt.payload] === 1 ? u64(moof, tfdt.payload + 4) : u32(moof, tfdt.payload + 4)) : null;

      let length = 0;
      for (const trun of kids(moof, traf).filter((x) => x.type === 'trun')) {
        const tf = u32(moof, trun.payload) & 0xffffff;
        const count = u32(moof, trun.payload + 4);
        let q = trun.payload + 8;
        if (tf & 0x1) q += 4; // data_offset
        if (tf & 0x4) q += 4; // first_sample_flags
        if (tf & 0x100) {
          const stride = 4 * (1 + !!(tf & 0x200) + !!(tf & 0x400) + !!(tf & 0x800));
          for (let i = 0; i < count && q + i * stride + 4 <= moof.length; i++) length += u32(moof, q + i * stride);
        } else {
          length += count * defaultDuration;
        }
      }
      const scale = track?.timescale || 0;
      const t = { ticks, time: ticks != null && scale ? ticks / scale : null, duration: scale ? length / scale : 0, kind: track?.kind || '' };
      if (!first || (t.kind === 'video' && first.kind !== 'video')) first = t;
    }
    return first;
  }

  async function mp4Header(blob, o) {
    const b = new Uint8Array(await blob.slice(o, o + 16).arrayBuffer());
    if (b.length < 8) return null;
    let size = u32(b, 0);
    let hdr = 8;
    if (size === 1) {
      if (b.length < 16) return null;
      size = u64(b, 8);
      hdr = 16;
    } else if (size === 0) {
      size = blob.size - o;
    }
    const type = type4(b, 4);
    return { type, size, bad: size < hdr || !/^[\x20-\x7e]{4}$/.test(type) };
  }

  /**
   * Splits appended bytes into init segments and whole fragments (moof + mdat).
   * @returns {{pieces: Array, rest: Blob|null}} `rest` is an unfinished box: prepend it to the next append
   */
  async function scanMp4(data) {
    const pieces = [];
    let o = 0;
    let init = null;
    const flush = () => {
      if (init) pieces.push({ type: 'init', blob: data.slice(init.from, init.to), fresh: init.ftyp });
      init = null;
    };
    while (o < data.size) {
      const h = await mp4Header(data, o);
      if (!h) break;
      if (h.bad) {
        o = data.size; // not MP4 (any more): drop it rather than loop forever
        break;
      }
      const end = o + h.size;
      if (end > data.size) break; // unfinished
      if (h.type === 'ftyp' || h.type === 'moov') {
        if (init) init.to = end;
        else init = { from: o, to: end, ftyp: h.type === 'ftyp' };
        o = end;
        continue;
      }
      flush();
      if (h.type === 'moof') {
        const next = await mp4Header(data, end);
        if (!next || next.bad || end + next.size > data.size) break; // the mdat is still on its way
        if (next.type === 'mdat') {
          const moof = new Uint8Array(await data.slice(o, end).arrayBuffer());
          pieces.push({ type: 'frag', blob: data.slice(o, end + next.size), moof });
          o = end + next.size;
          continue;
        }
      }
      o = end; // styp, sidx, emsg, prft, free …
    }
    flush();
    return { pieces, rest: o < data.size ? data.slice(o) : null };
  }

  // -------------------------------------------------------------------------
  // WebM (EBML)
  // -------------------------------------------------------------------------

  const ID = {
    EBML: 0x1a45dfa3, SEGMENT: 0x18538067, CLUSTER: 0x1f43b675, INFO: 0x1549a966, TRACKS: 0x1654ae6b,
    TRACK_ENTRY: 0xae, TIMECODE_SCALE: 0x2ad7b1, TIMECODE: 0xe7, TRACK_NUMBER: 0xd7, TRACK_TYPE: 0x83,
    CODEC_ID: 0x86, VIDEO: 0xe0, WIDTH: 0xb0, HEIGHT: 0xba, ENCODINGS: 0x6d80, ENCRYPTION: 0x5035,
  };

  function ebmlId(b, o) {
    const f = b[o];
    const len = f >= 0x80 ? 1 : f >= 0x40 ? 2 : f >= 0x20 ? 3 : f >= 0x10 ? 4 : 0;
    if (!len || o + len > b.length) return null;
    let id = 0;
    for (let i = 0; i < len; i++) id = id * 256 + b[o + i];
    return { id, len };
  }

  /** size < 0 means "unknown" (all value bits set) */
  function ebmlSize(b, o) {
    const f = b[o];
    let len = 1;
    let mask = 0x80;
    while (len <= 8 && !(f & mask)) {
      len++;
      mask >>= 1;
    }
    if (len > 8 || o + len > b.length) return null;
    let v = f & (mask - 1);
    let ones = v === mask - 1;
    for (let i = 1; i < len; i++) {
      v = v * 256 + b[o + i];
      if (b[o + i] !== 0xff) ones = false;
    }
    return { size: ones ? -1 : v, len };
  }

  const ebmlUint = (b, start, len) => {
    let v = 0;
    for (let i = 0; i < len; i++) v = v * 256 + b[start + i];
    return v;
  };

  function* ebmlChildren(b, start, end) {
    let o = start;
    while (o < end) {
      const id = ebmlId(b, o);
      const sz = id && ebmlSize(b, o + id.len);
      if (!sz) return;
      const payload = o + id.len + sz.len;
      const stop = sz.size < 0 ? end : Math.min(end, payload + sz.size);
      yield { id: id.id, start: o, payload, end: stop };
      o = stop;
    }
  }

  function parseWebmInit(b) {
    let timecodeScale = 1e6;
    const tracks = [];
    const segment = [...ebmlChildren(b, 0, b.length)].find((e) => e.id === ID.SEGMENT);
    if (!segment) return null;
    for (const el of ebmlChildren(b, segment.payload, segment.end)) {
      if (el.id === ID.INFO) {
        for (const c of ebmlChildren(b, el.payload, el.end)) if (c.id === ID.TIMECODE_SCALE) timecodeScale = ebmlUint(b, c.payload, c.end - c.payload) || timecodeScale;
      } else if (el.id === ID.TRACKS) {
        for (const entry of ebmlChildren(b, el.payload, el.end)) {
          if (entry.id !== ID.TRACK_ENTRY) continue;
          const t = { id: 0, kind: 'text', codec: '', width: 0, height: 0, encrypted: false };
          for (const f of ebmlChildren(b, entry.payload, entry.end)) {
            if (f.id === ID.TRACK_NUMBER) t.id = ebmlUint(b, f.payload, f.end - f.payload);
            else if (f.id === ID.TRACK_TYPE) t.kind = { 1: 'video', 2: 'audio' }[ebmlUint(b, f.payload, f.end - f.payload)] || 'text';
            else if (f.id === ID.CODEC_ID) t.codec = String.fromCharCode(...b.subarray(f.payload, f.end));
            else if (f.id === ID.VIDEO) {
              for (const v of ebmlChildren(b, f.payload, f.end)) {
                if (v.id === ID.WIDTH) t.width = ebmlUint(b, v.payload, v.end - v.payload);
                else if (v.id === ID.HEIGHT) t.height = ebmlUint(b, v.payload, v.end - v.payload);
              }
            } else if (f.id === ID.ENCODINGS) {
              // ContentEncodings → ContentEncoding → ContentEncryption (header stripping / compression are harmless)
              for (const enc of ebmlChildren(b, f.payload, f.end)) for (const x of ebmlChildren(b, enc.payload, enc.end)) if (x.id === ID.ENCRYPTION) t.encrypted = true;
            }
          }
          tracks.push(t);
        }
      }
    }
    if (!tracks.length) return null;
    return { container: 'webm', timecodeScale, tracks, encrypted: tracks.some((t) => t.encrypted) };
  }

  /** `state.seenCluster` remembers across appends that the header has been passed. */
  async function scanWebm(data, state) {
    const pieces = [];
    let o = 0;
    let init = null;
    const flush = () => {
      if (init) pieces.push({ type: 'init', blob: data.slice(init.from, init.to), fresh: init.fresh });
      init = null;
    };
    while (o < data.size) {
      const w = new Uint8Array(await data.slice(o, o + 16).arrayBuffer());
      const id = ebmlId(w, 0);
      const sz = id && ebmlSize(w, id.len);
      if (!sz) break;
      const hlen = id.len + sz.len;

      if (id.id === ID.SEGMENT) {
        // its children follow directly: only the header belongs to the init segment
        if (init) init.to = o + hlen;
        else init = { from: o, to: o + hlen, fresh: false };
        o += hlen;
        continue;
      }
      const end = sz.size < 0 ? data.size : o + hlen + sz.size; // unknown size: runs to the end of this append
      if (end > data.size) break;

      if (id.id === ID.CLUSTER) {
        flush();
        const head = new Uint8Array(await data.slice(o + hlen, o + hlen + 24).arrayBuffer());
        const first = ebmlId(head, 0);
        const fs = first && ebmlSize(head, first.len);
        const fits = fs && fs.size >= 0 && fs.size <= 8 && first.len + fs.len + fs.size <= head.length;
        const timecode = first?.id === ID.TIMECODE && fits ? ebmlUint(head, first.len + fs.len, fs.size) : 0;
        pieces.push({ type: 'frag', blob: data.slice(o, end), timecode });
        state.seenCluster = true;
        o = end;
        continue;
      }
      // EBML header, SeekHead, Info, Tracks … belong to the init segment until the first cluster; Cues/Tags after it are not needed
      if (init) init.to = end;
      else if (id.id === ID.EBML) init = { from: o, to: end, fresh: true };
      else if (!state.seenCluster) init = { from: o, to: end, fresh: false };
      o = end;
    }
    flush();
    return { pieces, rest: o < data.size ? data.slice(o) : null };
  }

  // -------------------------------------------------------------------------
  // Recorder: one per SourceBuffer
  // -------------------------------------------------------------------------

  const containerOfMime = (mime) => {
    const m = String(mime).split(';')[0].trim().toLowerCase();
    if (/^(video|audio)\/mp4$/.test(m)) return 'mp4';
    if (/^(video|audio)\/webm$/.test(m)) return 'webm';
    return m ? 'other' : null;
  };

  async function sniffContainer(blob) {
    const b = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
    if (b.length >= 4 && u32(b, 0) === ID.EBML) return 'webm';
    if (b.length >= 4 && u32(b, 0) === ID.CLUSTER) return 'webm';
    if (b.length >= 8 && ['ftyp', 'styp', 'moof', 'moov', 'sidx'].includes(type4(b, 4))) return 'mp4';
    return null;
  }

  class Recorder {
    constructor(mime = '') {
      this.mime = String(mime);
      this.container = containerOfMime(mime);
      this.variants = new Map(); // `${init hash}|${timestampOffset}` -> {init, info, offset, frags: Map(ticks -> frag)}
      this.pending = null; // bytes of an unfinished box from the previous append
      this.state = { seenCluster: false };
      this.curInit = null; // {blob, bytes, info, hash}
      this.lastWasInit = false;
      this.appended = 0; // bytes handed to appendBuffer
      this.skipped = 0; // fragments that could not be placed (no init yet, unreadable)
    }

    /** SourceBuffer.abort(): the parser starts a new segment. */
    abort() {
      this.pending = null;
    }

    /** SourceBuffer.changeType(): other codecs from here on, so an init segment must follow. */
    changeType(mime) {
      this.mime = String(mime);
      this.container = containerOfMime(mime);
      this.pending = null;
      this.curInit = null;
      this.lastWasInit = false;
    }

    /** Call in append order (await each call before the next). */
    async append(blob, offset = 0) {
      this.appended += blob.size;
      if (this.container === 'other') return; // MPEG audio, TS …: not something we can write back
      const data = this.pending ? new Blob([this.pending, blob]) : blob;
      this.pending = null;
      if (!this.container) this.container = await sniffContainer(data);
      if (!this.container) {
        this.skipped++;
        return;
      }
      const scan = this.container === 'webm' ? await scanWebm(data, this.state) : await scanMp4(data);
      this.pending = scan.rest;
      for (const piece of scan.pieces) await this.#accept(piece, offset);
    }

    async #accept(piece, offset) {
      if (piece.type === 'init') {
        let bytes = new Uint8Array(await piece.blob.arrayBuffer());
        let blob = piece.blob;
        if (!piece.fresh && this.lastWasInit && this.curInit) {
          // the second half of an init segment that was appended in two pieces (ftyp | moov)
          blob = new Blob([this.curInit.blob, piece.blob]);
          const joined = new Uint8Array(this.curInit.bytes.length + bytes.length);
          joined.set(this.curInit.bytes);
          joined.set(bytes, this.curInit.bytes.length);
          bytes = joined;
        }
        const info = this.container === 'webm' ? parseWebmInit(bytes) : parseMp4Init(bytes);
        this.curInit = { blob, bytes, info, hash: fnv(bytes) };
        this.lastWasInit = true;
        return;
      }

      const init = this.curInit;
      if (!init?.info) {
        this.skipped++; // media before any init segment (recording started late)
        return;
      }
      this.lastWasInit = false;
      const key = `${init.hash}|${offset}`;
      let v = this.variants.get(key);
      if (!v) this.variants.set(key, (v = { init: init.blob, info: init.info, offset, frags: new Map(), last: null, stats: null }));

      let ticks;
      let time;
      let duration = 0;
      if (this.container === 'webm') {
        ticks = piece.timecode;
        time = (ticks * init.info.timecodeScale) / 1e9;
      } else {
        const t = fragmentTiming(piece.moof, init.info);
        if (!t) {
          this.skipped++;
          return;
        }
        ({ ticks, time, duration } = t);
        if (ticks == null || time == null) {
          // no tfdt: the fragment continues where the previous one ended
          time = v.last ? v.last.time + v.last.duration : 0;
          ticks = `n${v.frags.size}`;
        }
      }
      const frag = { blob: piece.blob, size: piece.blob.size, time, duration, ticks };
      const old = v.frags.get(ticks);
      if (!old || frag.size > old.size) v.frags.set(ticks, frag); // a re-appended segment replaces the earlier copy
      v.last = frag;
      v.stats = null;
    }

    /** Fragments of one variant in playback order, with durations filled in where the container doesn't say. */
    #ordered(v) {
      const list = [...v.frags.values()].sort((a, b) => a.time - b.time);
      const steps = list.slice(1).map((f, i) => f.time - list[i].time).filter((d) => d > 0).sort((a, b) => a - b);
      const typical = steps.length ? steps[steps.length >> 1] : 0;
      list.forEach((f, i) => {
        if (f.duration) return;
        f.duration = i + 1 < list.length ? Math.min(list[i + 1].time - f.time, typical * 3 || Infinity) : typical;
      });
      return list;
    }

    #stats(v) {
      if (v.stats) return v.stats;
      const list = this.#ordered(v);
      let seconds = 0;
      let bytes = 0;
      let gaps = 0;
      let gapSeconds = 0;
      list.forEach((f, i) => {
        seconds += f.duration;
        bytes += f.size;
        const next = list[i + 1];
        const hole = next ? next.time - (f.time + f.duration) : 0;
        if (hole > Math.max(0.3, f.duration * 0.5)) {
          gaps++;
          gapSeconds += hole;
        }
      });
      return (v.stats = { list, seconds, bytes, gaps, gapSeconds });
    }

    /** The variant (quality / timeline) with the most recorded playing time, or null. */
    dominant() {
      let best = null;
      for (const v of this.variants.values()) {
        if (!v.frags.size) continue;
        const stats = this.#stats(v);
        if (!best || stats.seconds > best.stats.seconds || (stats.seconds === best.stats.seconds && stats.bytes > best.stats.bytes)) best = { v, stats };
      }
      return best;
    }

    summary() {
      const best = this.dominant();
      const info = best?.v.info;
      const kinds = info ? [...new Set(info.tracks.map((t) => t.kind))] : [];
      const mimeKind = /^audio/i.test(this.mime) ? 'audio' : /^video/i.test(this.mime) ? 'video' : 'unknown';
      const video = info?.tracks.find((t) => t.kind === 'video');
      const other = [...this.variants.values()].filter((v) => v !== best?.v && v.frags.size);
      return {
        container: this.container || 'unknown',
        mime: this.mime,
        kind: kinds.length > 1 ? 'muxed' : kinds[0] || mimeKind,
        codec: info ? info.tracks.map((t) => t.codec).filter(Boolean).join('+') : '',
        width: video?.width || 0,
        height: video?.height || 0,
        seconds: best?.stats.seconds || 0,
        bytes: best?.stats.bytes || 0,
        segments: best?.stats.list.length || 0,
        gaps: best?.stats.gaps || 0,
        gapSeconds: best?.stats.gapSeconds || 0,
        variants: other.length + (best ? 1 : 0),
        otherSeconds: other.reduce((s, v) => s + this.#stats(v).seconds, 0),
        encrypted: [...this.variants.values()].some((v) => v.info.encrypted) || (!!this.curInit?.info && this.curInit.info.encrypted),
        supported: this.container !== 'other',
        appended: this.appended,
        skipped: this.skipped,
      };
    }
  }

  // -------------------------------------------------------------------------
  // Writing the result
  // -------------------------------------------------------------------------

  const fmt = (s) => {
    s = Math.round(s);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };

  /**
   * @param {Recorder[]} recorders every SourceBuffer of one MediaSource
   * @returns {Promise<{files: {blob: Blob, ext: string, label: string}[], notes: string[]}>}
   * @throws {CaptureError} code 'empty' | 'drm'
   */
  async function assemble(recorders) {
    const live = recorders
      .map((r) => ({ r, s: r.summary(), d: r.dominant() }))
      .filter((x) => x.d && x.s.supported);
    if (!live.length) {
      const unsupported = recorders.find((r) => !r.summary().supported);
      throw new CaptureError('empty', unsupported
        ? `This player uses ${unsupported.mime.split(';')[0]}, which can't be saved (only MP4 and WebM).`
        : 'Nothing has been recorded from this player yet – let it play for a moment, then try again.');
    }
    if (live.some((x) => x.s.encrypted)) throw new CaptureError('drm', "This player's media is DRM-protected (encrypted), so it can't be saved.");

    const notes = [];
    const files = [];
    const longest = (list) => list.reduce((a, b) => (!a || b.s.seconds > a.s.seconds ? b : a), null);
    const track = (x) => new Blob([x.d.v.init, ...x.d.stats.list.map((f) => f.blob)], { type: x.s.container === 'webm' ? 'video/webm' : 'video/mp4' });

    for (const container of ['mp4', 'webm']) {
      const mine = live.filter((x) => x.s.container === container && x.s.kind !== 'text');
      if (!mine.length) continue;
      const muxed = longest(mine.filter((x) => x.s.kind === 'muxed'));
      const video = longest(mine.filter((x) => x.s.kind === 'video'));
      const audio = longest(mine.filter((x) => x.s.kind === 'audio'));
      const chosen = muxed ? [muxed] : [video, audio].filter(Boolean);
      if (mine.length > chosen.length) notes.push(`${mine.length - chosen.length} further ${container.toUpperCase()} track(s) were left out (only the longest video and audio are saved).`);

      if (chosen.length === 2 && container === 'mp4') {
        try {
          files.push({ blob: await globalThis.StreamSaverFmp4.mergeFmp4(track(video), track(audio)), ext: 'mp4', label: '' });
        } catch (e) {
          notes.push(`Video and audio couldn't be joined (${e.message}) – saved as two files.`);
          files.push({ blob: track(video), ext: 'mp4', label: 'video' }, { blob: track(audio), ext: 'm4a', label: 'audio' });
        }
      } else if (chosen.length === 2) {
        notes.push('WebM video and audio are saved as two files; join them without re-encoding with: ffmpeg -i video.webm -i audio.webm -c copy out.webm');
        files.push({ blob: track(video), ext: 'webm', label: 'video' }, { blob: track(audio), ext: 'webm', label: 'audio' });
      } else {
        const only = chosen[0];
        files.push({ blob: track(only), ext: container === 'webm' ? 'webm' : only.s.kind === 'audio' ? 'm4a' : 'mp4', label: '' });
      }
      for (const x of chosen) {
        const what = chosen.length > 1 ? `${x.s.kind}: ` : '';
        if (x.s.otherSeconds > 0.5) notes.push(`${what}the quality or timeline changed ${x.s.variants - 1} time(s) – the longest consistent part (${fmt(x.s.seconds)} of ${fmt(x.s.seconds + x.s.otherSeconds)}) is saved.`);
        if (x.s.gaps) notes.push(`${what}${x.s.gaps} gap(s) of about ${fmt(x.s.gapSeconds)} in total – those parts were never loaded by the player.`);
      }
    }
    if (!files.length) throw new CaptureError('empty', 'Nothing that can be saved has been recorded yet.');
    return { files, notes };
  }

  return { Recorder, assemble, CaptureError, parseMp4Init, parseWebmInit, fragmentTiming, scanMp4, scanWebm };
})();
