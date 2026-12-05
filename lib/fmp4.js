// Merge one fragmented-MP4 video file and one fragmented-MP4 audio file (what DASH and
// many HLS streams deliver) into a single MP4 with both tracks. No re-encoding.
//
// Works on Blobs: only the small init segments and `moof` boxes are read into memory;
// the (large) `mdat` payloads are referenced with Blob.slice(). Throws on anything it
// doesn't understand, so callers can fall back to saving the two files separately.
//
// Written as a plain script that publishes `globalThis.StreamSaverFmp4` (no import/export), so the very
// same file runs as an ES-module dependency (offscreen document, tests: `import './lib/fmp4.js'`) and as a
// content script (capture-relay.js), without bundling or exposing extension files to web pages.

globalThis.StreamSaverFmp4 = (() => {
  const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
  const w32 = (b, o, v) => {
    b[o] = v >>> 24;
    b[o + 1] = (v >>> 16) & 255;
    b[o + 2] = (v >>> 8) & 255;
    b[o + 3] = v & 255;
  };
  const type4 = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

  function concat(chunks) {
    const out = new Uint8Array(chunks.reduce((s, c) => s + c.length, 0));
    let o = 0;
    for (const c of chunks) {
      out.set(c, o);
      o += c.length;
    }
    return out;
  }

  function makeBox(type, ...chunks) {
    const body = concat(chunks);
    const out = new Uint8Array(8 + body.length);
    w32(out, 0, out.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(body, 8);
    return out;
  }

  /** Iterate the boxes in b[start, end). */
  function* boxes(b, start = 0, end = b.length) {
    let o = start;
    while (o + 8 <= end) {
      let size = u32(b, o);
      let hdr = 8;
      if (size === 1) {
        size = u32(b, o + 8) * 2 ** 32 + u32(b, o + 12);
        hdr = 16;
      } else if (size === 0) {
        size = end - o;
      }
      if (size < hdr || o + size > end) throw new Error('Corrupt MP4 box');
      yield { type: type4(b, o + 4), start: o, size, payload: o + hdr, end: o + size };
      o += size;
    }
  }
  const kidsOf = (b, box) => [...boxes(b, box.payload, box.end)];

  // ---------------------------------------------------------------------------
  // Init segment (ftyp + moov)
  // ---------------------------------------------------------------------------

  function parseInit(bytes) {
    const top = [...boxes(bytes)];
    const ftyp = top.find((x) => x.type === 'ftyp');
    const moov = top.find((x) => x.type === 'moov');
    if (!moov) throw new Error('No moov box in the init segment');
    const mk = kidsOf(bytes, moov);
    const mvhd = mk.find((x) => x.type === 'mvhd');
    const mvex = mk.find((x) => x.type === 'mvex');
    const traks = mk.filter((x) => x.type === 'trak');
    if (!mvhd || !mvex || traks.length !== 1) throw new Error('Not a single-track fragmented MP4');

    const trak = traks[0];
    const tk = kidsOf(bytes, trak);
    const tkhd = tk.find((x) => x.type === 'tkhd');
    const mdhd = kidsOf(bytes, tk.find((x) => x.type === 'mdia')).find((x) => x.type === 'mdhd');
    if (!tkhd || !mdhd) throw new Error('Incomplete track header');

    const idOff = tkhd.payload + (bytes[tkhd.payload] === 1 ? 20 : 12);
    const trackId = u32(bytes, idOff);
    const timescale = u32(bytes, mdhd.payload + (bytes[mdhd.payload] === 1 ? 20 : 12));
    const trex = kidsOf(bytes, mvex).find((x) => x.type === 'trex' && u32(bytes, x.payload + 4) === trackId);
    if (!trex || !timescale) throw new Error('Incomplete track defaults');
    return { bytes, ftyp, mvhd, trak, trex, trackId, timescale, idOff };
  }

  function mergeInit(v, a) {
    const audioId = a.trackId !== v.trackId ? a.trackId : v.trackId + 1;
    const copy = (info, box) => info.bytes.slice(box.start, box.end);

    const atrak = copy(a, a.trak);
    w32(atrak, a.idOff - a.trak.start, audioId);
    const atrex = copy(a, a.trex);
    w32(atrex, a.trex.payload - a.trex.start + 4, audioId);

    const mvhd = copy(v, v.mvhd);
    const p = v.mvhd.payload - v.mvhd.start;
    w32(mvhd, p + (mvhd[p] === 1 ? 108 : 96), Math.max(v.trackId, audioId) + 1); // next_track_ID

    const moov = makeBox('moov', mvhd, copy(v, v.trak), atrak, makeBox('mvex', copy(v, v.trex), atrex));
    const ftyp = v.ftyp
      ? copy(v, v.ftyp)
      : makeBox('ftyp', new TextEncoder().encode('isom'), new Uint8Array(4), new TextEncoder().encode('isomiso6mp41'));
    return { head: concat([ftyp, moov]), audioId };
  }

  // ---------------------------------------------------------------------------
  // Fragments (moof + mdat), read straight from the Blob
  // ---------------------------------------------------------------------------

  async function readHeader(blob, o) {
    const b = new Uint8Array(await blob.slice(o, o + 16).arrayBuffer());
    if (b.length < 8) return null;
    let size = u32(b, 0);
    let hdr = 8;
    if (size === 1) {
      size = u32(b, 8) * 2 ** 32 + u32(b, 12);
      hdr = 16;
    } else if (size === 0) {
      size = blob.size - o;
    }
    if (size < hdr || o + size > blob.size) throw new Error('Corrupt or truncated MP4');
    return { type: type4(b, 4), size };
  }

  function parseMoof(moof, init) {
    const [top] = [...boxes(moof)];
    const kids = kidsOf(moof, top);
    const mfhd = kids.find((x) => x.type === 'mfhd');
    const trafs = kids.filter((x) => x.type === 'traf');
    if (!mfhd || trafs.length !== 1) throw new Error('Fragment does not hold exactly one track');
    const tk = kidsOf(moof, trafs[0]);
    const tfhd = tk.find((x) => x.type === 'tfhd');
    const tfdt = tk.find((x) => x.type === 'tfdt');
    if (!tfhd || !tfdt) throw new Error('Fragment without tfhd/tfdt');
    if ((u32(moof, tfhd.payload) & 1) !== 0) throw new Error('Fragment uses absolute data offsets');
    const t =
      moof[tfdt.payload] === 1
        ? u32(moof, tfdt.payload + 4) * 2 ** 32 + u32(moof, tfdt.payload + 8)
        : u32(moof, tfdt.payload + 4);
    return { time: t / init.timescale, seqOff: mfhd.payload + 4, idOff: tfhd.payload + 4 };
  }

  async function readTrack(blob) {
    const initChunks = [];
    let init = null;
    const frags = [];
    for (let o = 0; o < blob.size; ) {
      const h = await readHeader(blob, o);
      if (!h) break;
      const end = o + h.size;
      if ((h.type === 'ftyp' || h.type === 'moov') && !init) {
        initChunks.push(new Uint8Array(await blob.slice(o, end).arrayBuffer()));
      } else if (h.type === 'moof') {
        init ??= parseInit(concat(initChunks));
        const moof = new Uint8Array(await blob.slice(o, end).arrayBuffer());
        const next = await readHeader(blob, end);
        if (!next || next.type !== 'mdat') throw new Error('mdat does not follow moof');
        frags.push({ ...parseMoof(moof, init), moof, mdat: blob.slice(end, end + next.size) });
        o = end + next.size;
        continue;
      }
      o = end; // styp, sidx, emsg, prft, free, repeated init… are not needed
    }
    if (!init || !frags.length) throw new Error('No media fragments found');
    return { init, frags };
  }

  /**
   * @param {Blob} videoBlob fragmented MP4 with one video track
   * @param {Blob} audioBlob fragmented MP4 with one audio track
   * @returns {Promise<Blob>} fragmented MP4 with both tracks, fragments interleaved by time
   */
  async function mergeFmp4(videoBlob, audioBlob) {
    const [V, A] = await Promise.all([readTrack(videoBlob), readTrack(audioBlob)]);
    const { head, audioId } = mergeInit(V.init, A.init);
    for (const f of A.frags) w32(f.moof, f.idOff, audioId);

    const ordered = [];
    for (let i = 0, j = 0; i < V.frags.length || j < A.frags.length; ) {
      if (j >= A.frags.length || (i < V.frags.length && V.frags[i].time <= A.frags[j].time)) ordered.push(V.frags[i++]);
      else ordered.push(A.frags[j++]);
    }

    const parts = [head];
    let sequence = 1;
    for (const f of ordered) {
      w32(f.moof, f.seqOff, sequence++); // sequence numbers must be unique and increasing
      parts.push(f.moof, f.mdat);
    }
    return new Blob(parts, { type: 'video/mp4' });
  }

  return { mergeFmp4 };
})();
