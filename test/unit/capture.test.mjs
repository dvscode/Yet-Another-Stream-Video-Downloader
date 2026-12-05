// MediaSource capture: the Recorder and assemble() from lib/capture.js, fed the way real players feed a
// SourceBuffer (in order, shuffled, repeated, split mid-box, quality changes, late start, encrypted, WebM),
// and the written files checked with ffmpeg.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import '../../lib/fmp4.js';
import '../../lib/capture.js';
const { Recorder, assemble, CaptureError, parseMp4Init, parseWebmInit } = globalThis.StreamSaverCapture;

const ROOT = path.join(import.meta.dirname, '..', 'fixtures', 'media', 'protected');
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-capture-unit-'));
process.on('exit', () => fs.rmSync(OUT, { recursive: true, force: true }));
const sh = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const md5 = (file, map) => sh('ffmpeg', ['-v', 'error', '-i', file, '-map', map, '-f', 'md5', '-']);

const read = (dir, name) => fs.readFileSync(path.join(ROOT, dir, name));
const blob = (...parts) => new Blob(parts);
const init = (dir, n) => read(dir, `init-stream${n}.m4s`);
const chunk = (dir, n, i) => read(dir, `chunk-stream${n}-${String(i).padStart(5, '0')}.m4s`);
const bytesOf = async (b) => Buffer.from(await b.arrayBuffer());
async function save(name, b) {
  const file = path.join(OUT, name);
  fs.writeFileSync(file, await bytesOf(b));
  return file;
}
const probe = (file) => JSON.parse(sh('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height', '-of', 'json', file]));
const kinds = (file) => probe(file).streams.map((s) => s.codec_type).sort().join('+');

/** Feeds appends one after another, like a SourceBuffer does. */
async function feed(rec, ...appends) {
  for (const a of appends) await rec.append(a instanceof Blob ? a : blob(a));
  return rec;
}
const mp4 = () => new Recorder('video/mp4; codecs="avc1.64001e"');
const aac = () => new Recorder('audio/mp4; codecs="mp4a.40.2"');

const srcVideo = md5(path.join(ROOT, 'src.mp4'), '0:v:0');
// reference for the audio: the stream's own file, exactly as it is on the wire
const audioAlone = await save('audio-alone.mp4', blob(init('dash_tl', 1), ...[1, 2, 3, 4, 5, 6].map((i) => chunk('dash_tl', 1, i))));
const refAudio = md5(audioAlone, '0:a:0');

// ---------- 1. everything in order, one append per segment
const inOrder = async () => ({
  v: await feed(mp4(), init('dash_tl', 0), ...[1, 2, 3, 4, 5].map((i) => chunk('dash_tl', 0, i))),
  a: await feed(aac(), init('dash_tl', 1), ...[1, 2, 3, 4, 5, 6].map((i) => chunk('dash_tl', 1, i))),
});
let { v, a } = await inOrder();
let s = v.summary();
assert.equal(s.kind, 'video'); assert.equal(s.container, 'mp4'); assert.equal(s.segments, 5); assert.equal(s.width, 640); assert.equal(s.height, 360); assert.equal(s.codec, 'avc1');
assert.ok(Math.abs(s.seconds - 10) < 0.2, `video seconds ${s.seconds}`);
assert.equal(a.summary().kind, 'audio'); assert.equal(a.summary().segments, 6);
assert.equal(s.gaps, 0); assert.equal(s.variants, 1); assert.equal(s.encrypted, false);
let out = await assemble([v, a]);
assert.equal(out.files.length, 1); assert.equal(out.files[0].ext, 'mp4'); assert.deepEqual(out.notes, []);
const cleanBytes = await bytesOf(out.files[0].blob);
let file = await save('clean.mp4', out.files[0].blob);
assert.equal(kinds(file), 'audio+video'); assert.equal(sh('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-']), '');
assert.equal(md5(file, '0:v:0'), srcVideo, 'video differs from the source'); assert.equal(md5(file, '0:a:0'), refAudio, 'audio differs from the stream');
console.log('in order            → one MP4, audio+video, lossless, decodes clean');

