// Real streams from the internet (public test vectors). Needs network access, so it is not part of `make test`;
// run it with `make test-net`. Picks the lowest quality to keep the transfer small.
const { launch, openPage, openPopup, sleep, checker, waitIdle, keep, probe, streamKinds, decodeErrors, PORT } = require('./harness.cjs');
const { check, fail, finish } = checker();

const STREAMS = [
  ['Apple bipbop (fMP4 HLS, byte ranges, demuxed audio)', 'https://devstreaming-cdn.apple.com/videos/streaming/examples/img_bipbop_adv_example_fmp4/master.m3u8', 0],
  ['Envivio (DASH, SegmentTemplate $Number$)', 'https://dash.akamaized.net/envivio/EnvivioDash3/manifest.mpd', 190],
  ['Big Buck Bunny (DASH, 10 qualities)', 'https://dash.akamaized.net/akamai/bbb_30fps/bbb_30fps.mpd', 630],
];

(async () => {
  for (const [label, url, minDuration] of STREAMS) {
    const { ctx, sw, extId, close } = await launch();
    try {
      const { tabId } = await openPage(ctx, sw, `http://localhost:${PORT}/ext.html#${encodeURIComponent(url)}`);
      const popup = await openPopup(ctx, extId, tabId, { onError: fail });
      await sleep(3000);
      const options = await popup.locator('select option').allTextContents();
      if (options.length > 1) await popup.locator('select').first().selectOption({ index: options.length - 1 }); // lowest quality
      await popup.locator('button.btn:not(.secondary)').first().click();
      const j = (await waitIdle(sw, 180000))[0];
      const file = j?.files?.[0] && (await keep(sw, j.files[0], `net-${Date.now()}.mp4`));
      let detail = `status=${j?.status} ${j?.error || ''}`;
      let ok = false;
      if (j?.status === 'done' && file) {
        const dur = +probe(file).format.duration, kinds = streamKinds(file), err = decodeErrors(file);
        ok = j.files.length === 1 && kinds === 'audio+video' && err === '' && dur >= minDuration;
        detail = `${options.length} quality options, lowest: "${options.at(-1)}", ${dur.toFixed(1)}s, ${kinds}, decode-errors=${err || 'none'}`;
      }
      check(`${label} → one merged file that decodes clean`, ok, detail);
    } finally { await close(); }
  }
  finish('network streams');
})().catch((e) => { console.error('ERROR', e); process.exit(1); });
