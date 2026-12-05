// "Is this really media?": web pages and error text are recognised, real media (and playlists) are not flagged.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isNotMediaMime, notMediaKind, notMediaMessage } from '../../lib/sniff.js';

const bytes = (s) => new TextEncoder().encode(s);
const FIX = path.join(import.meta.dirname, '..', 'fixtures', 'media', 'protected');
const head = (file) => new Uint8Array(fs.readFileSync(path.join(FIX, file)).subarray(0, 512));

// web pages
assert.equal(notMediaKind(bytes('<!DOCTYPE html><html><head><title>x</title>')), 'page');
assert.equal(notMediaKind(bytes('<html lang="en">')), 'page');
assert.equal(notMediaKind(bytes('﻿ \n\t<!doctype HTML>')), 'page');                       // BOM + whitespace + case
assert.equal(notMediaKind(new Uint8Array([0xef, 0xbb, 0xbf, ...bytes('<html>')])), 'page');   // UTF-8 BOM as raw bytes
assert.equal(notMediaKind(bytes('<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml">')), 'page');
assert.equal(notMediaKind(bytes('<script>location.href="/login"</script>')), 'page');
assert.equal(notMediaKind(new Uint8Array([1, 2, 3, 4]), 'text/html; charset=utf-8'), 'page');   // the content type alone is enough
assert.equal(notMediaKind(bytes('whatever'), 'application/xhtml+xml'), 'page');

// JSON / text errors
assert.equal(notMediaKind(bytes('{"error":"expired"}')), 'text');
assert.equal(notMediaKind(bytes('  [{"quality":"720"}]')), 'text');
assert.equal(notMediaKind(new Uint8Array([1, 2, 3]), 'application/json'), 'text');

// real media is left alone, whatever the (often wrong) content type says
for (const [file, ct] of [['src.mp4', 'video/mp4'], ['src.mp4', 'application/octet-stream'], ['ts/seg000.ts', 'video/mp2t'], ['ts/seg000.ts', 'text/plain'],
  ['fmp4/s_0_000.m4s', 'video/iso.segment'], ['fmp4/s_audio_000.m4s', ''], ['fmp4/init_0.mp4', 'video/mp4'], ['dash_tl/init-stream0.m4s', 'video/mp4']]) {
  assert.equal(notMediaKind(head(file), ct), null, `${file} (${ct}) must not be flagged`);
}
assert.equal(notMediaKind(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42]), 'video/webm'), null);   // WebM
assert.equal(notMediaKind(bytes('ID3\x04\x00'), 'audio/mpeg'), null);
assert.equal(notMediaKind(bytes('OggS\x00'), ''), null);
assert.equal(notMediaKind(bytes('#EXTM3U\n#EXT-X-VERSION:3'), 'application/vnd.apple.mpegurl'), null);   // a playlist is not a "page"
assert.equal(notMediaKind(new Uint8Array(0)), null);
assert.equal(notMediaKind(new Uint8Array(0), 'video/mp4'), null);

// what chrome.downloads reports as `mime`
for (const m of ['text/html', 'text/html; charset=UTF-8', 'application/xhtml+xml', 'application/json']) assert.ok(isNotMediaMime(m), m);
for (const m of ['video/mp4', 'video/webm', 'application/octet-stream', 'text/plain', 'audio/mpeg', '', undefined]) assert.ok(!isNotMediaMime(m), String(m));

// messages are specific and actionable
assert.match(notMediaMessage('page'), /web page instead of a video/);
assert.match(notMediaMessage('page', { redirectedTo: 'example.com' }), /redirected to example\.com/);
assert.match(notMediaMessage('text', { status: 200 }), /text \(HTTP 200\)/);
console.log('sniff tests passed');
