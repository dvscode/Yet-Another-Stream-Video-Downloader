// DASH: XML + MPD parsing (every addressing style), segment lists, and merging fMP4 video+audio, checked against ffmpeg.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseXml, decodeEntities } from '../../lib/xml.js';
import { parseMpd, buildTrack, summarize, expandTemplate, parseDuration } from '../../lib/dash.js';
import '../../lib/fmp4.js';
const { mergeFmp4 } = globalThis.StreamSaverFmp4;

import os from 'node:os';
const ROOT = path.join(import.meta.dirname, '..', 'fixtures', 'media', 'protected');
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-dash-unit-'));
process.on('exit', () => fs.rmSync(OUT, { recursive: true, force: true }));
const sh = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const md5 = (file, map) => sh('ffmpeg', ['-v', 'error', '-i', file, '-map', map, '-f', 'md5', '-']);

// ---------- xml / helpers
let x = parseXml('<?xml version="1.0"?><!-- c --><a:Root xmlns:a="u" k="v&amp;w" q=\'s\'><B>x &amp; y</B><C><![CDATA[<raw>]]></C><D/><E z="1">t</E></a:Root>');
assert.equal(x.name, 'Root'); assert.equal(x.attrs.k, 'v&w'); assert.equal(x.attrs.q, 's');
assert.equal(x.children[0].text, 'x & y'); assert.equal(x.children[1].text, '<raw>'); assert.equal(x.children.length, 4); assert.equal(x.children[3].attrs.z, '1');
assert.equal(decodeEntities('&#65;&#x42;&lt;'), 'AB<');
assert.equal(parseDuration('PT1H2M3.5S'), 3723.5); assert.equal(parseDuration('PT10.0S'), 10); assert.equal(parseDuration('P1DT1H'), 90000); assert.equal(parseDuration('nope'), null);
assert.equal(expandTemplate('c-$RepresentationID$-$Number%05d$-$Time$-$$.m4s', { RepresentationID: 'v1', Number: 7, Time: 90 }), 'c-v1-00007-90-$.m4s');
assert.equal(expandTemplate('$Unknown$', {}), '$Unknown$');

// ---------- each fixture: parse, build segment lists, check every URL exists on disk
const BASE = 'http://h/protected/';
const local = (url) => path.join(ROOT, url.slice(BASE.length));
// what the downloader does for one part: whole file, or just its byte range
const fetchPart = (url, range) => { const buf = fs.readFileSync(local(url)); return range ? buf.subarray(range.off, range.off + range.len) : buf; };
const fixtures = ['dash_tl', 'dash_num', 'dash_list', 'dash_single', 'dash_multi'];
const info = {};
for (const dir of fixtures) {
  const mpd = fs.readFileSync(`${ROOT}/${dir}/manifest.mpd`, 'utf8');
  const model = parseMpd(mpd, `${BASE}${dir}/manifest.mpd`);
  info[dir] = model;
  const tracks = [...model.video.slice(0, 1), ...model.audio.slice(0, 1)].map((rep) => ({ rep, ...buildTrack(rep) }));
  for (const t of tracks) for (const s of t.segments) {
    assert.ok(fs.existsSync(local(s.url)), `${dir}: missing ${s.url}`);
    if (s.map) assert.ok(fs.existsSync(local(s.map.url)), `${dir}: missing init ${s.map.url}`);
  }
  console.log(`${dir.padEnd(12)} video=${model.video.map(v => v.label).join(' | ')}  audio=${model.audio.map(a => a.label).join(' | ')}  segs(v/a)=${tracks.map(t => t.segments.length).join('/')}  dur=${model.duration}  live=${model.live} drm=${model.drm}`);
}
assert.equal(info.dash_tl.video.length, 1); assert.equal(info.dash_tl.audio.length, 1);
assert.equal(buildTrack(info.dash_tl.video[0]).segments.length, 5); assert.equal(buildTrack(info.dash_tl.audio[0]).segments.length, 6);
assert.equal(buildTrack(info.dash_num.video[0]).segments.length, 5);
assert.equal(buildTrack(info.dash_list.video[0]).segments.length, 5);
{ const t = buildTrack(info.dash_single.video[0]); assert.equal(t.segments.length, 5);
  assert.ok(t.segments.every(s => s.range && s.url.endsWith('manifest-stream0.mp4')) && t.segments[0].map.range.off === 0); }
