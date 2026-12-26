// `shots page`: one or more pages with ad-hoc flags modelled on shot-scraper.
// applyActions also runs the actions of the states in shots.config.mjs.
//
// The second half of this file holds thin run helpers that frames.mjs and svg.mjs share, on top of report.mjs and
// sheet.mjs.
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_SIZE, launchBrowser, newShotContext, parseSize, screenshotOptions, settle, sizeName } from './browser.mjs';
import * as measureMod from './measure.mjs';
import { baseManifest, buildReport, prepareRunDir, rel, writeReport } from './report.mjs';
import { makeSheets } from './sheet.mjs';
import { EXIT, ShotsError } from './types.mjs';

/** @typedef {import('playwright-core').Page} Page */
/** @typedef {import('playwright-core').Browser} Browser */
/** @typedef {import('./types.mjs').FlagSpec} FlagSpec */
/** @typedef {import('./types.mjs').Action} Action */
/** @typedef {import('./types.mjs').ShotRecord} ShotRecord */
/** @typedef {import('./types.mjs').SheetRecord} SheetRecord */
/** @typedef {import('./types.mjs').CheckResult} CheckResult */
/** @typedef {import('./types.mjs').CommandContext} CommandContext */
/** @typedef {import('./types.mjs').RunOutcome} RunOutcome */

const PAGE = ['page'];

// Owns its flags; cli.mjs collects them. --full is a shared flag.
/** @type {FlagSpec[]} */
export const flags = [
  { name: 'wait-for', type: 'string', multiple: true, placeholder: '<sel>', commands: ['page', 'frames'], description: 'wait until this selector is visible' },
  { name: 'wait-for-fn', type: 'string', multiple: true, placeholder: '<js>', commands: ['page', 'frames'], description: 'wait until this JS expression is truthy' },
  { name: 'click', type: 'string', multiple: true, placeholder: '<sel>', commands: PAGE, description: 'click an element' },
  { name: 'press', type: 'string', multiple: true, placeholder: '<keys>', commands: PAGE, description: 'press keys, e.g. Tab or Control+K' },
  { name: 'hover', type: 'string', multiple: true, placeholder: '<sel>', commands: PAGE, description: 'hover an element' },
  { name: 'fill', type: 'string', multiple: true, placeholder: '<sel>=<text>', commands: PAGE, description: 'fill a field' },
  { name: 'eval', type: 'string', multiple: true, placeholder: '<js>', commands: PAGE, description: 'run JavaScript in the page' },
  { name: 'selector', type: 'string', placeholder: '<sel>', commands: PAGE, description: 'shoot only this element' },
];

/**
 * Runs actions in order. `press` goes through the keyboard because :focus-visible does not apply after a scripted
 * focus().
 * @param {Page} page
 * @param {Action[]} actions
 * @param {{ timeout?: number }} [options]
 * @returns {Promise<void>}
 */
export async function applyActions(page, actions, { timeout = 10_000 } = {}) {
  for (const a of actions) {
    if ('fill' in a) await page.locator(a.fill).first().fill(a.text, { timeout });
    else if ('click' in a) await page.locator(a.click).first().click({ timeout });
    else if ('press' in a) await page.keyboard.press(a.press);
    else if ('hover' in a) await page.locator(a.hover).first().hover({ timeout });
    else if ('eval' in a) await page.evaluate(a.eval);
    else if ('waitFor' in a) await page.locator(a.waitFor).first().waitFor({ state: 'visible', timeout });
    else if ('waitForFn' in a) await page.waitForFunction(a.waitForFn, undefined, { timeout });
    else throw new ShotsError(`unknown action ${JSON.stringify(a)}`);
  }
}

const ACTION_FLAGS = new Set(['click', 'press', 'hover', 'fill', 'eval', 'wait-for', 'wait-for-fn']);

/**
 * Splits `<sel>=<text>` at the first `=` outside brackets and quotes, so `input[name=q]=hello` works.
 * @param {string} spec
 * @returns {{ fill: string, text: string }}
 */
