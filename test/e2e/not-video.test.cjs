// A server that is unhappy with a request often answers 200 with a web page instead of refusing it. The
// extension must never save that as a video: it retries with the page's Referer when that can help,
// hides links that are pages, and says what happened when the file can't be had.
const fs = require('fs');
const { launch, openPage, openPopup, sleep, checker, waitIdle, clearJobs, keep, PORT, FIX, SHOTS } = require('./harness.cjs');
const path = require('path');
const { check, fail, finish } = checker();
const ORIGIN = `http://localhost:${PORT}`;
const log = () => fetch(`${ORIGIN}/__log`).then((r) => r.json());

(async () => {
  const { ctx, sw, extId, close } = await launch();
  const { tabId } = await openPage(ctx, sw, `${ORIGIN}/index.html`, 4500);
  const popup = await openPopup(ctx, extId, tabId, { onError: fail });
  await sleep(3500);
  const card = (frag) => popup.locator('.card', { has: popup.locator(`.title[title*="${frag}"]`) });
  const run = async (frag) => {
    await clearJobs(sw);
    await card(frag).locator('button.btn:not(.secondary)').click();
    return (await waitIdle(sw))[0];
  };
  const downloadsFor = (frag) => sw.evaluate(async (f) => (await chrome.downloads.search({})).filter((d) => d.url.includes(f)).length, frag);

  // 1. soft block: a plain request (what the browser's download manager sends) gets a page; with the Referer it is the video
  let j = await run('soft/clip.mp4');
  const file = j.files[0] && (await keep(sw, j.files[0], 'soft.mp4'));
  check('soft block: the page is discarded and the video is fetched with the Referer instead',
    j.status === 'done' && !!file && fs.readFileSync(file).equals(fs.readFileSync(path.join(FIX, 'protected', 'src.mp4'))), `status=${j.status} ${j.error || ''}`);
  const served = (await log()).filter((e) => e.path === '/soft/clip.mp4' && !e.referer);
  check('  …because the first, Referer-less attempt really was answered with a page', served.length >= 1, `${served.length} Referer-less request(s)`);
  check('  …and no page was left in the browser\'s download list', (await downloadsFor('/soft/')) <= 1);

  // 2. a link that only ever answers with a page: refused with an explanation, nothing saved
  j = await run('flaky/clip.mp4');
  check('flaky link: job fails with a "web page" explanation', j.status === 'error' && /web page instead of a video/.test(j.error || ''), `${j.status}: ${j.error}`);
  check('  …and nothing was saved', (j.files || []).length === 0 && (await downloadsFor('/flaky/')) === 0);
  check('  …and the popup shows the reason', /web page/.test(await popup.locator('.job .note.err').first().textContent()));

  // 3. HLS whose segments are pages (octet-stream, so only the bytes give it away)
  j = await run('hls_html/index.m3u8');
  check('segments that are web pages: job fails with the explanation, no file', j.status === 'error' && /web page instead of a video/.test(j.error || '') && (j.files || []).length === 0, `${j.status}: ${j.error}`);

  // 4. a <video src> that redirects to a page is probed and hidden
  const stored = await sw.evaluate(async (t) => (await chrome.storage.session.get('tab:' + t))['tab:' + t], tabId);
  const expired = stored.find((i) => i.url.includes('/expired/clip.mp4'));
  check('redirect-to-page <video>: reported by the page, probed, marked as not media', expired?.probe?.notMedia === 'page', JSON.stringify(expired?.probe));
  check('  …and not offered in the popup', (await popup.locator('.title[title*="expired/clip.mp4"]').count()) === 0);

  // 5. a MediaSource-style player with nothing to fetch: amber "?" badge, explanatory card, page-level yt-dlp hint
  const page2 = await ctx.newPage();
  await page2.goto(`${ORIGIN}/blob-only.html`);
  await sleep(2500);
  const tab2 = await sw.evaluate(async (u) => (await chrome.tabs.query({ url: u }))[0].id, `${ORIGIN}/blob-only.html`);
  const badge = await sw.evaluate((t) => chrome.action.getBadgeText({ tabId: t }), tab2);
  const popup2 = await openPopup(ctx, extId, tab2, { onError: fail });
  await sleep(2000);
  const info = await popup2.locator('.card').evaluateAll((els) => els.map((e) => ({ badge: e.querySelector('.badge').textContent, buttons: [...e.querySelectorAll('button')].map((b) => b.textContent), note: e.querySelector('.note')?.textContent || '' })));
  check('player-only page: toolbar badge is "?"', badge === '?', `badge='${badge}'`);
  check('  …popup explains it, offers no Download, but a page-level yt-dlp command',
    info.length === 1 && info[0].badge === 'BLOB' && !info[0].buttons.includes('Download') && info[0].buttons.includes('yt-dlp (page)') && /MediaSource/.test(info[0].note), JSON.stringify(info));
  check('  …status line says a player was found', /player found/.test(await popup2.locator('#status').textContent()));

  await popup2.screenshot({ path: path.join(SHOTS, 'player-only.png') });
  await popup.screenshot({ path: path.join(SHOTS, 'not-video.png') });
  await close();
  finish('web-page-instead-of-video');
})().catch((e) => { console.error('ERROR', e); process.exit(1); });
