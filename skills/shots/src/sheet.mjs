// Contact sheets with a cell map, rendered by the browser from an HTML grid. A sheet shows layout, never
// text size or contrast; a reviewer names a cell (`B2`) and the next agent opens only that shot.
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { launchBrowser, sizeName } from './browser.mjs';
import { rel } from './report.mjs';
import { EXIT, ShotsError } from './types.mjs';

/** @typedef {import('./types.mjs').FlagSpec} FlagSpec */
/** @typedef {import('./types.mjs').ShotRecord} ShotRecord */
/** @typedef {import('./types.mjs').SheetRecord} SheetRecord */

// Owns its flags; cli.mjs collects them.
/** @type {FlagSpec[]} */
export const flags = [];

/**
 * Sheet limits per image budget: Claude's high tier counts ceil(w/28) x ceil(h/28) tokens up to
 * 4,784, which 2576x1449 reaches; the standard tier stops at 1,568 tokens (1568x784). Gemini charges per image,
 * so its sheets carry fewer views instead of fewer pixels.
 */
export const BUDGETS = Object.freeze({
  claude: { width: 2576, height: 1449, views: 12 },
  'claude-std': { width: 1568, height: 784, views: 12 },
  gemini: { width: 2576, height: 1449, views: 6 },
});

const GAP = 4;
const LABEL = 22;

/** @param {number} i  0-based column */
const colName = (i) => (i < 26 ? String.fromCharCode(65 + i) : colName(Math.floor(i / 26) - 1) + colName(i % 26));

/**
 * Picks the column count that gives the largest cells inside the budget.
 * @param {number} n
 * @param {number} aspect   width / height of one view
 * @param {{ width: number, height: number }} max
 */
export function layout(n, aspect, max) {
  let best = { cols: 1, rows: n, cellW: 0, cellH: 0 };
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    const byWidth = (max.width - GAP * (cols + 1)) / cols;
    const byHeight = ((max.height - GAP * (rows + 1)) / rows - LABEL) * aspect;
    const cellW = Math.floor(Math.min(byWidth, byHeight));
    if (cellW > best.cellW) best = { cols, rows, cellW, cellH: Math.floor(cellW / aspect) };
  }
  return {
    ...best,
    width: best.cols * best.cellW + GAP * (best.cols + 1),
    height: best.rows * (best.cellH + LABEL) + GAP * (best.rows + 1),
  };
}

/**
 * Splits a group into chunks of at most `max`, as even as possible (9 views at 6 per sheet: 5 and 4).
 * @template T
 * @param {T[]} items
 * @param {number} max
 * @returns {T[][]}
 */
function chunks(items, max) {
  const count = Math.ceil(items.length / max);
  const size = Math.ceil(items.length / count);
  return Array.from({ length: count }, (_, i) => items.slice(i * size, (i + 1) * size));
}

/** @param {string} s */
const esc = (s) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * Groups shots by kind, theme and size, so every sheet holds views of one aspect ratio, and the page sheets and
 * state sheets of a theme sit next to each other.
 * @param {ShotRecord[]} shots
 * @returns {{ name: string, shots: ShotRecord[] }[]}
 */
export function groupShots(shots) {
  /** @type {Map<string, ShotRecord[]>} */
  const groups = new Map();
  for (const s of shots) {
    const key = [s.theme ?? s.kind, sizeName(s.size), s.kind === 'state' ? 'states' : ''].filter(Boolean).join('-');
    if (!groups.has(key)) groups.set(key, []);
    /** @type {ShotRecord[]} */ (groups.get(key)).push(s);
  }
  return [...groups].map(([name, list]) => ({ name, shots: list }));
}

/**
 * The cell text after its label: the shot name without the group's theme and size, e.g. `runs-empty`.
 * @param {ShotRecord} s
 */
function shortName(s) {
  const prefix = `${s.theme ?? s.kind}-${sizeName(s.size)}-`;
  return s.name.startsWith(prefix) ? s.name.slice(prefix.length) : s.name;
}

/**
 * Renders one sheet per group chunk into sheets/<name>.png.
 * @param {import('playwright-core').Browser} browser
 * @param {string} runDir
 * @param {ShotRecord[]} shots
 * @param {{ budget: 'claude'|'claude-std'|'gemini', name?: string, caption?: (s: ShotRecord) => string }} options
 *   `name` puts all shots on sheets with that name instead of grouping them; `caption` replaces the text after the
 *   cell label (frame sheets show `250 ms`)
 * @returns {Promise<SheetRecord[]>}
 */
