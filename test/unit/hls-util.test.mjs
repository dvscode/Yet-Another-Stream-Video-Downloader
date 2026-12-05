// HLS playlist parsing and the shared helpers (classification, naming, visibility). Uses the generated fixtures (make fixtures).
import assert from 'node:assert/strict';
import { parsePlaylist, ivFor, parseAttrs, pickBestVariant } from '../../lib/hls.js';
import { classifyUrl, sanitizeFilename, directFileName, visibleItems, ytdlpCommand } from '../../lib/util.js';
import fs from 'node:fs';
import path from 'node:path';
const M = path.join(import.meta.dirname, '..', 'fixtures', 'media', 'protected') + '/';

// attribute parsing, incl. quoted commas
assert.deepEqual(parseAttrs('BANDWIDTH=1,CODECS="avc1.4d, mp4a",NAME="x"'), { BANDWIDTH: '1', CODECS: 'avc1.4d, mp4a', NAME: 'x' });

// master with demuxed audio
let m = parsePlaylist(fs.readFileSync(M + 'fmp4/master.m3u8', 'utf8'), 'http://h/p/fmp4/master.m3u8');
assert.equal(m.type, 'master'); assert.equal(m.variants.length, 1);
assert.equal(m.variants[0].url, 'http://h/p/fmp4/s_0.m3u8');
assert.equal(m.variants[0].audio.url, 'http://h/p/fmp4/s_audio.m3u8');
assert.equal(m.variants[0].label, '360p · H.264 · 0.8 Mbps');

// sorted best-first
m = parsePlaylist(fs.readFileSync(M + 'multi.m3u8', 'utf8'), 'http://h/p/multi.m3u8');
assert.deepEqual(m.variants.map(v => v.height), [360, 180]); assert.equal(pickBestVariant(m.variants).height, 360);

// fMP4 media playlist: map + endlist
let p = parsePlaylist(fs.readFileSync(M + 'fmp4/s_0.m3u8', 'utf8'), 'http://h/p/fmp4/s_0.m3u8');
assert.equal(p.type, 'media'); assert.equal(p.segments.length, 5); assert.equal(p.endList, true); assert.equal(p.live, false);
assert.equal(p.segments[0].map.url, 'http://h/p/fmp4/init_0.mp4');
assert.ok(Math.abs(p.duration - 10) < 0.5);

// AES-128
p = parsePlaylist(fs.readFileSync(M + 'enc/index.m3u8', 'utf8'), 'http://h/p/enc/index.m3u8');
assert.equal(p.encrypted, true); assert.equal(p.drm, null); assert.equal(p.segments[0].key.uri, 'http://h/p/enc/enc.key');

// DRM → flagged, not "encrypted"
p = parsePlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x",KEYFORMAT="com.apple.streamingkeydelivery"\n#EXTINF:4,\na.ts\n', 'http://h/x.m3u8');
assert.match(p.drm, /SAMPLE-AES/); assert.equal(p.encrypted, false);
p = parsePlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k",KEYFORMAT="urn:uuid:edef8ba9"\n#EXTINF:4,\na.ts\n', 'http://h/x.m3u8');
assert.match(p.drm, /AES-128/);

// live + byteranges (implicit offset continues previous range of same resource)
p = parsePlaylist('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:7\n#EXTINF:4,\n#EXT-X-BYTERANGE:100@0\nf.ts\n#EXTINF:4,\n#EXT-X-BYTERANGE:50\nf.ts\n', 'http://h/x.m3u8');
assert.equal(p.live, true); assert.deepEqual(p.segments[1].range, { off: 100, len: 50 }); assert.equal(p.segments[1].seq, 8);

// IVs
assert.deepEqual([...ivFor({ iv: '0x000102030405060708090a0b0c0d0e0f' }, 5)], [...Array(16).keys()]);
assert.deepEqual([...ivFor({ iv: null }, 258)].slice(12), [0, 0, 1, 2]);
assert.deepEqual([...ivFor({ iv: '0x1' }, 0)].slice(14), [0, 1]);

