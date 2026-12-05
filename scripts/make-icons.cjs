// `make icons`: renders icons/icon{16,32,48,128}.png – a phosphor-green "download" glyph on a black CRT tile.
const { chromium } = require('playwright-core');
const path = require('path');
const { chromePath } = require('./chrome-path.cjs');

const svg = (size) => {
  const thick = size <= 32; // keep the frame and strokes visible at toolbar size
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="${size}" height="${size}">
  <defs>
    <filter id="glow" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="${thick ? 2 : 4}" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
    <pattern id="scan" width="4" height="4" patternUnits="userSpaceOnUse"><rect width="4" height="1.4" fill="#000" opacity=".35"/></pattern>
  </defs>
  <rect x="2" y="2" width="124" height="124" rx="22" fill="#03120a"/>
  <rect x="${thick ? 7 : 6}" y="${thick ? 7 : 6}" width="${thick ? 114 : 116}" height="${thick ? 114 : 116}" rx="17" fill="none" stroke="#3dff7a" stroke-width="${thick ? 9 : 4}" opacity=".9"/>
  <g filter="url(#glow)" fill="none" stroke="#3dff7a" stroke-width="${thick ? 15 : 12}" stroke-linecap="square" stroke-linejoin="miter">
    <path d="M64 28v46M41 54l23 23 23-23"/>
    <path d="M34 98h60"/>
  </g>
  ${thick ? '' : '<rect x="2" y="2" width="124" height="124" rx="22" fill="url(#scan)"/>'}
</svg>`;
};

(async () => {
  const browser = await chromium.launch({ executablePath: chromePath(), headless: true });
  for (const s of [16, 32, 48, 128]) {
    const page = await browser.newPage({ viewport: { width: s, height: s } });
    await page.setContent(`<body style="margin:0;background:transparent">${svg(s)}</body>`);
    await page.screenshot({ path: path.join(__dirname, '..', 'icons', `icon${s}.png`), omitBackground: true });
    await page.close();
  }
  await browser.close();
  console.log('icons/icon{16,32,48,128}.png written');
})().catch((e) => { console.error(e.message); process.exit(1); });
