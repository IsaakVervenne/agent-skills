#!/usr/bin/env node
// Entry point of an installed copy. `setup` installs the pinned npm packages next to this file and the browser that
// playwright-core expects; every other command goes to src/cli.mjs. This file imports only Node's own modules, so it
// can say what is missing before anything is installed.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = dirname(fileURLToPath(import.meta.url));
const SELF = `node "${join(DIR, 'shots.mjs')}"`;
const PLAYWRIGHT = join(DIR, 'node_modules', 'playwright-core', 'cli.js');

/** The packages of package.json that are absent or have another version. */
function missingPackages() {
  const { dependencies } = JSON.parse(readFileSync(join(DIR, 'package.json'), 'utf8'));
  return Object.entries(dependencies).filter(([name, version]) => {
    try {
      return JSON.parse(readFileSync(join(DIR, 'node_modules', name, 'package.json'), 'utf8')).version !== version;
    } catch {
      return true;
    }
  }).map(([name]) => name);
}

/** @param {string} message @returns {never} */
function fail(message) {
  process.stderr.write(`shots: ${message}\n`);
  process.stdout.write(`shots: error: ${message}\n`);
  process.exit(2);
}

/** @param {string} what @param {import('node:child_process').SpawnSyncReturns<Buffer>} r */
function check(what, r) {
  if (r.status !== 0) fail(`setup: ${what} failed (${r.error?.message ?? `exit ${r.status}`})`);
}

async function setup() {
  if (missingPackages().length) {
    // npm is a .cmd file on Windows, which only starts through a shell. The command holds no input.
    check('npm ci', spawnSync('npm ci --omit=dev --ignore-scripts --no-audit --no-fund', { cwd: DIR, shell: true, stdio: ['ignore', 2, 2] }));
  }
  check('the browser download', spawnSync(process.execPath, [PLAYWRIGHT, 'install', 'chromium-headless-shell'], { cwd: DIR, stdio: ['ignore', 2, 2] }));
  const { chromium } = createRequire(import.meta.url)('playwright-core');
  try {
    const browser = await chromium.launch();
    process.stdout.write(`shots: ready, chromium-headless-shell ${browser.version()}\n`);
    await browser.close();
  } catch (err) {
    // Playwright's message repeats the whole browser log; the lines the browser wrote itself hold the cause.
    const lines = String(err).split('\n');
    const own = lines.filter((l) => /^\s*\[pid=\d+\]\[err\]/.test(l));
    process.stderr.write(`${(own.length ? own : lines).slice(0, 5).join('\n')}\n`);
    const libs = process.platform === 'linux' ? `; on Linux it may lack system libraries: sudo "${process.execPath}" "${PLAYWRIGHT}" install-deps chromium-headless-shell` : '';
    fail(`setup: the browser is installed but does not start${libs}`);
  }
}

if (Number(process.versions.node.split('.')[0]) < 22) fail(`needs Node 22 or later, this is ${process.version}`);
if (process.argv[2] === 'setup') await setup();
else {
  const missing = missingPackages();
  if (missing.length) fail(`not set up yet (${missing.join(', ')} missing); run: ${SELF} setup`);
  await import('./src/cli.mjs');
}