export function parseFill(spec) {
  let depth = 0;
  /** @type {string|null} */
  let quote = null;
  for (let i = 0; i < spec.length; i++) {
    const c = spec[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '[' || c === '(') depth++;
    else if (c === ']' || c === ')') depth--;
    else if (c === '=' && depth === 0 && i > 0) return { fill: spec.slice(0, i), text: spec.slice(i + 1) };
  }
  throw new ShotsError(`--fill needs <selector>=<text>, got "${spec}"`);
}

/**
 * The action flags in the order they were typed. parseArgs groups values per flag, so the order across flags is
 * read from the raw arguments.
 * @param {string[]} argv
 * @returns {Action[]}
 */
export function actionsFromArgv(argv) {
  /** @type {Action[]} */
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '--') break;
    const m = /^--([a-z-]+)(?:=([\s\S]*))?$/.exec(tok);
    if (!m || !ACTION_FLAGS.has(m[1])) continue;
    const value = m[2] ?? argv[++i];
    if (value === undefined) break;
    if (m[1] === 'click') out.push({ click: value });
    else if (m[1] === 'press') out.push({ press: value });
    else if (m[1] === 'hover') out.push({ hover: value });
    else if (m[1] === 'eval') out.push({ eval: value });
    else if (m[1] === 'wait-for') out.push({ waitFor: value });
    else if (m[1] === 'wait-for-fn') out.push({ waitForFn: value });
    else out.push(parseFill(value));
  }
  return out;
}

/**
 * A URL as given, or a local file (with an optional `?query` or `#hash`) as a file:// URL.
 * @param {string} arg
 * @param {string} cwd
 * @returns {string}
 */
export function toUrl(arg, cwd) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(arg) && !/^[a-z]:[\\/]/i.test(arg)) return arg;
  const cut = arg.search(/[?#]/);
  const path = resolve(cwd, cut < 0 ? arg : arg.slice(0, cut));
  if (!existsSync(path)) throw new ShotsError(`no such file: ${path}`);
  return pathToFileURL(path).href + (cut < 0 ? '' : arg.slice(cut));
}

/**
 * A short file-name-safe name for a URL: the file stem or host and path, plus query and hash.
 * @param {string} url
 * @returns {string}
 */
export function slugFor(url) {
  let base = url;
  try {
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname);
    base = u.protocol === 'file:' ? basename(path, extname(path)) : `${u.host}${path}`;
    base += `${u.search}${u.hash}`;
  } catch {}
  const slug = base.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/\.(?=-|$)/g, '').replace(/^-+|-+$/g, '');
  return slug.slice(0, 80) || 'page';
}

/**
 * Without a config, a theme is a colour scheme.
 * @param {string} theme
 * @returns {'light'|'dark'}
 */
export function themeScheme(theme) {
  if (theme === 'light' || theme === 'dark') return theme;
  throw new ShotsError(`theme "${theme}" needs a shots.config.mjs; without one use light or dark`);
}

/** @param {Record<string, any>} f */
export function sizesFrom(f) {
  return f.size?.length ? f.size.map(parseSize) : [DEFAULT_SIZE];
}

/** @param {Record<string, any>} f */
export function themesFrom(f) {
  const themes = f.theme?.length ? f.theme : ['light'];
  themes.forEach(themeScheme);
  return themes;
}

/**
 * A name that is not in `used` yet; adds it.
 * @param {Set<string>} used
 * @param {string} name
 */
export function uniqueName(used, name) {
  let out = name;
  for (let i = 2; used.has(out); i++) out = `${name}-${i}`;
  used.add(out);
  return out;
}

/** @param {Page} page */
function scrollTiles(page) {
  return page.evaluate(() => ({ total: document.scrollingElement?.scrollHeight ?? 0, view: window.innerHeight }));
}

/** @param {Page} page */
function twoFrames(page) {
  return page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(undefined)))));
}

/**
 * Loads one URL in a fresh context, runs the actions, measures and shoots it.
 * @param {Browser} browser
 * @param {{ url: string, name: string, slug: string, theme: string, size: import('./types.mjs').Size, runDir: string,
 *   actions: Action[], flags: Record<string, any> }} spec
 * @returns {Promise<ShotRecord>}
 */
