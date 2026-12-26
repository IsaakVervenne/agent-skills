// `shots drawio`: draw.io diagrams exported by the real draw.io desktop app, headless, to a PNG next to the source
// (that PNG is what a Markdown file or a slide links to), plus a report from the diagram XML: fonts, the smallest
// text, overlapping shapes and text boxes, labelled arrows without a source or target, characters from --chars and,
// with --palette, colours outside the palette. drawio_check.py reads the XML; this file runs the export.
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { launchBrowser } from './browser.mjs';
import { findTool, fileSlug, parseChars, runPython, runTool } from './doc.mjs';
import { contactSheets, finishRun, imageSize, startRun, uniqueName } from './page.mjs';
import { rel } from './report.mjs';
import { expandGlobs } from './svg.mjs';
import { ShotsError } from './types.mjs';

/** @typedef {import('./types.mjs').FlagSpec} FlagSpec */
/** @typedef {import('./types.mjs').ShotRecord} ShotRecord */
/** @typedef {import('./types.mjs').CheckResult} CheckResult */

const DRAWIO = ['drawio'];
const COLOUR = /^(#[0-9a-f]{3,8}|none|default|inherit)$/i;

// Owns its flags; cli.mjs collects them. --chars comes from doc.mjs.
/** @type {FlagSpec[]} */
export const flags = [
  { name: 'scale', type: 'number', default: 2, placeholder: '<n>', commands: DRAWIO, description: 'PNG scale of the export' },
  { name: 'min-px', type: 'number', default: 12, placeholder: '<px>', commands: DRAWIO, description: 'smallest text size allowed, in diagram px (draw.io default 12)' },
  { name: 'font', type: 'string', placeholder: '<family>', commands: DRAWIO, description: 'the only font family allowed, e.g. Helvetica; without it the report lists the fonts' },
  {
    name: 'palette', type: 'list', placeholder: '<#rgb,...|file>', commands: DRAWIO,
    description: 'allowed colours; an entry that is not a colour is a file whose #rrggbb values are read',
  },
];

/**
 * The --palette list as lower-case colours. Entries that are not colours are files (a JSON list, a CSS file, one
 * colour per line): every #hex value in them counts.
 * @param {string[]|undefined} list
 * @param {string} cwd
 * @returns {Promise<string[]|null>}  null without --palette
 */
export async function parsePalette(list, cwd) {
  if (!list?.length) return null;
  /** @type {Set<string>} */
  const out = new Set();
  for (const entry of list) {
    if (COLOUR.test(entry)) {
      out.add(entry.toLowerCase());
      continue;
    }
    let text;
    try {
      text = await readFile(resolve(cwd, entry), 'utf8');
    } catch {
      throw new ShotsError(`--palette ${entry} is neither a colour (#rrggbb) nor a readable file`);
    }
    const found = text.match(/#[0-9a-f]{3,8}\b/gi) ?? [];
    if (!found.length) throw new ShotsError(`--palette file ${entry} holds no #rrggbb colours`);
    found.forEach((c) => out.add(c.toLowerCase()));
  }
  return [...out];
}

/**
 * Exports page 1 of a diagram to PNG with draw.io desktop.
 * @param {string} file
 * @param {string} png
 * @param {number} scale
 */
async function exportPng(file, png, scale) {
  const drawio = findTool('drawio', 'SHOTS_DRAWIO');
  const r = await runTool(drawio, ['-x', '-f', 'png', '-s', String(scale), '-o', png, file], {
    timeoutMs: 120_000, what: 'draw.io desktop', hint: 'install it (https://github.com/jgraph/drawio-desktop) or set SHOTS_DRAWIO to its program',
  });
  if (r.timedOut) throw new Error('draw.io took longer than 120 s');
  /** @type {Buffer|null} */
  let buf = null;
  try {
    buf = await readFile(png);
  } catch {}
  // Electron logs D-Bus errors on a host without a session bus; only a missing PNG counts.
  if (r.code !== 0 || !buf) throw new Error(`draw.io wrote no PNG (exit ${r.code}): ${r.stderr.trim().split('\n').slice(-1)[0] ?? ''}`);
  return imageSize(buf);
}

/**
 * `shots drawio <file|glob>...`: <name>.png next to each <name>.drawio, a copy in the run for the sheet, and the
 * checks. The run folder lists the PNGs in outputs.txt, because they are the only files written outside it.
 * @type {import('./types.mjs').CommandHandler}
 */
export async function drawioCommand(ctx) {
  const f = ctx.flags;
  if (!ctx.positionals.length) throw new ShotsError('shots drawio needs at least one .drawio file, folder or glob');
  if (!(f.scale > 0 && f.scale <= 10)) throw new ShotsError('--scale must be between 0 and 10');
  if (!(f.minPx >= 0)) throw new ShotsError('--min-px must be a number of px');
  const chars = parseChars(f.chars);
  const palette = await parsePalette(f.palette, ctx.cwd);
  const files = await expandGlobs(ctx.positionals, ctx.cwd, { exts: ['.drawio'], what: '.drawio' });
  for (const file of files) {
    if (extname(file).toLowerCase() !== '.drawio') throw new ShotsError(`${file}: shots drawio takes .drawio files`);
  }
  const run = await startRun(ctx);
  await mkdir(join(run.dir, 'shots'), { recursive: true });
  /** @type {ShotRecord[]} */
  const shots = [];
  /** @type {string[]} */
  const notes = ['Files:'];
  /** @type {string[]} */
  const outputs = [];
  const slugs = new Set();
  const stageMs = { export: 0, measure: 0 };
  for (const file of files) {
    const slug = uniqueName(slugs, fileSlug(file, ctx.cwd));
    const png = join(dirname(file), `${basename(file, extname(file))}.png`);
    const shown = rel(ctx.cwd, file);
    /** @type {CheckResult[]} */
    const results = [];
    /** @type {Record<string, number>} */
    const metrics = {};
    /** @type {ShotRecord} */
    const rec = {
      name: slug, file: '', kind: 'drawio', page: slug, theme: null, state: null, size: { width: 0, height: 0, dpr: f.scale },
      url: pathToFileURL(file).href, scale: 'device', full: false, simulated: false, aria: null,
      measure: { results, axe: null, metrics, boxes: {} }, timings: { loadMs: 0, settleMs: 0, shotMs: 0 },
    };
    shots.push(rec);
    const parts = [];
    try {
      const t = Date.now();
      ctx.log(`drawio ${shown}: checks`);
      const data = await runPython('drawio_check.py', [
        file, '--min-px', String(f.minPx), '--chars', JSON.stringify(chars),
        ...(f.font ? ['--font', f.font] : []), ...(palette ? ['--palette', JSON.stringify(palette)] : []),
      ]);
      stageMs.measure += Date.now() - t;
      results.push(...data.results);
      metrics.cells = data.cells;
      metrics.pages = data.pages.length;
      if (data.minFontPx !== null) metrics.minFontPx = data.minFontPx;
      const fonts = Object.entries(data.fonts).sort((a, b) => /** @type {number} */ (b[1]) - /** @type {number} */ (a[1])).map(([n, c]) => `${n} (${c})`);
      parts.push(`fonts ${fonts.join(', ') || 'none'}`, `smallest text ${data.minFontPx ?? '-'} px`);
      if (data.pages.length > 1) parts.push(`${data.pages.length} pages, only page 1 ("${data.pages[0]}") is exported; all pages are checked`);
    } catch (err) {
      if (err instanceof ShotsError) throw err;
      results.push({ check: 'load', level: 'error', selector: null, value: null, message: `diagram XML: ${String(/** @type {Error} */ (err)?.message ?? err).split('\n')[0]}` });
    }
    try {
      const t = Date.now();
      ctx.log(`drawio ${shown}: export to ${rel(ctx.cwd, png)}`);
      const size = await exportPng(file, png, f.scale);
      stageMs.export += Date.now() - t;
      rec.file = `shots/${slug}.png`;
      rec.size = { width: size.width, height: size.height, dpr: f.scale };
      await copyFile(png, join(run.dir, rec.file));
      outputs.push(png);
      parts.unshift(`PNG ${rel(ctx.cwd, png)} (${size.width}x${size.height})`);
    } catch (err) {
      if (err instanceof ShotsError) throw err;
      results.push({ check: 'load', level: 'error', selector: null, value: null, message: String(/** @type {Error} */ (err)?.message ?? err).split('\n')[0] });
      parts.unshift('no PNG');
    }
    notes.push(`- ${shown}: ${parts.join('; ')}`);
  }
  notes.push(
    `Checks: text below ${f.minPx} px${f.font ? `, fonts other than ${f.font}` : ''}${palette ? `, colours outside the ${palette.length}-colour palette (warn)` : ''}, ` +
      `overlapping shapes and labelled arrows without an end (warn), ${chars.length} characters from --chars.`,
  );
  await writeFile(join(run.dir, 'outputs.txt'), outputs.map((p) => `${p}\n`).join(''));
  const browser = await launchBrowser();
  try {
    const t = Date.now();
    const ok = shots.filter((s) => s.file);
    const sheets = ok.length > 1 ? await contactSheets(browser, run.dir, ok, { budget: f.budget, name: 'drawio', caption: (s) => s.page }) : [];
    stageMs.sheets = Date.now() - t;
    return await finishRun(ctx, run, { browser, shots, sheets, stageMs, notes, unit: 'files' });
  } finally {
    await browser.close();
  }
}
