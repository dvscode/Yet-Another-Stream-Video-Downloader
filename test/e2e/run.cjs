// Runs the browser tests one after another against a local test server.
//   node test/e2e/run.cjs            the local suite
//   node test/e2e/run.cjs --net      only the tests that fetch real streams from the internet
//   node test/e2e/run.cjs dash look  only the named tests (file name without .test.cjs)
const { spawn, spawnSync } = require('child_process');
const net = require('net');
const path = require('path');
const { PORT } = require('./harness.cjs');

const LOCAL = ['downloads', 'edge-cases', 'dash', 'not-video', 'capture', 'look'];
const NETWORK = ['net'];
const args = process.argv.slice(2);
const names = args.filter((a) => !a.startsWith('--'));
const suite = names.length ? names : args.includes('--net') ? NETWORK : LOCAL;

const portOpen = () => new Promise((resolve) => {
  const s = net.connect(PORT, '127.0.0.1').once('connect', () => { s.destroy(); resolve(true); }).once('error', () => resolve(false));
});

(async () => {
  if (await portOpen()) { console.error(`port ${PORT} is already in use (a leftover test server?) – stop it and retry`); process.exit(1); }
  const server = spawn(process.execPath, [path.join(__dirname, 'server.cjs')], { stdio: 'ignore' });
  for (let i = 0; i < 50 && !(await portOpen()); i++) await new Promise((r) => setTimeout(r, 100));
  const results = [];
  try {
    for (const name of suite) {
      console.log(`\n━━ ${name} ${'━'.repeat(Math.max(0, 60 - name.length))}`);
      const t0 = Date.now();
      const r = spawnSync(process.execPath, [path.join(__dirname, `${name}.test.cjs`)], { stdio: 'inherit' });
      results.push([name, r.status === 0, ((Date.now() - t0) / 1000).toFixed(0)]);
    }
  } finally { server.kill(); }
  console.log('\n━━ summary ' + '━'.repeat(51));
  for (const [name, ok, s] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(14)} ${s}s`);
  process.exit(results.every(([, ok]) => ok) ? 0 : 1);
})();
