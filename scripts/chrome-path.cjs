// Finds the Chrome binary used for the browser tests and `make dev`.
//   CHROME_BIN=/path/to/chrome   overrides everything (must be Chrome/Chromium that still honours --load-extension,
//                                 i.e. Chrome for Testing or Chromium – branded Chrome 137+ ignores the flag)
//   otherwise                    the Chrome for Testing build that `make chrome` installs through playwright-core
// As a script: prints the path and exits 0 when the binary exists, 1 otherwise.
const fs = require('fs');

function chromePath() {
  if (process.env.CHROME_BIN) {
    if (!fs.existsSync(process.env.CHROME_BIN)) throw new Error(`CHROME_BIN does not exist: ${process.env.CHROME_BIN}`);
    return process.env.CHROME_BIN;
  }
  let p;
  try {
    p = require('playwright-core').chromium.executablePath();
  } catch {
    throw new Error('playwright-core is not installed. Run `make setup`.');
  }
  if (!p || !fs.existsSync(p)) throw new Error('Chrome for Testing is not installed. Run `make chrome`.');
  return p;
}

module.exports = { chromePath };

if (require.main === module) {
  try {
    console.log(chromePath());
  } catch (e) {
    if (!process.argv.includes('--quiet')) console.error(e.message);
    process.exit(1);
  }
}
