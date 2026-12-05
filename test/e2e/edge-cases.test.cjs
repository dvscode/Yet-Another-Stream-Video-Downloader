// Card states, raw .ts output, live playlists, concurrent jobs, cancel, cleanup and navigation reset.
const path = require('path');
const { launch, sleep, checker, jobsOf, waitIdle, probe, decodeErrors, SHOTS } = require('./harness.cjs');
const { check, fail, finish } = checker();
const probeFmt = (p) => probe(p).format;

(async () => {
  const { ctx, sw, extId, close } = await launch();
  const page = await ctx.newPage();
  await page.goto('http://localhost:8099/index.html');
  await sleep(3000);
  const tabId = await sw.evaluate(async () => (await chrome.tabs.query({ url: 'http://localhost:8099/*' }))[0].id);
  const popup = await ctx.newPage();
  popup.on('pageerror', e => { console.log('POPUP ERROR', e.message); fail(); });
  popup.on('dialog', d => { console.log('DIALOG', d.message()); d.dismiss(); });
  await popup.goto(`chrome-extension://${extId}/popup.html?tabId=${tabId}`);
  await sleep(2000);
  const card = (frag) => popup.locator('.card', { has: popup.locator(`.title[title*="${frag}"]`) });
  const cardInfo = (frag) => card(frag).evaluate(e => ({ meta: e.querySelector('.meta').textContent, notes: [...e.querySelectorAll('.note')].map(n => n.textContent).join(' | '), buttons: [...e.querySelectorAll('button')].map(b => b.textContent) }));

  // ---- 1. card states
  const drm = await cardInfo('drm.m3u8'), live = await cardInfo('live.m3u8'), dash = await cardInfo('protected/manifest.mpd'), ts = await cardInfo('ts/index.m3u8');
  check('DRM playlist: flagged, no Download button', /DRM-protected \(SAMPLE-AES/.test(drm.notes) && !drm.buttons.includes('Download'), drm.notes);
  check('Live playlist: warns, Download available', /Live stream/.test(live.notes) && live.buttons.includes('Download'), live.notes);
  check('empty DASH manifest: says so, no Download, still offers yt-dlp', /No downloadable/.test(dash.notes) && dash.buttons.includes('yt-dlp') && !dash.buttons.includes('Download'), dash.notes);
  check('HLS cards show path tail to tell them apart', /ts\/index\.m3u8/.test(ts.meta) && /drm\.m3u8/.test(drm.meta), ts.meta);
  const variantHidden = await popup.locator('.title[title*="q360/index.m3u8"]').count();
  check('variant playlist of a probed master is hidden', variantHidden === 0);

  // ---- 2. convert OFF → raw .ts
  await popup.locator('#convert').uncheck();
  await sleep(300);
  await card('ts/index.m3u8').locator('button.btn:not(.secondary)').click();
  let jobs = await waitIdle(sw);
  let j = jobs[0];
  const names = j.files.map(f => f.name);
  check('convert off → saved as .ts', j.status === 'done' && names[0].endsWith('.ts'), names.join(','));
  const p0 = await sw.evaluate(async (id) => (await chrome.downloads.search({ id }))[0].filename, j.files[0].downloadId);
  check('  …and it is valid MPEG-TS that decodes', probeFmt(p0).format_name === 'mpegts' && decodeErrors(p0) === '', probeFmt(p0).format_name);
  await popup.locator('#convert').check();
  await popup.locator('#clear').click(); await sleep(400);
  check('"Clear finished" removes finished jobs', (await jobsOf(sw)).length === 0);

  // ---- 3. live playlist downloads what is listed (2 segments ≈ 4s)
  await card('live.m3u8').locator('button.btn:not(.secondary)').click();
  jobs = await waitIdle(sw); j = jobs[0];
  const p1 = await sw.evaluate(async (id) => (await chrome.downloads.search({ id }))[0].filename, j.files[0].downloadId);
  check('live playlist → 2 segments saved', j.status === 'done' && j.progress.total === 2 && Math.abs(+probeFmt(p1).duration - 4) < 0.4, `status=${j.status} dur=${probeFmt(p1).duration}`);
  await sw.evaluate(() => chrome.storage.session.get(null).then(a => chrome.storage.session.remove(Object.keys(a).filter(k => k.startsWith('job:')))));

  // ---- 4. two concurrent downloads (ref-counted Referer rule)
  await card('ts/index.m3u8').locator('button.btn:not(.secondary)').click();
  await card('enc/index.m3u8').locator('button.btn:not(.secondary)').click();
  jobs = await waitIdle(sw);
  check('two concurrent jobs both finish', jobs.length === 2 && jobs.every(x => x.status === 'done'), jobs.map(x => x.status).join(','));
  await sw.evaluate(() => chrome.storage.session.get(null).then(a => chrome.storage.session.remove(Object.keys(a).filter(k => k.startsWith('job:')))));

  // ---- 5. cancel mid-download
  const before = (await sw.evaluate(async () => (await chrome.downloads.search({})).length));
  await card('slow/index.m3u8').locator('button.btn:not(.secondary)').click();
  await popup.locator('.job button:has-text("Cancel")').waitFor({ timeout: 8000 });
  await sleep(500);
  await popup.locator('.job button:has-text("Cancel")').click();
  await sleep(2500);
  jobs = await jobsOf(sw);
  check('cancel → job canceled', jobs.length === 1 && jobs[0].status === 'canceled', jobs.map(x => x.status).join(','));
  const after = (await sw.evaluate(async () => (await chrome.downloads.search({})).length));
  check('cancel → nothing handed to the downloads manager', after === before, `${before} → ${after}`);
  check('canceled job shows in popup', (await popup.locator('.job .note').first().textContent()) === 'Canceled');

  // ---- 6. cleanup
  await sleep(1200);
  const rules = await sw.evaluate(() => chrome.declarativeNetRequest.getSessionRules());
  const off = await sw.evaluate(() => chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] }));
  const stored = await sw.evaluate(async () => (await chrome.storage.session.get('rules')).rules);
  check('all Referer rules removed after jobs end', rules.length === 0 && Object.keys(stored || {}).length === 0, `rules=${rules.length}`);
  check('offscreen document closed when idle', off.length === 0, `contexts=${off.length}`);

  // ---- 7. navigation resets the list + badge
  await page.goto('http://localhost:8099/__log');
  await sleep(800);
  const list = await sw.evaluate(async (t) => (await chrome.storage.session.get('tab:' + t))['tab:' + t], tabId);
  const badge = await sw.evaluate((t) => chrome.action.getBadgeText({ tabId: t }), tabId);
  check('top-level navigation clears the tab list and badge', (!list || list.length === 0) && badge === '', `items=${list?.length} badge='${badge}'`);

  await popup.screenshot({ path: path.join(SHOTS, 'edge-cases.png') });
  await close();
  finish('edge cases');
})().catch(e => { console.error('ERROR', e); process.exit(1); });