async function shootPage(browser, spec) {
  const { flags: f } = spec;
  const ext = f.format === 'jpeg' ? 'jpg' : 'png';
  const file = `shots/${spec.name}.${ext}`;
  /** @type {ShotRecord} */
  const rec = {
    name: spec.name, file, kind: 'page', page: spec.slug, theme: spec.theme, state: null, size: spec.size, url: spec.url,
    scale: f.devicePixels ? 'device' : 'css', full: !!f.full, simulated: false, aria: null, measure: null,
    timings: { loadMs: 0, settleMs: 0, shotMs: 0 },
  };
  const context = await newShotContext(browser, { size: spec.size, colorScheme: themeScheme(spec.theme) });
  const checkOptions = { axe: f.axe };
  try {
    const page = await context.newPage();
    const watch = measureMod.watchPage(page, checkOptions);
    /** @type {CheckResult[]} */
    const own = [];
    try {
      let t = Date.now();
      // A new context per URL is a fresh load even when two URLs differ only in their hash.
      await page.goto(spec.url, { waitUntil: 'load', timeout: 30_000 });
      rec.timings.loadMs = Date.now() - t;
      t = Date.now();
      const first = await settle(page, null);
      await applyActions(page, spec.actions);
      const second = spec.actions.length ? await settle(page, null) : { warnings: [] };
      rec.timings.settleMs = Date.now() - t;
      for (const w of new Set([...first.warnings, ...second.warnings])) {
        own.push({ check: 'settle', level: 'warn', selector: null, value: null, message: w });
      }
      const m = await measureMod.measure(page, checkOptions);
      t = Date.now();
      await mkdir(join(spec.runDir, 'shots'), { recursive: true });
      const opts = screenshotOptions(page, { devicePixels: f.devicePixels, type: f.format });
      if (f.selector) {
        const { fullPage, clip, ...elementOpts } = opts;
        void fullPage;
        void clip;
        await page.locator(f.selector).first().screenshot({ ...elementOpts, path: join(spec.runDir, file), timeout: 10_000 });
      } else if (f.full) {
        const { total, view } = await scrollTiles(page);
        const count = Math.max(1, Math.ceil(total / view));
        rec.tiles = [];
        for (let i = 0; i < count; i++) {
          await page.evaluate((y) => window.scrollTo(0, y), Math.max(0, Math.min(i * view, total - view)));
          await twoFrames(page);
          const tile = i === 0 ? file : `shots/${spec.name}-tile${i + 1}.${ext}`;
          await page.screenshot({ ...opts, path: join(spec.runDir, tile) });
          if (i) rec.tiles.push(tile);
        }
      } else {
        await page.screenshot({ ...opts, path: join(spec.runDir, file) });
      }
      rec.timings.shotMs = Date.now() - t;
      rec.measure = { ...m, results: [...m.results, ...own, ...watch.results()] };
    } catch (err) {
      const msg = String(/** @type {Error} */ (err)?.message ?? err).split('\n')[0];
      rec.measure = { results: [...own, ...watch.results(), { check: 'load', level: 'error', selector: null, value: null, message: msg }], axe: null, metrics: {}, boxes: {} };
    } finally {
      watch.dispose();
    }
  } finally {
    await context.close();
  }
  return rec;
}

/**
 * `shots page <url|file.html>...`: every URL is a fresh page load, also when only the hash differs.
 * @type {import('./types.mjs').CommandHandler}
 */