assert.equal(info.dash_multi.video.length, 2); assert.deepEqual(info.dash_multi.video.map(v => v.height), [360, 180]);
assert.deepEqual(Object.keys(summarize(info.dash_tl)).sort(), ['audio', 'drm', 'duration', 'live', 'periodCount', 'status', 'type', 'video']);
JSON.stringify(summarize(info.dash_multi)); // must be serialisable

// ---------- synthetic manifests: DRM, multi-period, live, BaseURL chain, inheritance, byte ranges
const mk = (body, attrs = 'type="static" mediaPresentationDuration="PT20S"') => `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" ${attrs}>${body}</MPD>`;
let m = parseMpd(mk(`<Period><AdaptationSet contentType="video"><ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc"/><ContentProtection schemeIdUri="urn:uuid:EDEF8BA9-79D6-4ACE-A3C8-27DCD51D21ED"/><Representation id="v" bandwidth="1" codecs="avc1"><BaseURL>v.mp4</BaseURL></Representation></AdaptationSet></Period>`), 'http://h/a/m.mpd');
assert.equal(m.drm, 'Widevine');
m = parseMpd(mk(`<Period><AdaptationSet contentType="video"><ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011"/><Representation id="v"/></AdaptationSet></Period>`), 'http://h/m.mpd');
assert.equal(m.drm, 'Common Encryption');
m = parseMpd(mk(`<Period id="ad" duration="PT5S"><AdaptationSet contentType="video"><Representation id="ad" bandwidth="1"><BaseURL>ad.mp4</BaseURL></Representation></AdaptationSet></Period><Period id="main" duration="PT15S"><AdaptationSet contentType="video"><Representation id="main" bandwidth="1"><BaseURL>main.mp4</BaseURL></Representation></AdaptationSet></Period>`), 'http://h/m.mpd');
assert.equal(m.periodCount, 2); assert.equal(m.video[0].id, 'main'); assert.equal(buildTrack(m.video[0]).segments[0].url, 'http://h/main.mp4');
assert.throws(() => buildTrack(parseMpd(mk(`<Period><AdaptationSet contentType="video"><Representation id="v"><SegmentTemplate media="s$Number$.m4s" duration="2" timescale="1"/></Representation></AdaptationSet></Period>`, 'type="dynamic"'), 'http://h/m.mpd').video[0]), /Live DASH/);
// BaseURL chain MPD > Period > AS > Rep, template inherited from AdaptationSet, attributes merged, startNumber, endNumber
m = parseMpd(mk(`<BaseURL>https://cdn.x/root/</BaseURL><Period><BaseURL>p/</BaseURL><AdaptationSet mimeType="video/mp4" codecs="avc1.64" width="1280" height="720"><BaseURL>as/</BaseURL><SegmentTemplate timescale="1000" duration="4000" startNumber="10" media="$RepresentationID$/s-$Number$.m4s" initialization="$RepresentationID$/init.mp4"/><Representation id="hd" bandwidth="3000000"><BaseURL>r/</BaseURL></Representation></AdaptationSet></Period>`, 'type="static" mediaPresentationDuration="PT10S"'), 'http://ignored/m.mpd');
let t = buildTrack(m.video[0]);
assert.equal(m.video[0].height, 720); assert.equal(m.video[0].label, '720p · H.264 · 3.0 Mbps');
assert.equal(t.segments.length, 3);   // ceil(10s / 4s)
assert.equal(t.segments[0].url, 'https://cdn.x/root/p/as/r/hd/s-10.m4s'); assert.equal(t.segments[2].url, 'https://cdn.x/root/p/as/r/hd/s-12.m4s');
assert.equal(t.segments[0].map.url, 'https://cdn.x/root/p/as/r/hd/init.mp4');
// timeline with r=-1 (repeat to end of period) and $Time$
m = parseMpd(mk(`<Period><AdaptationSet contentType="audio" lang="en"><Representation id="a" bandwidth="64000" codecs="mp4a.40.2"><SegmentTemplate timescale="100" media="a-$Time$.m4s" initialization="i.mp4"><SegmentTimeline><S t="0" d="400" r="-1"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period>`, 'type="static" mediaPresentationDuration="PT20S"'), 'http://h/m.mpd');
t = buildTrack(m.audio[0]); assert.equal(t.segments.length, 5); assert.equal(t.segments[4].url, 'http://h/a-1600.m4s'); assert.equal(m.audio[0].label, 'en · AAC · 64 kbps');
// SegmentList with byte ranges, webm container
m = parseMpd(mk(`<Period><AdaptationSet><Representation id="w" mimeType="video/webm" bandwidth="1"><BaseURL>f.webm</BaseURL><SegmentList><Initialization range="0-99"/><SegmentURL mediaRange="100-199"/><SegmentURL mediaRange="200-299"/></SegmentList></Representation></AdaptationSet></Period>`), 'http://h/m.mpd');
t = buildTrack(m.video[0]); assert.equal(t.container, 'webm'); assert.deepEqual(t.segments[1].range, { off: 200, len: 100 }); assert.deepEqual(t.segments[0].map.range, { off: 0, len: 100 }); assert.equal(t.segments[0].url, 'http://h/f.webm');
// subtitles/thumbnails are not offered
m = parseMpd(mk(`<Period><AdaptationSet mimeType="text/vtt"><Representation id="s"/></AdaptationSet><AdaptationSet contentType="image"><Representation id="i"/></AdaptationSet></Period>`), 'http://h/m.mpd');
assert.equal(m.video.length + m.audio.length, 0);
assert.throws(() => parseMpd('<html></html>', 'http://h/'), /Not a DASH/);
console.log('manifest parsing: ok\n');

