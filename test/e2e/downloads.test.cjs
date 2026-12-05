// The basic promise, through the real popup: every kind of source on the page downloads, byte- or
// frame-identical to what was served. The server's /protected/* answers 403 without the page's
// Referer and sends no CORS headers, so a pass also proves both are handled.
const fs = require('fs');
const path = require('path');
const { launch, openPage, openPopup, sleep, checker, waitIdle, clearJobs, keep, sh, md5, decodeErrors, streamKinds, FIX, PORT, SHOTS } = require('./harness.cjs');
const { check, fail, finish } = checker();
const SRC = path.join(FIX, 'protected', 'src.mp4');
const log = () => fetch(`http://localhost:${PORT}/__log`).then((r) => r.json());

(async () => {
  const { ctx, sw, extId, close } = await launch();
  const { page, tabId } = await openPage(ctx, sw, `http://localhost:${PORT}/index.html`, 0);
  await page.evaluate(() => document.getElementById('v1').play().catch(() => {}));
  await sleep(3000);
  const popup = await openPopup(ctx, extId, tabId, { onError: fail });
  await sleep(2000);
  const card = (frag) => popup.locator('.card', { has: popup.locator(`.title[title*="${frag}"]`) });
  const download = async (frag) => {
    await clearJobs(sw);
    await card(frag).locator('button.btn:not(.secondary)').click();
    return (await waitIdle(sw))[0];
  };

  // what the popup lists
  const cards = await popup.locator('.card').evaluateAll((els) => els.map((e) => ({ badge: e.querySelector('.badge').textContent, url: e.querySelector('.title').title })));
  const has = (badge, frag) => cards.some((c) => c.badge === badge && c.url.includes(frag));
  check('lists the direct file, HLS (plain/AES/fMP4/master) and DASH, plus the blob player',
    has('FILE', 'protected/src.mp4') && has('HLS', 'ts/index.m3u8') && has('HLS', 'enc/index.m3u8') && has('HLS', 'fmp4/master.m3u8') &&
    has('HLS', 'multi.m3u8') && has('DASH', 'dash_tl/manifest.mpd') && cards.some((c) => c.badge === 'BLOB'), cards.map((c) => c.badge).join(' '));

  const srcVideo = md5(SRC, '0:v:0');

  // direct file: byte-identical
  let j = await download(`127.0.0.1:${PORT}/protected/src.mp4`);
  let file = j.files[0] && (await keep(sw, j.files[0], 'direct.mp4'));
  check('direct file (Referer-protected) → byte-identical to the source', j.status === 'done' && !!file && fs.readFileSync(file).equals(fs.readFileSync(SRC)), `status=${j.status} ${j.error || ''}`);

  // TS HLS and AES-128 HLS → mp4; compared with what ffmpeg itself makes of the same playlist
  for (const [label, frag, dir] of [['plain TS HLS', 'protected/ts/index.m3u8', 'ts'], ['AES-128 HLS', 'protected/enc/index.m3u8', 'enc']]) {
    j = await download(frag);
    file = j.files[0] && (await keep(sw, j.files[0], `${dir}.mp4`));
    let ok = false, detail = `status=${j.status} ${j.error || ''}`;
    if (j.status === 'done' && file) {
      const ref = path.join(path.dirname(file), `${dir}-ffmpeg-ref.mp4`);
      sh('ffmpeg', ['-v', 'error', '-y', '-allowed_extensions', 'ALL', '-i', path.join(FIX, 'protected', dir, 'index.m3u8'), '-c', 'copy', ref]);
      const [v, a, kinds, err] = [md5(file, '0:v:0') === srcVideo, md5(file, '0:a:0') === md5(ref, '0:a:0'), streamKinds(file), decodeErrors(file)];
      ok = j.files.length === 1 && v && a && kinds === 'audio+video' && err === '';
      detail = `${j.files.length} file, ${kinds}, video==source:${v} audio==ffmpeg:${a} decode-errors=${err || 'none'}`;
    }
    check(`${label} → one .mp4, video identical to the source, audio identical to ffmpeg's`, ok, detail);
  }

  // fMP4 HLS whose audio is a separate rendition → merged into ONE file
  j = await download('protected/fmp4/master.m3u8');
  file = j.files[0] && (await keep(sw, j.files[0], 'fmp4.mp4'));
  check('fMP4 HLS with separate audio → ONE merged .mp4 (video identical, decodes clean)',
    j.status === 'done' && j.files.length === 1 && !!file && streamKinds(file) === 'audio+video' && md5(file, '0:v:0') === srcVideo && decodeErrors(file) === '',
    `status=${j.status} files=${j.files.length}`);

  // master with two qualities: picks the best by default
  j = await download('protected/multi.m3u8');
  file = j.files[0] && (await keep(sw, j.files[0], 'multi.mp4'));
  check('two-quality master → downloads the best (360p) by default', j.status === 'done' && !!file && /360p/.test(j.files[0].name) && decodeErrors(file) === '', j.files[0]?.name);

  // The only request that may be refused is chrome.downloads' first try at the direct file (the browser's download
  // manager cannot add a Referer); the extension then fetches it itself – which is why the download above succeeded.
  const refused = (await log()).filter((e) => e.status === 403 && e.referer == null);
  check('no HLS/DASH request was refused for a missing Referer; the direct file needed exactly one fallback',
    refused.every((e) => e.path === '/protected/src.mp4') && refused.length <= 1, JSON.stringify(refused.map((e) => e.path)));

  await popup.screenshot({ path: path.join(SHOTS, 'downloads.png') });
  await close();
  finish('downloads');
})().catch((e) => { console.error('ERROR', e); process.exit(1); });