// ---------- 2. the same media, fed the way impatient players do
// shuffled, repeated, init in front of every segment, one fragment cut in three at arbitrary bytes, aborts in between
{
  const c4 = chunk('dash_tl', 0, 4);
  const cuts = [Math.floor(c4.length * 0.003), Math.floor(c4.length * 0.4)]; // inside the moof, then inside the mdat
  v = mp4();
  await feed(v, init('dash_tl', 0), chunk('dash_tl', 0, 3), chunk('dash_tl', 0, 1));
  v.abort();
  await feed(v, blob(init('dash_tl', 0), chunk('dash_tl', 0, 2)), chunk('dash_tl', 0, 2)); // repeated, with its init again
  await feed(v, chunk('dash_tl', 0, 5), c4.subarray(0, cuts[0]), c4.subarray(cuts[0], cuts[1]), c4.subarray(cuts[1]), chunk('dash_tl', 0, 5));
  a = aac();
  await feed(a, blob(init('dash_tl', 1), chunk('dash_tl', 1, 6), chunk('dash_tl', 1, 1)), chunk('dash_tl', 1, 3), chunk('dash_tl', 1, 2));
  await feed(a, blob(chunk('dash_tl', 1, 5), chunk('dash_tl', 1, 4)), chunk('dash_tl', 1, 4));
  s = v.summary();
  assert.equal(s.segments, 5, `segments after repeats: ${s.segments}`); assert.equal(s.variants, 1); assert.equal(s.gaps, 0); assert.equal(a.summary().segments, 6);
  out = await assemble([a, v]); // the order of the buffers does not matter either
  assert.equal(out.files.length, 1);
  assert.ok(cleanBytes.equals(await bytesOf(out.files[0].blob)), 'a shuffled, repeated, split feed must give exactly the same file as the clean one');
}
console.log('shuffled/repeated/split → byte-identical to the clean recording');

// ---------- 3. only what was played / buffered
{
  const pv = await feed(mp4(), init('dash_tl', 0), chunk('dash_tl', 0, 1), chunk('dash_tl', 0, 2));
  const pa = await feed(aac(), init('dash_tl', 1), chunk('dash_tl', 1, 1), chunk('dash_tl', 1, 2));
  out = await assemble([pv, pa]);
  file = await save('partial.mp4', out.files[0].blob);
  const d = +probe(file).format.duration;
  assert.ok(d > 3.5 && d < 4.5, `partial duration ${d}`); assert.equal(kinds(file), 'audio+video');
  assert.equal(sh('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-']), '');
  console.log(`partial             → ${d.toFixed(1)} s of 10`);
}

// ---------- 4. a hole (the player jumped ahead)
{
  const gv = await feed(mp4(), init('dash_tl', 0), chunk('dash_tl', 0, 1), chunk('dash_tl', 0, 2), chunk('dash_tl', 0, 5));
  s = gv.summary();
  assert.equal(s.gaps, 1); assert.ok(Math.abs(s.gapSeconds - 4) < 0.3, `gap ${s.gapSeconds}`);
  out = await assemble([gv]);
  assert.equal(out.files.length, 1); assert.match(out.notes.join('|'), /1 gap/);
  assert.equal(sh('ffmpeg', ['-v', 'error', '-i', await save('gap.mp4', out.files[0].blob), '-f', 'null', '-']), '');
}
console.log('gap                 → reported, file still decodes');

// ---------- 5. quality change: the longest consistent run is saved, the rest is reported
{
  const sv = mp4();
  await feed(sv, init('dash_multi', 0), chunk('dash_multi', 0, 1), chunk('dash_multi', 0, 2), chunk('dash_multi', 0, 3)); // 640x360: 6 s
  await feed(sv, init('dash_multi', 1), chunk('dash_multi', 1, 4), chunk('dash_multi', 1, 5)); // 320x180: 4 s
  await feed(sv, init('dash_multi', 0)); // back again, nothing appended yet
  s = sv.summary();
  assert.equal(s.variants, 2); assert.equal(s.width, 640); assert.equal(s.height, 360); assert.ok(s.otherSeconds > 3.5 && s.otherSeconds < 4.5);
  out = await assemble([sv]);
  assert.match(out.notes.join('|'), /changed 1 time/);
  file = await save('switch.mp4', out.files[0].blob);
  const st = probe(file).streams[0];
  assert.equal(st.width, 640); assert.equal(st.height, 360);
  assert.equal(sh('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-']), '');
}
console.log('quality change      → longest run saved (640x360), switch reported');

