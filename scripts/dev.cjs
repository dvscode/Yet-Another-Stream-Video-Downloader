// `make dev`: opens a visible Chrome for Testing with the extension loaded, next to the local test server
// (http://localhost:8099 – a page with a direct file, HLS (plain/AES/fMP4), DASH and a blob player).
// The profile lives in .dev-profile/ so the popup's settings survive restarts. After editing code, click
// the reload icon on chrome://extensions (or run `make dev` again).
const { spawn } = require('child_process');
const net = require('net');
const path = require('path');
const fs = require('fs');
const { chromePath } = require('./chrome-path.cjs');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8099;
const portOpen = () => new Promise((resolve) => {
  const s = net.connect(PORT, '127.0.0.1').once('connect', () => { s.destroy(); resolve(true); }).once('error', () => resolve(false));
});

(async () => {
  const chrome = chromePath();
  let server = null;
  if (!(await portOpen())) {
    server = spawn(process.execPath, [path.join(ROOT, 'test', 'e2e', 'server.cjs')], { stdio: 'ignore' });
    for (let i = 0; i < 50 && !(await portOpen()); i++) await new Promise((r) => setTimeout(r, 100));
  }
  const profile = path.join(ROOT, '.dev-profile');
  fs.mkdirSync(profile, { recursive: true });
  const proc = spawn(chrome, [
    ...(process.env.HEADLESS ? ['--headless=new', '--remote-debugging-port=0'] : []), // HEADLESS=1: smoke test without a window
    `--user-data-dir=${profile}`, `--disable-extensions-except=${ROOT}`, `--load-extension=${ROOT}`,
    '--use-mock-keychain', '--password-store=basic', '--no-first-run', '--no-default-browser-check',
    `http://localhost:${PORT}/`,
    ...(process.env.HEADLESS ? [] : ['chrome://extensions']), // headless accepts a single URL only
  ], { stdio: 'ignore' });
  console.log(`Chrome for Testing is running with the extension loaded.\n  test page:  http://localhost:${PORT}/\n  close the Chrome window (or press Ctrl+C) to stop.`);
  const stop = () => { proc.kill(); server?.kill(); };
  process.on('SIGINT', () => { stop(); process.exit(0); });
  proc.on('exit', () => { server?.kill(); process.exit(0); });
})().catch((e) => { console.error(e.message); process.exit(1); });
