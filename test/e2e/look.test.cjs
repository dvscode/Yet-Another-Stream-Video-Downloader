// The 80s terminal skin: theme cycling and CRT switch persist, the status line types itself,
// the spinner animates, and reduced-motion users get everything immediately.
const path = require('path');
const { launch, openPopup, sleep, checker, SHOTS } = require('./harness.cjs');
const { check, fail, finish } = checker();

(async () => {
  const { ctx, sw, extId, close } = await launch();
  const popup = await openPopup(ctx, extId, 999999, { onError: fail }); // a tab with nothing detected → empty state
  await sleep(1500);
  const attr = () => popup.evaluate(() => ({ theme: document.documentElement.dataset.theme, noCrt: document.documentElement.classList.contains('no-crt') }));
  const stored = () => sw.evaluate(async () => (await chrome.storage.local.get('settings')).settings);

  check('empty state: status line says so', /no streams yet/.test(await popup.locator('#status').textContent()));
  check('header shows the version from the manifest', /^v\d+\.\d+\.\d+$/.test(await popup.locator('#ver').textContent()));
  check('starts in the green theme with CRT effects on', JSON.stringify(await attr()) === '{"theme":"green","noCrt":false}');

  const seen = [];
  for (let i = 0; i < 4; i++) { await popup.click('#theme'); await sleep(250); seen.push((await attr()).theme); }
  check('theme button cycles green → amber → cyan → pink → green', seen.join() === 'amber,cyan,pink,green', seen.join());
  await popup.click('#theme'); await sleep(250);
  check('the choice is saved in extension settings', (await stored()).theme === 'amber');

  await popup.click('#crt'); await sleep(250);
  check('CRT toggle: class applied and saved', (await attr()).noCrt === true && (await stored()).crt === false);
  await popup.screenshot({ path: path.join(SHOTS, 'look-no-crt.png') });
  await popup.reload(); await sleep(800);
  check('theme and CRT choice survive reopening the popup', JSON.stringify(await attr()) === '{"theme":"amber","noCrt":true}');
  await popup.click('#crt'); await sleep(250);
  await popup.screenshot({ path: path.join(SHOTS, 'look-amber.png') });

  // spinner: the ::before content steps through | / - \
  const frames = await popup.evaluate(async () => {
    document.querySelector('main').insertAdjacentHTML('beforeend', '<div class="note"><span class="spin"></span>Analysing…</div>');
    const el = document.querySelector('.spin'), seen = new Set(), t0 = performance.now();
    while (performance.now() - t0 < 1200) { seen.add(getComputedStyle(el, '::before').content); await new Promise((r) => setTimeout(r, 40)); }
    return [...seen];
  });
  check('spinner animates through four frames', frames.length === 4, frames.join(' '));

  // typed title/status vs reduced motion
  await popup.emulateMedia({ reducedMotion: 'reduce' });
  await popup.reload(); await sleep(250);
  const full = await popup.evaluate(() => { const t = document.querySelector('.type'); return t.getBoundingClientRect().width >= t.scrollWidth - 1; });
  check('reduced motion: title and status are complete immediately', full && /no streams yet/.test(await popup.locator('#status').textContent()));

  await close();
  finish('look');
})().catch((e) => { console.error('ERROR', e); process.exit(1); });
