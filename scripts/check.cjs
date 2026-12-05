// `make check`: manifest is valid JSON, everything it (and the HTML pages) reference exists, every JS file parses.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const problems = [];
const exists = (rel, why) => { if (!fs.existsSync(path.join(ROOT, rel))) problems.push(`${rel} is missing (${why})`); };

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
if (manifest.manifest_version !== 3) problems.push('manifest_version must be 3');
exists(manifest.background?.service_worker, 'background.service_worker');
for (const cs of manifest.content_scripts || []) for (const f of cs.js || []) exists(f, 'content script');
exists(manifest.action?.default_popup, 'action.default_popup');
for (const f of Object.values({ ...manifest.icons, ...manifest.action?.default_icon })) exists(f, 'icon');

// Scripts registered at run time (capture, see background.js) and the libraries they load must be plain classic
// scripts: a stray import/export would only fail inside web pages, never in `node --check`.
const vm = require('vm');
const CLASSIC = ['capture-hook.js', 'capture-relay.js', 'lib/fmp4.js', 'lib/capture.js'];
for (const rel of CLASSIC) {
  exists(rel, 'registered content script / its library');
  if (!fs.existsSync(path.join(ROOT, rel))) continue;
  try { new vm.Script(fs.readFileSync(path.join(ROOT, rel), 'utf8'), { filename: rel }); }
  catch (e) { problems.push(`${rel} must be a classic script (no import/export): ${e.message}`); }
}

const pages = [manifest.action?.default_popup, 'offscreen.html'].filter(Boolean);
for (const page of pages) {
  const html = fs.readFileSync(path.join(ROOT, page), 'utf8');
  for (const m of html.matchAll(/(?:src|href)="([^"#?]+)"/g)) if (!/^(https?:|data:|chrome)/.test(m[1])) exists(m[1], `referenced by ${page}`);
}

const files = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!['node_modules', 'test', 'dist', '.git', '.dev-profile'].includes(e.name)) walk(p); }
    else if (/\.(js|mjs|cjs)$/.test(e.name) && !e.name.endsWith('.min.js')) files.push(p);
  }
})(ROOT);
for (const f of files) {
  try { execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' }); }
  catch (e) { problems.push(`${path.relative(ROOT, f)}: ${String(e.stderr).split('\n').find((l) => /Error/.test(l)) || 'syntax error'}`); }
}
for (const f of fs.readdirSync(path.join(ROOT, 'test', 'e2e'))) {
  if (/\.cjs$/.test(f)) try { execFileSync(process.execPath, ['--check', path.join(ROOT, 'test', 'e2e', f)], { stdio: 'pipe' }); } catch { problems.push(`test/e2e/${f}: syntax error`); }
}

if (problems.length) { console.error('✖ check failed:\n  ' + problems.join('\n  ')); process.exit(1); }
console.log(`✔ manifest ${manifest.version} ok, ${files.length} source files parse`);
