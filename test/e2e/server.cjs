// Test server (node test/e2e/server.cjs, also used by `make serve` and `make dev`). /protected/* demands Referer: http://localhost:PORT/... (like a hotlink-protected CDN);
// no CORS headers anywhere, so anything that works from the extension also proves CORS bypass.
const http = require('http'), fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..', 'fixtures', 'media');
const PORT = 8099;
const TYPES = { '.m3u8': 'application/vnd.apple.mpegurl', '.ts': 'video/mp2t', '.m4s': 'video/mp4', '.mp4': 'video/mp4', '.key': 'application/octet-stream', '.html': 'text/html', '.mpd': 'application/dash+xml' };
const log = [];

const PAGE = `<!doctype html><title>Test video page</title>
<h1>Test page</h1>
<video id="v1" src="http://127.0.0.1:${PORT}/protected/src.mp4" muted controls preload="auto" width="320"></video>
<video id="v2" muted controls width="320"></video>
<script>
  // Players fetch playlists themselves; no-cors = opaque response but the request still goes out.
  for (const p of ['ts/index.m3u8', 'enc/index.m3u8', 'fmp4/master.m3u8', 'multi.m3u8', 'q360/index.m3u8', 'drm.m3u8', 'live.m3u8', 'manifest.mpd', 'slow/index.m3u8', 'broken.m3u8', 'dash_tl/manifest.mpd', 'dash_num/manifest.mpd', 'dash_list/manifest.mpd', 'dash_single/manifest.mpd', 'dash_multi/manifest.mpd', 'dash_drm.mpd'])
    fetch('http://127.0.0.1:${PORT}/protected/' + p, { mode: 'no-cors' });
  // MediaSource/blob style player
  fetch('/protected/src.mp4').then(r => r.blob()).then(b => { document.getElementById('v2').src = URL.createObjectURL(b); });
</script>`;

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const entry = { path: url.pathname, range: req.headers.range || null, referer: req.headers.referer || null, origin: req.headers.origin || null };
  const done = (status) => { entry.status = status; log.push(entry); };

  if (url.pathname === '/ext.html') {   // page that "plays" an external stream: URL comes from the hash
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>Real HLS sample</title><h1>Real HLS sample</h1><script>fetch(decodeURIComponent(location.hash.slice(1)), { mode: "no-cors" })</script>'); return;
  }
  if (url.pathname === '/__log') { res.end(JSON.stringify(log)); return; }
  if (url.pathname === '/__reset') { log.length = 0; res.end('ok'); return; }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE); done(200); return;
  }
  if (url.pathname.startsWith('/protected/') && !(req.headers.referer || '').startsWith(`http://localhost:${PORT}/`)) {
    res.writeHead(403); res.end('hotlink protection'); done(403); return;
  }
  let rel = path.normalize(url.pathname);
  if (rel.startsWith('/protected/slow/') && rel.endsWith('.ts')) {            // deliberately slow segments
    rel = rel.replace('/slow/', '/ts/');
    return setTimeout(() => serve(req, res, rel, entry, done), 2500);
  }
  return serve(req, res, rel, entry, done);
}).listen(PORT, () => console.log('test server on', PORT));

function serve(req, res, rel, entry, done) {
  const file = path.join(ROOT, rel);
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); done(404); return; }
  const size = fs.statSync(file).size;
  const headers = { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'accept-ranges': 'bytes' };
  const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  if (m) {
    const start = +m[1], end = m[2] ? Math.min(+m[2], size - 1) : size - 1;
    res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1 });
    fs.createReadStream(file, { start, end }).pipe(res); done(206);
  } else {
    res.writeHead(200, { ...headers, 'content-length': size });
    fs.createReadStream(file).pipe(res); done(200);
  }
}