export async function makeSheets(browser, runDir, shots, options) {
  const budget = BUDGETS[options.budget] ?? BUDGETS.claude;
  const usable = shots.filter((s) => s.file && existsSync(join(runDir, s.file)));
  if (!usable.length) return [];
  const sheetDir = join(runDir, 'sheets');
  await mkdir(sheetDir, { recursive: true });
  const groups = options.name ? [{ name: options.name, shots: usable }] : groupShots(usable);
  /** @type {SheetRecord[]} */
  const records = [];
  const context = await browser.newContext({ viewport: { width: budget.width, height: budget.height }, deviceScaleFactor: 1 });
  try {
    for (const group of groups) {
      const parts = chunks(group.shots, budget.views);
      for (const [p, part] of parts.entries()) {
        const name = parts.length > 1 ? `${group.name}-${p + 1}` : group.name;
        const aspect = Math.max(...part.map((s) => s.size.width / s.size.height));
        const L = layout(part.length, aspect, budget);
        /** @type {Record<string, string>} */
        const cells = {};
        const html = part.map((s, i) => {
          const label = `${colName(i % L.cols)}${Math.floor(i / L.cols) + 1}`;
          cells[label] = s.name;
          return `<figure><figcaption><b>${label}</b> ${esc(options.caption ? options.caption(s) : shortName(s))}${s.simulated ? ' (sim)' : ''}</figcaption>` +
            `<img src="../${esc(s.file)}" width="${L.cellW}" height="${L.cellH}"></figure>`;
        });
        const doc = `<!doctype html><meta charset="utf-8"><style>
          html,body{margin:0;background:#1d1d1d}
          main{display:grid;grid-template-columns:repeat(${L.cols},${L.cellW}px);gap:${GAP}px;padding:${GAP}px;width:max-content}
          figure{margin:0;background:#000}
          figcaption{height:${LABEL}px;line-height:${LABEL}px;padding:0 6px;font:15px/22px monospace;color:#fff;
            white-space:nowrap;overflow:hidden;text-overflow:ellipsis;width:${L.cellW - 12}px}
          b{color:#ffd54a}
          img{display:block;object-fit:contain;object-position:top left;background:#888}
        </style><main>${html.join('')}</main>`;
        const htmlFile = join(sheetDir, `.${name}.html`);
        await writeFile(htmlFile, doc);
        const page = await context.newPage();
        try {
          await page.setViewportSize({ width: L.width, height: L.height });
          await page.goto(pathToFileURL(htmlFile).href, { waitUntil: 'load' });
          await page.evaluate(() => Promise.all([...document.images].map((i) => i.decode().catch(() => undefined))));
          const file = `sheets/${name}.png`;
          await page.screenshot({ path: join(runDir, file), clip: { x: 0, y: 0, width: L.width, height: L.height } });
          records.push({ name, file, budget: options.budget, width: L.width, height: L.height, cells });
        } finally {
          await page.close();
          await rm(htmlFile, { force: true });
        }
      }
    }
  } finally {
    await context.close();
  }
  return records;
}

/**
 * `shots sheet <run>`: sheets for an existing run folder, written next to its shots; manifest.json gets the cell
 * maps.
 * @type {import('./types.mjs').CommandHandler}
 */
export async function sheetCommand(ctx) {
  const [run] = ctx.positionals;
  if (!run) throw new ShotsError('usage: shots sheet <run-dir>');
  const runDir = resolve(ctx.cwd, run);
  /** @type {import('./types.mjs').Report} */
  let report;
  /** @type {import('./types.mjs').Manifest} */
  let manifest;
  try {
    report = JSON.parse(await readFile(join(runDir, 'report.json'), 'utf8'));
    manifest = JSON.parse(await readFile(join(runDir, 'manifest.json'), 'utf8'));
  } catch {
    throw new ShotsError(`${runDir} is not a run folder (no report.json or manifest.json)`, EXIT.USAGE);
  }
  const browser = await launchBrowser();
  let sheets;
  try {
    sheets = await makeSheets(browser, runDir, report.shots, { budget: ctx.flags.budget ?? 'claude' });
  } finally {
    await browser.close();
  }
  manifest.sheets = { ...manifest.sheets, ...Object.fromEntries(sheets.map((s) => [s.name, s])) };
  await writeFile(join(runDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  ctx.log(`${sheets.length} sheets in ${rel(ctx.cwd, join(runDir, 'sheets'))}`);
  return {
    exitCode: EXIT.OK,
    shots: report.shots.length,
    failures: report.summary.failures,
    warnings: report.summary.warnings,
    changed: report.summary.changed,
    report: rel(ctx.cwd, join(runDir, 'report.md')),
    note: `${sheets.length} sheets`,
  };
}
