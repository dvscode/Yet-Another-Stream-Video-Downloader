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
<video id="v3" src="/soft/clip.mp4" muted controls preload="auto" width="160"></video>
<video id="v4" src="/flaky/clip.mp4" muted controls preload="auto" width="160"></video>
<video id="v5" src="/expired/clip.mp4" muted controls preload="auto" width="160"></video>
<script>
  // Players fetch playlists themselves; no-cors = opaque response but the request still goes out.
  for (const p of ['ts/index.m3u8', 'enc/index.m3u8', 'fmp4/master.m3u8', 'multi.m3u8', 'q360/index.m3u8', 'drm.m3u8', 'live.m3u8', 'manifest.mpd', 'slow/index.m3u8', 'broken.m3u8', 'dash_tl/manifest.mpd', 'dash_num/manifest.mpd', 'dash_list/manifest.mpd', 'dash_single/manifest.mpd', 'dash_multi/manifest.mpd', 'dash_drm.mpd', 'hls_html/index.m3u8'])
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
  // ---- servers that answer with a web page instead of refusing (test/e2e/not-video.test.cjs)
  const PAGE_HTML = '<!doctype html><title>Please open the video page</title><h1>This is a web page, not a video</h1>';
  const sendPage = (type = 'text/html') => { res.writeHead(200, { 'content-type': type }); res.end(PAGE_HTML); done(200); };
  if (url.pathname === '/soft/clip.mp4') {          // no Referer → 200 web page; with the page's Referer → the video
    if (!(req.headers.referer || '').startsWith(`http://localhost:${PORT}/`)) return sendPage();
    return serve(req, res, '/protected/src.mp4', entry, done);
  }
  if (url.pathname === '/flaky/clip.mp4') {         // only Range requests (media elements, probes) get the video; a plain GET gets a page
    if (!req.headers.range) return sendPage();
    return serve(req, res, '/protected/src.mp4', entry, done);
  }
  if (url.pathname === '/expired/clip.mp4') { res.writeHead(302, { location: '/expired.html' }); res.end(); return done(302); }
  if (url.pathname === '/expired.html') return sendPage();
  if (url.pathname.startsWith('/protected/hls_html/') && url.pathname.endsWith('.ts')) return sendPage('application/octet-stream'); // segments that are really pages
  if (url.pathname === '/blob-only.html') {         // a MediaSource-style player with nothing to fetch
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>Player page</title><video id="v" muted controls width="320"></video><script>document.getElementById("v").src = URL.createObjectURL(new Blob([new Uint8Array(2048)], { type: "video/mp4" }))</script>');
    return done(200);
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