// ---------- merge each fixture's video+audio into one MP4 and verify against the source
const src = `${ROOT}/src.mp4`;
const srcVideo = md5(src, '0:v:0');
for (const dir of ['dash_tl', 'dash_num', 'dash_list', 'dash_single']) {
  const model = info[dir];
  const blobs = [];
  for (const rep of [model.video[0], model.audio[0]]) {
    const { segments } = buildTrack(rep);
    const parts = []; let lastMap = null;
    for (const s of segments) {
      if (s.map && s.map.url !== lastMap) { parts.push(fetchPart(s.map.url, s.map.range)); lastMap = s.map.url; }
      parts.push(fetchPart(s.url, s.range));
    }
    blobs.push(new Blob(parts));
  }
  const merged = await mergeFmp4(blobs[0], blobs[1]);
  const file = `${OUT}/${dir}.mp4`;
  fs.writeFileSync(file, Buffer.from(await merged.arrayBuffer()));
  const probe = JSON.parse(sh('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=index,codec_type,codec_name', '-of', 'json', file]));
  const streams = probe.streams.map(s => s.codec_type + ':' + s.codec_name).sort().join(' ');
  const decodeErr = sh('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-']);
  // reference: the audio track on its own, exactly as the downloader assembles it (init + segments)
  const aloneFile = `${OUT}/${dir}-audio-alone.mp4`; fs.writeFileSync(aloneFile, Buffer.from(await blobs[1].arrayBuffer()));
  const refAudio = md5(aloneFile, '0:a:0');
  const vOk = md5(file, '0:v:0') === srcVideo, aOk = md5(file, '0:a:0') === refAudio;
  console.log(`${dir.padEnd(12)} merged → ${streams} | ${(+probe.format.duration).toFixed(2)}s | decode errors: ${decodeErr || 'none'} | video == source: ${vOk} | audio == standalone audio track: ${aOk}`);
  assert.equal(streams, 'audio:aac video:h264'); assert.equal(decodeErr, ''); assert.ok(vOk, 'video differs'); assert.ok(aOk, 'audio differs');
}
// merging garbage must throw (so the caller can fall back to two files)
await assert.rejects(mergeFmp4(new Blob([new Uint8Array(100)]), new Blob([new Uint8Array(100)])));
await assert.rejects(mergeFmp4(blobsOf('dash_tl'), new Blob([fs.readFileSync(src)])));   // audio side is a classic (non-fragmented) MP4
function blobsOf(dir) { const { segments } = buildTrack(info[dir].video[0]); return new Blob([fs.readFileSync(local(segments[0].map.url)), ...segments.map(s => fs.readFileSync(local(s.url)))]); }
console.log('\nall DASH unit tests passed');