// ---------- 6. recording started late: media before the first init is skipped, not mistaken for data
{
  const lv = mp4();
  await feed(lv, chunk('dash_tl', 0, 1), init('dash_tl', 0), chunk('dash_tl', 0, 2), chunk('dash_tl', 0, 3));
  assert.equal(lv.summary().segments, 2); assert.equal(lv.summary().skipped, 1);
  const nothing = await feed(mp4(), chunk('dash_tl', 0, 1));
  await assert.rejects(assemble([nothing]), (e) => e instanceof CaptureError && e.code === 'empty');
}
console.log('late start          → orphan segment skipped, empty recording refused');

// ---------- 7. init segment appended in two pieces (ftyp | moov), and a muxed SourceBuffer (audio+video in one)
{
  const i0 = init('dash_tl', 0);
  const split = [...i0].findIndex((_, k) => k >= 4 && String.fromCharCode(i0[k], i0[k + 1], i0[k + 2], i0[k + 3]) === 'moov') - 4;
  const hv = await feed(mp4(), i0.subarray(0, split), i0.subarray(split), chunk('dash_tl', 0, 1));
  assert.equal(hv.summary().segments, 1); assert.equal(hv.summary().width, 640);

  // a muxed fMP4 (what an HLS player's transmuxer feeds one SourceBuffer): take the merged file apart again, in odd pieces
  const merged = cleanBytes;
  const mux = new Recorder('video/mp4; codecs="avc1.64001e,mp4a.40.2"');
  for (let o = 0; o < merged.length; o += 100_003) await mux.append(blob(merged.subarray(o, o + 100_003)));
  s = mux.summary();
  assert.equal(s.kind, 'muxed'); assert.ok(s.segments >= 10, `muxed fragments ${s.segments}`);
  out = await assemble([mux]);
  assert.equal(out.files.length, 1);
  file = await save('muxed.mp4', out.files[0].blob);
  assert.equal(kinds(file), 'audio+video'); assert.equal(md5(file, '0:v:0'), srcVideo);
}
console.log('split init / muxed  → ok');

// ---------- 8. encrypted media is recognised and refused
{
  const enc = Buffer.from(init('dash_tl', 0));
  const at = enc.indexOf('avc1'); assert.ok(at > 0);
  enc.write('encv', at); // what an encrypted track's sample entry is called
  assert.equal(parseMp4Init(enc).encrypted, true); assert.equal(parseMp4Init(init('dash_tl', 0)).encrypted, false);
  const ev = await feed(mp4(), enc, chunk('dash_tl', 0, 1));
  assert.equal(ev.summary().encrypted, true);
  await assert.rejects(assemble([ev, await feed(aac(), init('dash_tl', 1), chunk('dash_tl', 1, 1))]), (e) => e instanceof CaptureError && e.code === 'drm');
}
console.log('encrypted           → flagged, assemble() refuses');

// ---------- 9. formats we cannot write back
{
  const mp3 = await feed(new Recorder('audio/mpeg'), new Uint8Array(4096));
  assert.equal(mp3.summary().supported, false);
  await assert.rejects(assemble([mp3]), /audio\/mpeg/);
  const junk = await feed(new Recorder('video/mp4'), new Uint8Array(4096).fill(7));
  assert.equal(junk.summary().seconds, 0);
}