// not a playlist
assert.throws(() => parsePlaylist('<html>', 'http://h/'), /Not an HLS/);

// classification
const c = classifyUrl;
assert.equal(c('https://a/x.mp4'), 'file'); assert.equal(c('https://a/x.MP4?token=1', 'video/mp4'), 'file');
assert.equal(c('https://a/play', 'video/webm'), 'file'); assert.equal(c('https://a/x.mp4', 'text/html'), null);
assert.equal(c('https://a/x.m3u8'), 'hls'); assert.equal(c('https://a/x', 'application/x-mpegURL'), 'hls');
assert.equal(c('https://a/x.mpd'), 'dash'); assert.equal(c('https://a/seg1.ts', 'video/mp2t'), null);
assert.equal(c('https://a/seg1.m4s', 'video/mp4'), null); assert.equal(c('https://a/x.jpg', 'image/jpeg'), null);
assert.equal(c('blob:https://a/uuid'), null); assert.equal(c('data:video/mp4;base64,AA'), null);

// names
assert.equal(sanitizeFilename('a/b:c*d?.mp4 '), 'a b c d .mp4'.replace(' .mp4', ' .mp4'));
assert.equal(sanitizeFilename('///'), 'video'); assert.equal(sanitizeFilename('x'.repeat(300)).length, 120);
assert.equal(directFileName({ url: 'https://a/b/My%20Clip.mp4' }, 'T'), 'My Clip.mp4');
assert.equal(directFileName({ url: 'https://a/videoplayback?x=1', contentType: 'video/webm' }, 'Page: Title'), 'Page Title.webm');

// small direct files hidden, DOM-sourced ones kept, variants of probed masters hidden
const items = [
  { id: 1, kind: 'file', url: 'a', size: 1000, sources: ['network'], detectedAt: 1 },
  { id: 2, kind: 'file', url: 'b', size: 1000, sources: ['network', 'dom'], detectedAt: 2 },
  { id: 3, kind: 'hls', url: 'm', probe: { type: 'master', variants: [{ url: 'v1', audio: { url: 'a1' } }] }, detectedAt: 3 },
  { id: 4, kind: 'hls', url: 'v1', detectedAt: 4 }, { id: 5, kind: 'hls', url: 'a1', detectedAt: 5 },
  { id: 6, kind: 'blob', url: 'blob:x', detectedAt: 0 },
];
assert.deepEqual(visibleItems(items, { minSizeKB: 50 }).map(i => i.id), [2, 3, 6]);
// a "file" the server answers with a web page is hidden once probed
assert.deepEqual(visibleItems([{ id: 7, kind: 'file', url: 'p', sources: ['dom'], probe: { status: 'ok', notMedia: 'page' }, detectedAt: 1 },
  { id: 8, kind: 'file', url: 'q', sources: ['dom'], probe: { status: 'ok', notMedia: null }, detectedAt: 2 }], { minSizeKB: 0 }).map(i => i.id), [8]);
// a MediaSource player that is being recorded is shown as the recording only; other blob players stay
assert.deepEqual(visibleItems([{ id: 9, kind: 'blob', url: 'blob:player', detectedAt: 1 }, { id: 10, kind: 'blob', url: 'blob:other', detectedAt: 2 },
  { id: 11, kind: 'capture', url: 'blob:player', capture: { seconds: 3 }, detectedAt: 3 }, { id: 12, kind: 'hls', url: 'h', detectedAt: 4 }], { minSizeKB: 0 }).map(i => i.id), [12, 11, 10]);
assert.equal(ytdlpCommand({ url: "https://a/it's.m3u8", referer: 'https://p/' }), `yt-dlp --referer 'https://p/' 'https://a/it'\\''s.m3u8'`);
console.log('unit tests passed');
