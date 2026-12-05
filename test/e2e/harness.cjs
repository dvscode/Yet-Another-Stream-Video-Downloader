// Shared helpers for the browser tests.
// launch() starts a real Chrome for Testing (headless by default, headed with { headed: true }) with the extension
// loaded, attaches over CDP and returns { ctx, sw, extId, close }. Playwright's own launch would rename
// downloads to GUIDs and hide chrome.downloads details, so Chrome is spawned directly.
const { chromium } = require('playwright-core');
const { spawn, execFileSync } = require('child_process');
const net = require('net');
const fs = require('fs'), os = require('os'), path = require('path');
const { chromePath } = require('../../scripts/chrome-path.cjs');

const ROOT = path.resolve(__dirname, '..', '..');
const EXT = ROOT;
const FIX = path.join(ROOT, 'test', 'fixtures', 'media');
const OUT = path.join(ROOT, 'test', '.out');
const DL = path.join(OUT, 'downloads');
const SHOTS = path.join(OUT, 'shots');
const PORT = 8099; // test server (test/e2e/server.cjs)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** A free TCP port, so a leftover Chrome from an earlier run can never be mistaken for the new one. */
const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

async function launch({ headed = false, args = [] } = {}) {
  fs.rmSync(DL, { recursive: true, force: true });
  fs.mkdirSync(DL, { recursive: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-profile-'));
  fs.mkdirSync(path.join(profile, 'Default'), { recursive: true });
  fs.writeFileSync(
    path.join(profile, 'Default', 'Preferences'),
    JSON.stringify({ download: { default_directory: DL, prompt_for_download: false }, savefile: { default_directory: DL } }),
  );
  const cdpPort = Number(process.env.CDP_PORT) || (await freePort());
  const proc = spawn(
    chromePath(),
    [
      ...(headed ? [] : ['--headless=new']),
      `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`,
      `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`,
      '--disable-component-extensions-with-background-pages', // Chrome's built-in extensions would confuse the SW lookup
      '--use-mock-keychain', '--password-store=basic', // no macOS keychain prompt / hang
      '--no-first-run', '--no-default-browser-check', '--disable-search-engine-choice-screen',
      ...args,
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  // Whatever way the test ends (even process.exit in a catch block), Chrome and its temp profile go with it.
  const cleanup = () => { try { proc.kill('SIGKILL'); } catch {} try { fs.rmSync(profile, { recursive: true, force: true }); } catch {} };
  process.on('exit', cleanup);
  let browser;
  for (let i = 0; i < 50 && !browser; i++) {
    try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`); } catch { await sleep(200); }
  }
  if (!browser) throw new Error('could not attach to Chrome');
  const ctx = browser.contexts()[0];
  // Pick OUR worker by manifest name.
  let sw;
  for (let i = 0; i < 60 && !sw; i++) {
    for (const w of ctx.serviceWorkers()) {
      if (!w.url().endsWith('/background.js')) continue;
      const name = await w.evaluate(() => chrome.runtime.getManifest().name).catch(() => null);
      if (name && name.startsWith('Stream Saver')) { sw = w; break; }
    }
    if (!sw) await sleep(250);
  }
  if (!sw) throw new Error('extension service worker not found');
  await sw.evaluate(() => chrome.runtime.getPlatformInfo()); // wait until the worker's top-level listeners are registered
  await sleep(800);
  const extId = new URL(sw.url()).host;
  const close = async () => { try { await browser.close(); } catch {} cleanup(); };
  return { ctx, sw, extId, close };
}

/** Opens the test page, returns the tab id the extension tracks it under. */
async function openPage(ctx, sw, url, settle = 3500) {
  const page = await ctx.newPage();
  await page.goto(url);
  await sleep(settle);
  const tabId = await sw.evaluate(async (pattern) => (await chrome.tabs.query({ url: pattern }))[0].id, new URL(url).origin + '/*');
  return { page, tabId };
}

/** Opens the popup as a normal tab, showing the list of `tabId`. */
async function openPopup(ctx, extId, tabId, { onError } = {}) {
  const popup = await ctx.newPage();
  popup.on('pageerror', (e) => { console.log('POPUP ERROR', e.message); onError?.(e); });
  popup.on('dialog', (d) => { console.log('DIALOG', d.message()); d.dismiss(); });
  await popup.goto(`chrome-extension://${extId}/popup.html?tabId=${tabId}`);
  return popup;
}

const ACTIVE = ['starting', 'downloading', 'saving'];
const jobsOf = (sw) =>
  sw.evaluate(async () => Object.entries(await chrome.storage.session.get(null)).filter(([k]) => k.startsWith('job:')).map(([, j]) => j));
async function waitIdle(sw, max = 60000) {
  const t0 = Date.now();
  for (;;) {
    const jobs = await jobsOf(sw);
    if (jobs.length && jobs.every((j) => !ACTIVE.includes(j.status))) return jobs;
    if (Date.now() - t0 > max) return jobs;
    await sleep(250);
  }
}
const clearJobs = (sw) =>
  sw.evaluate(() => chrome.storage.session.get(null).then((a) => chrome.storage.session.remove(Object.keys(a).filter((k) => k.startsWith('job:')))));
/** Where Chrome saved a job's file (GUID-named inside Playwright's temp dir). */
const savedPath = (sw, file) => sw.evaluate(async (id) => (await chrome.downloads.search({ id }))[0]?.filename, file.downloadId);
/** Copies a saved file to the downloads dir under a readable name; returns the copy's path. */
async function keep(sw, file, name) {
  const from = await savedPath(sw, file);
  if (!from || !fs.existsSync(from)) return null;
  const to = path.join(DL, name);
  fs.copyFileSync(from, to);
  return to;
}

// ---- ffmpeg helpers
const sh = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const md5 = (file, map) => sh('ffmpeg', ['-v', 'error', '-i', file, '-map', map, '-f', 'md5', '-']);
const decodeErrors = (file) => sh('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-']);
const probe = (file) =>
  JSON.parse(sh('ffprobe', ['-v', 'error', '-show_entries', 'format=format_name,duration:stream=codec_type,codec_name,width,height', '-of', 'json', file]));
const streamKinds = (file) => probe(file).streams.map((s) => s.codec_type).sort().join('+');

/** Tiny assertion collector: PASS/FAIL lines and a non-zero exit code if anything failed. */
function checker() {
  let failures = 0;
  return {
    check(name, ok, detail = '') {
      console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
      if (!ok) failures++;
    },
    fail() { failures++; },
    finish(label) {
      console.log(failures ? `\n${failures} FAILURE(S)` : `\n${label}: all checks passed`);
      process.exit(failures ? 1 : 0);
    },
  };
}

module.exports = {
  launch, openPage, openPopup, sleep, checker,
  jobsOf, waitIdle, clearJobs, savedPath, keep,
  sh, md5, decodeErrors, probe, streamKinds,
  ROOT, EXT, FIX, OUT, DL, SHOTS, PORT, ACTIVE,
};
