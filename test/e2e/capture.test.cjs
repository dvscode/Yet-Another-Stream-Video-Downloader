// MediaSource players: nothing to fetch, so the extension records what the player appends (opt-in) and saves it.
// Off by default (nothing injected); on: a clean feed, a messy feed (shuffled, repeated, cut in pieces), a partial
// feed, an encrypted track and WebM. Files are verified with ffmpeg against the source media.
const fs = require('fs');
const path = require('path');
const { launch, openPage, openPopup, sleep, checker, waitIdle, clearJobs, keep, md5, decodeErrors, streamKinds, probe, PORT, FIX, DL, SHOTS } = require('./harness.cjs');
const { check, fail, finish } = checker();
const ORIGIN = `http://localhost:${PORT}`;
const DASH = path.join(FIX, 'protected', 'dash_tl');
const hasWebm = fs.existsSync(path.join(FIX, 'protected', 'mse_webm', 'video.webm'));

(async () => {
  const { ctx, sw, extId, close } = await launch();
  const registered = () => sw.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).map((s) => s.id).sort());
  const itemsOf = (tabId) => sw.evaluate(async (t) => (await chrome.storage.session.get('tab:' + t))['tab:' + t] || [], tabId);

  // the media the player is fed, as it is on disk: the references for the saved files
  const src = path.join(FIX, 'protected', 'src.mp4');
  const refAudio = path.join(DL, 'ref-audio.mp4');
  fs.mkdirSync(DL, { recursive: true });
  fs.writeFileSync(refAudio, Buffer.concat([fs.readFileSync(path.join(DASH, 'init-stream1.m4s')), ...[1, 2, 3, 4, 5, 6].map((i) => fs.readFileSync(path.join(DASH, `chunk-stream1-0000${i}.m4s`)))]));

  /** Opens the player page, waits until it has fed everything, then until the recording shows up in the tab's list. */
  async function play(mode) {
    const page = await ctx.newPage();
    await page.goto(`${ORIGIN}/mse.html?mode=${mode}`);
    await page.waitForFunction(() => window.__mse === 'done', null, { timeout: 30000 });
    await sleep(2800); // the relay reports once a second
    const tabId = await sw.evaluate(async (u) => (await chrome.tabs.query({ url: u }))[0].id, `${ORIGIN}/mse.html?mode=${mode}`);
    return { page, tabId };
  }

  // ---- 1. off by default: nothing registered, the page's MediaSource untouched, the player is just a BLOB card
  check('capture is off by default: no content scripts registered', (await registered()).length === 0);
  let { page, tabId } = await play('clean');
  check('  …the page\'s SourceBuffer.appendBuffer is the browser\'s own', await page.evaluate(() => /native code/.test(Function.prototype.toString.call(SourceBuffer.prototype.appendBuffer))));
  let items = await itemsOf(tabId);
  check('  …and the popup knows only a BLOB player', items.length === 1 && items[0].kind === 'blob', JSON.stringify(items.map((i) => i.kind)));
  let popup = await openPopup(ctx, extId, tabId, { onError: fail });
  await sleep(1500);
  const blobNote = await popup.locator('.card .note').first().textContent();
  check('  …whose card points at the capture switch', /switch 'capture' on/.test(blobNote), blobNote.slice(0, 90));
  check('  …and the footer shows "capture: off"', (await popup.locator('#capture').textContent()) === 'capture: off');
  await popup.close(); await page.close();

  // ---- 2. switch it on from the popup footer (a real click), like the user does
  popup = await openPopup(ctx, extId, tabId, { onError: fail });
  await sleep(800);
  await popup.locator('#capture').click();
  for (let i = 0; i < 40 && (await registered()).length < 2; i++) await sleep(150);
  check('capture on (footer click): hook + relay are registered', JSON.stringify(await registered()) === '["capture-hook","capture-relay"]', JSON.stringify(await registered()));
  check('  …and the footer says so', (await popup.locator('#capture').textContent()) === 'capture: on');
  await popup.close();

  // ---- 3. a clean feed
  ({ page, tabId } = await play('clean'));
  check('  …the hook is in the page now', await page.evaluate(() => !/native code/.test(Function.prototype.toString.call(SourceBuffer.prototype.appendBuffer))));
  items = await itemsOf(tabId);
  const rec = items.find((i) => i.kind === 'capture');
  check('clean feed: a recording item exists and the bare BLOB card is gone', !!rec && !items.some((i) => i.kind === 'blob' && popupVisible(items, i)), JSON.stringify(items.map((i) => i.kind)));
  check('  …it knows both tracks, 10 s, 640x360, no gaps, not encrypted',
    rec?.capture.tracks.length === 2 && Math.abs(rec.capture.seconds - 10) < 0.3 && rec.capture.tracks.some((t) => t.height === 360) && !rec.capture.tracks.some((t) => t.gaps) && !rec.capture.drm,
    JSON.stringify(rec?.capture.tracks.map((t) => [t.kind, t.seconds | 0, t.height, t.segments])));
  popup = await openPopup(ctx, extId, tabId, { onError: fail });
  await sleep(1800);
  const cards = await popup.locator('.card').evaluateAll((els) => els.map((e) => ({ badge: e.querySelector('.badge').textContent, buttons: [...e.querySelectorAll('button')].map((b) => b.textContent), text: e.textContent })));
  check('  …the popup shows one REC card with a Save button', cards.length === 1 && cards[0].badge === 'REC' && cards[0].buttons.includes('Save recording'), JSON.stringify(cards.map((c) => [c.badge, c.buttons])));
  check('  …that says what was recorded', /video 0:10/.test(cards[0].text) && /audio 0:1\d/.test(cards[0].text) && /Only the part that has been played or buffered/.test(cards[0].text), cards[0].text.slice(0, 160));
  check('  …and the toolbar badge counts it', (await sw.evaluate((t) => chrome.action.getBadgeText({ tabId: t }), tabId)) === '1');
  await popup.screenshot({ path: path.join(SHOTS, 'capture.png') });

  await clearJobs(sw);
  await popup.locator('button.btn:not(.secondary)', { hasText: 'Save recording' }).click();
  let j = (await waitIdle(sw))[0];
  const clean = j.files[0] && (await keep(sw, j.files[0], 'capture-clean.mp4'));
  check('save: one file, named after the page', j.status === 'done' && j.files.length === 1 && j.files[0].name === 'Player page.mp4', `${j.status} ${j.error || ''} ${j.files?.map((f) => f.name)}`);
  if (clean) {
    check('  …MP4 with video and audio that decodes without errors', streamKinds(clean) === 'audio+video' && decodeErrors(clean) === '', `${streamKinds(clean)} errors=${decodeErrors(clean) || 'none'}`);
    check('  …video frames identical to the original, audio identical to the stream', md5(clean, '0:v:0') === md5(src, '0:v:0') && md5(clean, '0:a:0') === md5(refAudio, '0:a:0'));
  } else fail();
  await sleep(800);
  check('  …and the popup reports "Saved"', /Saved/.test(await popup.locator('.job .note').first().textContent()));
  await popup.close(); await page.close();

  // a blob: player that is not MediaSource has nothing to record: the card says what to do
  {
    const other = await ctx.newPage();
    await other.goto(`${ORIGIN}/blob-only.html`);
    await sleep(2000);
    const otherTab = await sw.evaluate(async (u) => (await chrome.tabs.query({ url: u }))[0].id, `${ORIGIN}/blob-only.html`);
    const p2 = await openPopup(ctx, extId, otherTab, { onError: fail });
    await sleep(1500);
    const c = await p2.locator('.card').first().evaluate((e) => ({ note: e.querySelector('.note').textContent, buttons: [...e.querySelectorAll('button')].map((b) => b.textContent) }));
    check('capture on, but the player is a plain blob: card asks for a reload', /Capture is on, but nothing has been recorded/.test(c.note) && c.buttons.includes('Reload page'), JSON.stringify(c));
    await p2.close(); await other.close();
  }

  // ---- 4. a messy feed gives the very same file
  ({ page, tabId } = await play('messy'));
  items = await itemsOf(tabId);
  const messy = items.find((i) => i.kind === 'capture');
  check('messy feed (shuffled, repeated, init re-sent, one segment cut in 3): still 5 + 6 segments, no gaps',
    messy?.capture.tracks.map((t) => t.segments).sort().join() === '5,6' && !messy.capture.tracks.some((t) => t.gaps), JSON.stringify(messy?.capture.tracks.map((t) => [t.kind, t.segments, t.gaps])));
  popup = await openPopup(ctx, extId, tabId, { onError: fail });
  await sleep(1500);
  await clearJobs(sw);
  await popup.locator('button.btn:not(.secondary)', { hasText: 'Save recording' }).click();
  j = (await waitIdle(sw))[0];
  const messyFile = j.files[0] && (await keep(sw, j.files[0], 'capture-messy.mp4'));
  check('  …saved file is byte-identical to the one from the clean feed', j.status === 'done' && !!messyFile && !!clean && fs.readFileSync(messyFile).equals(fs.readFileSync(clean)), `${j.status} ${j.error || ''}`);
  await popup.close(); await page.close();

  // ---- 5. only the beginning was loaded
  ({ page, tabId } = await play('partial'));
  popup = await openPopup(ctx, extId, tabId, { onError: fail });
  await sleep(1500);
  await clearJobs(sw);
  await popup.locator('button.btn:not(.secondary)', { hasText: 'Save recording' }).click();
  j = (await waitIdle(sw))[0];
  const partial = j.files[0] && (await keep(sw, j.files[0], 'capture-partial.mp4'));
  const dur = partial ? +probe(partial).format.duration : 0;
  check('partial feed: only the loaded 4 s are saved (and they decode)', j.status === 'done' && dur > 3.5 && dur < 4.6 && decodeErrors(partial) === '', `${j.status} ${dur.toFixed(2)} s`);
  await popup.close(); await page.close();

  // ---- 6. an encrypted track is refused
  ({ page, tabId } = await play('drm'));
  items = await itemsOf(tabId);
  popup = await openPopup(ctx, extId, tabId, { onError: fail });
  await sleep(1500);
  const drmCards = await popup.locator('.card').evaluateAll((els) => els.map((e) => ({ badge: e.querySelector('.badge').textContent, buttons: [...e.querySelectorAll('button')].map((b) => b.textContent), err: e.querySelector('.note.err')?.textContent || '' })));
  check('encrypted track: flagged DRM, nothing to save', items.some((i) => i.kind === 'capture' && i.capture.drm) && drmCards.length >= 1 && drmCards.every((c) => !c.buttons.includes('Save recording')) && drmCards.some((c) => /DRM-protected/.test(c.err)), JSON.stringify(drmCards));
  await popup.close(); await page.close();

  // ---- 7. WebM: two files, both decode
  if (hasWebm) {
    ({ page, tabId } = await play('webm'));
    popup = await openPopup(ctx, extId, tabId, { onError: fail });
    await sleep(1500);
    await clearJobs(sw);
    await popup.locator('button.btn:not(.secondary)', { hasText: 'Save recording' }).click();
    j = (await waitIdle(sw))[0];
    const names = (j.files || []).map((f) => f.name).sort();
    const copies = [];
    for (const f of j.files || []) copies.push(await keep(sw, f, `capture-${f.name.replace(/[^a-z]+/gi, '_')}`));
    check('WebM player: video and audio are saved as two .webm files', j.status === 'done' && names.join() === 'Player page (audio).webm,Player page (video).webm', `${j.status} ${j.error || ''} ${names}`);
    check('  …each one decodes without errors and has its own stream', copies.length === 2 && copies.every((f) => f && decodeErrors(f) === '') && copies.map(streamKinds).sort().join() === 'audio,video', copies.map((f) => f && streamKinds(f)).join());
    check('  …and the job says why there are two', /two files/.test(await popup.locator('.job').first().textContent()));
    await popup.close(); await page.close();
  } else console.log('SKIP  WebM player (no WebM fixture – ffmpeg without libvpx)');

  // ---- 8. switching it off again removes the scripts
  popup = await openPopup(ctx, extId, tabId, { onError: fail });
  await sleep(800);
  await popup.locator('#capture').click();
  for (let i = 0; i < 40 && (await registered()).length > 0; i++) await sleep(150);
  check('capture off again: scripts unregistered', (await registered()).length === 0);
  await close();
  finish('MediaSource capture');
})().catch((e) => { console.error('ERROR', e); process.exit(1); });

// a blob item is hidden by the popup when a recording covers its URL (same rule as visibleItems)
function popupVisible(items, blob) { return !items.some((i) => i.kind === 'capture' && i.url === blob.url); }