// ---------- 10. WebM, built by hand: header, clusters (shuffled, repeated, cut), encryption flag
{
  const vint = (n) => { const out = [0x08 | 0, 0, 0, 0, 0, 0, 0, 0]; out[0] = 0x01; for (let i = 7; i >= 1; i--) { out[i] = n & 255; n = Math.floor(n / 256); } return out; };
  const el = (id, payload) => Uint8Array.from([...id, ...vint(payload.length), ...payload]);
  const uint = (n, len = 4) => Array.from({ length: len }, (_, i) => Math.floor(n / 256 ** (len - 1 - i)) & 255);
  const ebmlHeader = el([0x1a, 0x45, 0xdf, 0xa3], el([0x42, 0x82], [...'webm'].map((c) => c.charCodeAt(0))));
  const trackEntry = (num, type, extra = []) => el([0xae], [...el([0xd7], [num]), ...el([0x83], [type]), ...el([0x86], [...(type === 1 ? 'V_VP9' : 'A_OPUS')].map((c) => c.charCodeAt(0))), ...extra]);
  const video = el([0xe0], [...el([0xb0], uint(640, 2)), ...el([0xba], uint(360, 2))]);
  const segmentHead = (tracks) => Uint8Array.from([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, // Segment, unknown size
    ...el([0x15, 0x49, 0xa9, 0x66], el([0x2a, 0xd7, 0xb1], uint(1_000_000))), ...el([0x16, 0x54, 0xae, 0x6b], tracks)]);
  const cluster = (ms, fill) => el([0x1f, 0x43, 0xb6, 0x75], [...el([0xe7], uint(ms)), ...el([0xa3], [0x81, 0, 0, 0x80, ...new Array(fill).fill(fill)])]);
  const header = Uint8Array.from([...ebmlHeader, ...segmentHead([...trackEntry(1, 1, video)])]);
  assert.equal(parseWebmInit(header).tracks[0].width, 640); assert.equal(parseWebmInit(header).tracks[0].kind, 'video'); assert.equal(parseWebmInit(header).encrypted, false);
  const clusters = [0, 2000, 4000, 6000].map((ms, i) => cluster(ms, 20 + i));

  const wv = new Recorder('video/webm; codecs="vp9"');
  await wv.append(blob(header, clusters[2]));
  await wv.append(blob(clusters[0], clusters[1]));
  await wv.append(blob(clusters[1])); // again
  const last = clusters[3];
  await wv.append(blob(last.subarray(0, 9))); await wv.append(blob(last.subarray(9))); // a cluster cut in two
  s = wv.summary();
  assert.equal(s.container, 'webm'); assert.equal(s.kind, 'video'); assert.equal(s.segments, 4); assert.equal(s.width, 640); assert.equal(s.gaps, 0);
  assert.ok(Math.abs(s.seconds - 8) < 0.01, `webm seconds ${s.seconds}`);
  out = await assemble([wv]);
  assert.equal(out.files.length, 1); assert.equal(out.files[0].ext, 'webm');
  const expect = Buffer.from([...header, ...clusters[0], ...clusters[1], ...clusters[2], ...clusters[3]]);
  assert.ok(expect.equals(await bytesOf(out.files[0].blob)), 'webm: header + clusters in time order, once each');

  // video + audio WebM stay two files
  const wa = new Recorder('audio/webm; codecs="opus"');
  await wa.append(blob(Uint8Array.from([...ebmlHeader, ...segmentHead(trackEntry(1, 2))]), clusters[0], clusters[1]));
  out = await assemble([wv, wa]);
  assert.deepEqual(out.files.map((f) => f.label).sort(), ['audio', 'video']); assert.match(out.notes.join('|'), /two files/);

  // ContentEncryption inside ContentEncodings
  const crypt = el([0x6d, 0x80], el([0x62, 0x40], el([0x50, 0x35], [0x47, 0xe1, 0x81, 0x05])));
  const hEnc = Uint8Array.from([...ebmlHeader, ...segmentHead(trackEntry(1, 1, [...video, ...crypt]))]);
  assert.equal(parseWebmInit(hEnc).encrypted, true);
  const we = await feed(new Recorder('video/webm'), hEnc, clusters[0]);
  await assert.rejects(assemble([we]), (e) => e.code === 'drm');
}
console.log('webm                → ordered, de-duplicated, split clusters, two files, encryption refused');

// ---------- 11. a real WebM, when the fixture generator made one (needs libvpx)
const webmDir = path.join(ROOT, 'mse_webm');
if (fs.existsSync(path.join(webmDir, 'video.webm'))) {
  const whole = fs.readFileSync(path.join(webmDir, 'video.webm'));
  const rv = new Recorder('video/webm; codecs="vp9"');
  for (let o = 0; o < whole.length; o += 70_001) await rv.append(blob(whole.subarray(o, o + 70_001)));
  assert.ok(rv.summary().segments >= 1, 'real webm: clusters found');
  out = await assemble([rv]);
  file = await save('real.webm', out.files[0].blob);
  assert.equal(sh('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-']), '');
  console.log(`real webm           → ${rv.summary().segments} clusters, decodes clean`);
} else {
  console.log('real webm           → skipped (no fixture: ffmpeg without libvpx)');
}

console.log('\nall capture unit tests passed');
