// DASH through the real popup: card states, every addressing style, quality choice, merged output, hygiene.
const fs = require('fs');
const { join } = require('path');
const { launch, sleep, checker, waitIdle, clearJobs, sh, md5, FIX, DL, SHOTS } = require('./harness.cjs');
const { check, fail, finish } = checker();
const SRC = join(FIX, 'protected', 'src.mp4');

(async () => {
  const { ctx, sw, extId, close } = await launch();
  const page = await ctx.newPage(); await page.goto('http://localhost:8099/index.html'); await sleep(3500);
  const tabId = await sw.evaluate(async () => (await chrome.tabs.query({ url: 'http://localhost:8099/*' }))[0].id);
  const popup = await ctx.newPage(); popup.on('pageerror', e => { console.log('POPUP ERROR', e.message); fail(); }); popup.on('dialog', d => { console.log('DIALOG', d.message()); d.dismiss(); });
  await popup.goto(`chrome-extension://${extId}/popup.html?tabId=${tabId}`); await sleep(2500);
  const card = (frag) => popup.locator('.card', { has: popup.locator(`.title[title*="${frag}"]`) });
  const info = (frag) => card(frag).evaluate(e => ({ notes: [...e.querySelectorAll('.note')].map(n => n.textContent).join(' | '), selects: [...e.querySelectorAll('select')].map(s => [...s.options].map(o => o.textContent)), buttons: [...e.querySelectorAll('button')].map(b => b.textContent) }));

  // --- cards
  const multi = await info('dash_multi/manifest.mpd'), drm = await info('dash_drm.mpd'), tl = await info('dash_tl/manifest.mpd');
  check('DASH multi-quality card: video picker with 2 options (best first), no audio picker', multi.selects.length === 1 && multi.selects[0].length === 2 && /^360p/.test(multi.selects[0][0]) && /^180p/.test(multi.selects[0][1]), JSON.stringify(multi.selects));
  check('single-quality DASH card: no pickers, Download offered', tl.selects.length === 0 && tl.buttons.includes('Download'));
  check('DASH DRM card: flagged (Widevine), no Download', /DRM-protected \(Widevine\)/.test(drm.notes) && !drm.buttons.includes('Download'), drm.notes);

  // --- download each addressing style; one merged file each
  for (const dir of ['dash_tl', 'dash_num', 'dash_list', 'dash_single']) {
    await card(`protected/${dir}/manifest.mpd`).locator('button.btn:not(.secondary)').click();
    const jobs = await waitIdle(sw); const j = jobs[0];
    const f = j.files[0];
    const path = f && await sw.evaluate(async (id) => (await chrome.downloads.search({ id }))[0]?.filename, f.downloadId);
    let ok = false, detail = `status=${j.status} ${j.error || ''}`;
    if (j.status === 'done' && path) {
      const copy = `${DL}/${dir}.mp4`; fs.copyFileSync(path, copy);
      const streams = JSON.parse(sh('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'json', copy])).streams.map(s => s.codec_type).sort().join('+');
      const err = sh('ffmpeg', ['-v', 'error', '-i', copy, '-f', 'null', '-']);
      const same = md5(copy, '0:v:0') === md5(SRC, '0:v:0');
      ok = j.files.length === 1 && streams === 'audio+video' && err === '' && same && f.name === 'Test video page 360p.mp4';
      detail = `${j.files.length} file "${f.name}" ${streams} decode-errors=${err || 'none'} video==source:${same}`;
    }
    check(`${dir}: one merged MP4 (video+audio), lossless`, ok, detail);
    await sw.evaluate(() => chrome.storage.session.get(null).then(a => chrome.storage.session.remove(Object.keys(a).filter(k => k.startsWith('job:')))));
  }

  // --- pick the lower video quality
  await card('protected/dash_multi/manifest.mpd').locator('select').selectOption({ index: 1 });
  await card('protected/dash_multi/manifest.mpd').locator('button.btn:not(.secondary)').click();
  const jobs = await waitIdle(sw); const j = jobs[0]; const f = j.files[0];
  const path = f && await sw.evaluate(async (id) => (await chrome.downloads.search({ id }))[0]?.filename, f.downloadId);
  if (path) fs.copyFileSync(path, `${DL}/dash_multi_180.mp4`);
  const dim = path ? JSON.parse(sh('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=width,height', '-of', 'json', `${DL}/dash_multi_180.mp4`])).streams[0] : {};
  check('dash_multi: chosen 180p is what gets saved', j.status === 'done' && f.name === 'Test video page 180p.mp4' && dim.width === 320 && dim.height === 180, `${f?.name} ${dim.width}x${dim.height}`);

  // --- HLS with separate audio is now merged too
  await sw.evaluate(() => chrome.storage.session.get(null).then(a => chrome.storage.session.remove(Object.keys(a).filter(k => k.startsWith('job:')))));
  await card('protected/fmp4/master.m3u8').locator('button.btn:not(.secondary)').click();
  const hj = (await waitIdle(sw))[0];
  const hp = hj.files[0] && await sw.evaluate(async (id) => (await chrome.downloads.search({ id }))[0]?.filename, hj.files[0].downloadId);
  if (hp) fs.copyFileSync(hp, `${DL}/hls_fmp4_merged.mp4`);
  const hs = hp ? JSON.parse(sh('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'json', `${DL}/hls_fmp4_merged.mp4`])).streams.map(s => s.codec_type).sort().join('+') : '';
  check('HLS fMP4 + separate audio → now ONE merged file', hj.status === 'done' && hj.files.length === 1 && hs === 'audio+video' && md5(`${DL}/hls_fmp4_merged.mp4`, '0:v:0') === md5(SRC, '0:v:0'), `${hj.files.length} file, ${hs}`);

  // --- hygiene
  await sleep(1200);
  const rules = await sw.evaluate(() => chrome.declarativeNetRequest.getSessionRules());
  const off = await sw.evaluate(() => chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] }));
  check('rules removed and offscreen closed afterwards', rules.length === 0 && off.length === 0, `rules=${rules.length} offscreen=${off.length}`);
  const log = await (await fetch('http://localhost:8099/__log')).json();
  const denied = log.filter(e => e.status === 403 && e.path.includes('dash'));
  check('no hotlink-protection refusals on any DASH request', denied.length === 0, JSON.stringify(denied.slice(0, 2)));

  await popup.screenshot({ path: join(SHOTS, 'dash.png') });
  await close();
  finish('DASH browser');
})().catch(e => { console.error('ERROR', e); process.exit(1); });