export async function pageCommand(ctx) {
  if (!ctx.positionals.length) throw new ShotsError('shots page needs at least one URL or file');
  const urls = ctx.positionals.map((a) => toUrl(a, ctx.cwd));
  const sizes = sizesFrom(ctx.flags);
  const themes = themesFrom(ctx.flags);
  const actions = actionsFromArgv(ctx.argv);
  const run = await startRun(ctx);
  const browser = await launchBrowser();
  try {
    /** @type {ShotRecord[]} */
    const shots = [];
    const used = new Set();
    const slugs = new Set();
    const t = Date.now();
    for (const url of urls) {
      const slug = uniqueName(slugs, slugFor(url));
      for (const theme of themes) {
        for (const size of sizes) {
          const name = uniqueName(used, `${theme}-${sizeName(size)}-${slug}`);
          ctx.log(`page ${name}`);
          shots.push(await shootPage(browser, { url, name, slug, theme, size, runDir: run.dir, actions, flags: ctx.flags }));
        }
      }
    }
    const stageMs = { capture: Date.now() - t };
    const ok = shots.filter((s) => s.measure?.results.every((r) => r.check !== 'load'));
    const sheets = ok.length > 1 ? await contactSheets(browser, run.dir, ok, { budget: ctx.flags.budget, name: 'pages' }) : [];
    return await finishRun(ctx, run, { browser, shots, sheets, stageMs });
  } finally {
    await browser.close();
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Run helpers shared by page, frames and svg.

/**
 * @param {CommandContext} ctx
 * @returns {Promise<{ run: string, dir: string }>}
 */
export async function startRun(ctx) {
  return prepareRunDir(resolve(ctx.cwd, ctx.flags.out ?? '.shots'), ctx.flags.label);
}

/**
 * Writes report.md, report.json and manifest.json and returns the outcome for cli.mjs.
 * @param {CommandContext} ctx
 * @param {{ run: string, dir: string }} run
 * @param {{ browser?: Browser, shots: ShotRecord[], sheets: SheetRecord[], stageMs?: Record<string, number>,
 *   reviewSet?: string[], notes?: string[], unit?: string, count?: number, extra?: string[] }} data
 *   `notes` are lines for report.md (doc and drawio: pages, fonts, output files). `count` and `unit` replace
 *   "<shots> shots" in the report header and the summary line (doc: `24 pages`); `extra` adds summary parts.
 * @returns {Promise<RunOutcome>}
 */
export async function finishRun(ctx, run, { browser, shots, sheets, stageMs = {}, reviewSet = [], notes = [], unit, count, extra }) {
  const report = buildReport(run.run, ctx.command, shots, { reviewSet, stageMs, notes, unit, count });
  const manifest = baseManifest(ctx, run.run, browser);
  manifest.sheets = Object.fromEntries(sheets.map((s) => [s.name, s]));
  manifest.shots = shots.map((s) => ({ name: s.name, file: s.file, simulated: s.simulated }));
  const paths = await writeReport(run.dir, report, manifest);
  const sheetNote = sheets.length ? `, sheet ${sheets.map((s) => s.file).join(' ')}` : '';
  ctx.log(`run ${rel(ctx.cwd, run.dir)}${sheetNote}`);
  const { failures, warnings } = report.summary;
  return { exitCode: failures ? EXIT.CHECK_FAILED : EXIT.OK, shots: count ?? shots.length, failures, warnings, changed: null, report: rel(ctx.cwd, paths.md), unit, extra };
}

/**
 * Width and height of a PNG or JPEG from its header, without an image library.
 * @param {Buffer} buf
 * @returns {{ width: number, height: number }}
 */
export function imageSize(buf) {
  if (buf.readUInt32BE(0) === 0x89504e47) return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  for (let i = 2; i < buf.length - 9; ) {
    if (buf[i] !== 0xff) break;
    const marker = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xc3) return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
    i += 2 + len;
  }
  throw new Error('not a PNG or JPEG');
}

/**
 * All shots on sheets named `options.name`, through sheet.mjs. The aspect comes from the image files, because an
 * SVG or a --selector shot does not have the viewport's shape. Cells show the whole shot name unless a caption is
 * given, because one sheet can hold several themes and sizes.
 * @param {Browser} browser
 * @param {string} runDir
 * @param {ShotRecord[]} shots
 * @param {{ budget?: 'claude'|'claude-std'|'gemini', name: string, caption?: (s: ShotRecord) => string }} options
 * @returns {Promise<SheetRecord[]>}
 */
export async function contactSheets(browser, runDir, shots, options) {
  const sized = await Promise.all(
    shots
      .filter((s) => s.file && existsSync(join(runDir, s.file)))
      .map(async (s) => ({ ...s, size: { ...s.size, ...imageSize(await readFile(join(runDir, s.file))) } })),
  );
  return makeSheets(browser, runDir, sized, { budget: options.budget ?? 'claude', name: options.name, caption: options.caption ?? ((s) => s.name) });
}

/**
 * Writes a buffer under the run folder, creating its subfolder.
 * @param {string} runDir
 * @param {string} file
 * @param {Buffer} buf
 */
export async function writeRunFile(runDir, file, buf) {
  const path = join(runDir, file);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, buf);
}
