// Writes the diff fixtures: run folders a and b (one shot per diff case) and c, whose manifest has another Playwright
// version. Run from the folder of package.json: `node test/fixtures/diff/make.mjs --write`. The output
// is committed, so tests never depend on this script. Without --write it does nothing, because a bare `node --test`
// matches every .mjs under test/ and would rewrite the fixtures.
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PNG } from 'pngjs';

const DIR = import.meta.dirname;
const W = 40;
const H = 30;

/**
 * A page-like picture: grey background, a dark header bar (rows 0-7) and two blocks of "text".
 * @param {number} height
 * @param {(set: (x: number, y: number, rgb: number[]) => void) => void} [extra]
 */
function picture(height, extra) {
  const png = new PNG({ width: W, height });
  const set = (/** @type {number} */ x, /** @type {number} */ y, /** @type {number[]} */ rgb) => png.data.set([...rgb, 255], (y * W + x) * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < W; x++) set(x, y, y < 8 ? [40, 60, 90] : [240, 240, 240]);
  for (let y = 20; y < 24; y++) for (let x = 4; x < 36; x++) set(x, y, [90, 90, 90]);
  extra?.(set);
  return PNG.sync.write(png);
}

/** @param {number} x0 @param {number} y0 @param {number} w @param {number} h @param {number[]} rgb */
const rect = (x0, y0, w, h, rgb) => (/** @type {(x: number, y: number, rgb: number[]) => void} */ set) => {
  for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) set(x, y, rgb);
};

const header = { x: 0, y: 0, width: W, height: 8 };
const clock = { x: 2, y: 2, width: 6, height: 4 };
const rows = (/** @type {string} */ mark) => Array.from({ length: 40 }, (_, i) => `- listitem: row ${i + 1}${mark}`).join('\n') + '\n';

/** shot name -> picture and aria per run; absent means the shot is not in that run */
const SHOTS = {
  same: { a: picture(H), b: picture(H), aria: ['- button "Save"\n', '- button "Save"\n'] },
  changed: { a: picture(H), b: picture(H, rect(10, 12, 6, 4, [220, 30, 30])), aria: [rows(''), rows('!')] },
  resized: { a: picture(H), b: picture(36), aria: ['- button "Save"\n', '- button "Save all"\n'] },
  masked: { a: picture(H), b: picture(H, rect(2, 2, 6, 4, [250, 220, 0])), boxes: { '.clock': clock, header } },
  removed: { a: picture(H) },
  added: { b: picture(H) },
};

/** @param {string} run @param {string} host @param {string} playwright */
function manifest(run, host, playwright, names) {
  return {
    schema: 1,
    run,
    createdAt: '2026-11-27T12:00:00.000Z',
    command: 'run',
    argv: ['run'],
    options: {},
    project: { dir: '/fixture', commit: null, dirty: null },
    engine: { version: '0.0.0', commit: null },
    host: { name: host, os: 'Linux 6.8.0', platform: 'linux', arch: 'x64', release: '6.8.0', node: 'v22.0.0' },
    playwright: { version: playwright },
    browser: { name: 'chromium-headless-shell', build: '1248', version: '141.0.7390.37' },
    configHash: null,
    sheets: {},
    shots: names.map((name) => ({ name, file: `shots/${name}.png`, simulated: false })),
  };
}

/** @param {string} run @param {'a'|'b'} side @param {string} host @param {string} playwright */
async function writeRun(run, side, host, playwright) {
  const dir = join(DIR, run);
  await rm(dir, { recursive: true, force: true });
  await mkdir(join(dir, 'shots'), { recursive: true });
  await mkdir(join(dir, 'aria'), { recursive: true });
  const names = Object.keys(SHOTS).filter((n) => SHOTS[n][side]);
  const records = [];
  for (const name of names) {
    const s = SHOTS[name];
    await writeFile(join(dir, 'shots', `${name}.png`), s[side]);
    const aria = s.aria ? `aria/${name}.yml` : null;
    if (aria) await writeFile(join(dir, aria), s.aria[side === 'a' ? 0 : 1]);
    const height = name === 'resized' && side === 'b' ? 36 : H;
    records.push({
      name, file: `shots/${name}.png`, kind: 'page', page: name, theme: null, state: null,
      size: { width: W, height, dpr: 1 }, url: `file:///fixture/${name}.html`, scale: 'css', full: false, simulated: false,
      aria, measure: { results: [], axe: null, metrics: {}, boxes: s.boxes ?? {} }, diff: null,
      timings: { loadMs: 0, settleMs: 0, shotMs: 0 },
    });
  }
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest(run, host, playwright, names), null, 2) + '\n');
  const summary = { shots: names.length, failures: 0, warnings: 0, changed: null, axeIncomplete: 0 };
  const report = { schema: 1, run, command: 'run', summary, failures: [], shots: records, reviewSet: [], diff: null, stageMs: {} };
  await writeFile(join(dir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
}

if (!process.argv.includes('--write')) process.exit(0);
await writeRun('a', 'a', 'laptop', '1.64.0');
await writeRun('b', 'b', 'server', '1.64.0');
await writeRun('c', 'a', 'laptop', '1.65.1');
