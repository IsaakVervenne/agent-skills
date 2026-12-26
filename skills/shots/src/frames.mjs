// Animation frames. seekFrames has no CLI coupling on purpose, so another capture script can import it
// together with prepareFrames and settleFrames.
//
// Determinism: the page clock is installed and paused before the page loads, and the app mounts while shots advances
// that clock in fixed 16 ms steps until the page is ready. Pausing only after the ready check is simpler, but then the fake
// time at the pause depends on how long loading took in real time, and a canvas or rAF loop would sit at a different
// phase in every run. CSS and Web Animations are seeked separately, because the page clock does not drive them.
import { DEFAULTS, launchBrowser, newShotContext, screenshotOptions, sizeName } from './browser.mjs';
import * as measureMod from './measure.mjs';
import { contactSheets, finishRun, sizesFrom, slugFor, startRun, themeScheme, themesFrom, toUrl, writeRunFile } from './page.mjs';
import { ShotsError } from './types.mjs';

/** @typedef {import('playwright-core').Page} Page */
/** @typedef {import('./types.mjs').FlagSpec} FlagSpec */
/** @typedef {import('./types.mjs').ShotRecord} ShotRecord */

const FRAMES = ['frames'];
const MAX_FRAMES = 240;
const TICK_MS = 16;

// Owns its flags; cli.mjs collects them. --wait-for and --wait-for-fn come from page.mjs.
/** @type {FlagSpec[]} */
export const flags = [
  { name: 'at', type: 'list', placeholder: '<t,...>', commands: FRAMES, description: 'frame times, e.g. 0,250ms,1s,2.5s (plain numbers are ms)' },
  { name: 'fps', type: 'number', placeholder: '<n>', commands: FRAMES, description: 'frames per second, with --duration' },
  { name: 'duration', type: 'string', placeholder: '<t>', commands: FRAMES, description: 'length of the --fps series, e.g. 3s; the end is included' },
  { name: 'seed', type: 'number', placeholder: '<n>', commands: FRAMES, description: 'replace Math.random with a seeded generator' },
  { name: 'seek-hook', type: 'string', default: '__shotsSeek', placeholder: '<name>', commands: FRAMES, description: 'window function that seeks the page to a time in ms' },
];

/**
 * @param {string} text   `250ms`, `1s`, `1.5s` or a plain number of ms
 * @returns {number}
 */
export function parseDuration(text) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s)?\s*$/.exec(String(text));
  if (!m) throw new ShotsError(`bad time "${text}", expected e.g. 250ms, 1s or 1500`);
  return Math.round(Number(m[1]) * (m[2] === 's' ? 1000 : 1));
}

/**
 * Turns --at, or --fps with --duration, into sorted, unique frame times in ms.
 * @param {{ at?: string[], fps?: number, duration?: string }} options
 * @returns {number[]}
 */
export function frameTimes(options) {
  /** @type {number[]} */
  let times = [];
  if (options.at?.length) times = options.at.map(parseDuration);
  else if (options.fps !== undefined || options.duration !== undefined) {
    if (!(options.fps && options.fps > 0) || options.duration === undefined) throw new ShotsError('--fps needs a positive number and --duration');
    const end = parseDuration(options.duration);
    const step = 1000 / options.fps;
    for (let i = 0; i * step <= end + 1e-6; i++) times.push(Math.round(i * step));
  }
  times = [...new Set(times)].sort((a, b) => a - b);
  if (times.length > MAX_FRAMES) throw new ShotsError(`${times.length} frames is more than ${MAX_FRAMES}; lower --fps or --duration`);
  return times;
}

/**
 * Launch arguments for a browser that shoots frames. A transform animation that ran on the compositor is rasterized
 * differently right after its pause than later, so frame 0 differed between runs; on the main thread it does not.
 */
export const FRAMES_LAUNCH_ARGS = Object.freeze(['--disable-threaded-animation']);

/** Pages whose clock prepareFrames installed, with their start time. Only those can be stepped with page.clock. */
/** @type {WeakMap<Page, number>} */
const clocked = new WeakMap();

/**
 * mulberry32: small, fast and the same on every platform.
 * @param {number} seed
 */
function seedRandom(seed) {
  let a = seed >>> 0;
  Math.random = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Before navigation: installs the page clock and pauses it at `time`, and with a seed replaces
 * Math.random before page scripts run.
 * @param {Page} page
 * @param {{ seed?: number, time?: string }} [options]
 * @returns {Promise<void>}
 */
export async function prepareFrames(page, options = {}) {
  const start = new Date(options.time ?? DEFAULTS.time).getTime();
  // pauseAt cannot move back in time, so the clock starts one second early and jumps to `start`.
  await page.clock.install({ time: start - 1000 });
  await page.clock.pauseAt(start);
  if (options.seed !== undefined) await page.addInitScript(seedRandom, options.seed);
  clocked.set(page, start);
}

/**
 * @param {Page} page
 * @param {string[]} selectors
 * @param {string[]} fns
 */
async function isReady(page, selectors, fns) {
  for (const sel of selectors) if (!(await page.locator(sel).first().isVisible())) return false;
  for (const fn of fns) {
    // Evaluated as a string by the protocol, so a page CSP without unsafe-eval does not block it.
    const ok = await page.evaluate(`(() => { const v = (${fn}); return !!(typeof v === 'function' ? v() : v); })()`);
    if (!ok) return false;
  }
  return true;
}

/**
 * After navigation: waits for load, fonts and images in real time, then steps the paused clock 16 ms at a time until
 * the ready selectors and functions hold, then two more frames. Without prepareFrames it only waits in real time.
 * @param {Page} page
 * @param {{ waitFor?: string[], waitForFn?: string[], timeout?: number }} [options]
 * @returns {Promise<{ ms: number, ticks: number, warnings: string[] }>}
 */
export async function settleFrames(page, { waitFor = [], waitForFn = [], timeout = 15_000 } = {}) {
  const start = Date.now();
  /** @type {string[]} */
  const warnings = [];
  await page.waitForLoadState('load', { timeout });
  const assets = page.evaluate(async () => {
    await document.fonts.ready;
    const imgs = [...document.images].filter((img) => img.complete || img.loading !== 'lazy');
    await Promise.all(imgs.map((img) => img.decode().catch(() => undefined)));
  });
  /** @type {NodeJS.Timeout|undefined} */
  let timer;
  const late = await Promise.race([assets.then(() => false), new Promise((r) => (timer = setTimeout(() => r(true), 5_000)))]);
  clearTimeout(timer);
  if (late) warnings.push('fonts or images not ready after 5000 ms');
  let ticks = 0;
  const stepped = clocked.has(page);
  if (stepped) {
    // When the page replays the clock, the real milliseconds between install and pauseAt end up in performance.now()
    // but not in Date. requestAnimationFrame fires on 16 ms boundaries of performance.now(), so the clock first steps
    // to the next boundary, then Date is set to keep a fixed offset to it.
    const now = await page.evaluate(() => performance.now());
    const toBoundary = Math.ceil((TICK_MS - (now % TICK_MS)) % TICK_MS);
    if (toBoundary) await page.clock.runFor(toBoundary);
    await page.clock.setSystemTime(/** @type {number} */ (clocked.get(page)) + Math.ceil(now) + toBoundary);
  }
  while (!(await isReady(page, waitFor, waitForFn))) {
    if (Date.now() - start > timeout) throw new ShotsError(`page not ready after ${timeout} ms (--wait-for / --wait-for-fn)`);
    if (stepped) {
      await page.clock.runFor(TICK_MS);
      ticks++;
    } else await realFrames(page);
  }
  if (stepped) await page.clock.runFor(2 * TICK_MS);
  else await realFrames(page);
  return { ms: Date.now() - start, ticks, warnings };
}

/** @param {Page} page */
function realFrames(page) {
  return page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(undefined)))));
}

/**
 * Pauses every Web Animation (CSS animations and transitions included) and sets it to the frame time relative to
 * its own start: animations that exist at the first frame start at 0, later ones at the frame where they first show
 * up. Their real start lies between the previous frame and this one; this frame is exact for a timer that fires on a
 * frame time and never shows an animation before its trigger.
 * @param {{ ms: number }} arg
 */
async function seekAnimations({ ms }) {
  const w = /** @type {any} */ (window);
  const st = (w.__shotsFramesState ??= { births: new WeakMap(), first: true });
  const all = document.getAnimations();
  for (const a of all) {
    if (!st.births.has(a)) st.births.set(a, st.first ? 0 : ms);
    if (a.playState !== 'paused') a.pause();
  }
  // Seek only after every pause is committed, so no seek races a pause that is still pending.
  await Promise.all(all.map((a) => a.ready.catch(() => undefined)));
  for (const a of all) a.currentTime = Math.max(0, ms - st.births.get(a));
  st.first = false;
  await Promise.all(all.map((a) => a.ready.catch(() => undefined)));
}

/**
 * After the ready check: shoots one frame per time. With a page clock from prepareFrames, timers and
 * requestAnimationFrame advance by `clock.runFor`; Web Animations are seeked. When the page defines
 * `window.__shotsSeek(ms)` (or the name in `seekHook`), that hook is called instead, and the clock only steps two
 * frames so the page can paint.
 * @param {Page} page
 * @param {number[]} times   ms from the start
 * @param {{ seekHook?: string, screenshot?: import('playwright-core').PageScreenshotOptions }} [options]
 * @returns {Promise<{ ms: number, png: Buffer }[]>}
 */
export async function seekFrames(page, times, options = {}) {
  const hook = options.seekHook ?? '__shotsSeek';
  const hasHook = await page.evaluate((n) => typeof (/** @type {any} */ (window)[n]) === 'function', hook);
  const stepped = clocked.has(page);
  const sorted = [...new Set(times)].sort((a, b) => a - b);
  const shotOpts = { ...screenshotOptions(page, { mode: 'frames' }), ...options.screenshot };
  /** @type {{ ms: number, png: Buffer }[]} */
  const out = [];
  let prev = 0;
  for (const ms of sorted) {
    if (hasHook) {
      // Not awaited inside the page: a hook that awaits a timer would never return while the clock is paused.
      await page.evaluate(([n, t]) => {
        const w = /** @type {any} */ (window);
        w.__shotsSeekDone = false;
        Promise.resolve()
          .then(() => w[n](t))
          .finally(() => (w.__shotsSeekDone = true));
      }, /** @type {[string, number]} */ ([hook, ms]));
      for (let i = 0; !(await page.evaluate(() => /** @type {any} */ (window).__shotsSeekDone)); i++) {
        if (i > 1000) throw new ShotsError(`${hook}(${ms}) did not resolve`);
        if (stepped) await page.clock.runFor(TICK_MS);
        else await realFrames(page);
      }
      if (stepped) await page.clock.runFor(2 * TICK_MS);
      else await realFrames(page);
    } else {
      if (stepped && ms > prev) await page.clock.runFor(ms - prev);
      await page.evaluate(seekAnimations, { ms });
      if (!stepped) await realFrames(page);
    }
    prev = ms;
    out.push({ ms, png: await page.screenshot(shotOpts) });
  }
  return out;
}

/**
 * `shots frames <url|file>`.
 * @type {import('./types.mjs').CommandHandler}
 */
export async function framesCommand(ctx) {
  const f = ctx.flags;
  if (ctx.positionals.length !== 1) throw new ShotsError('shots frames needs exactly one URL or file');
  const times = frameTimes(f);
  if (!times.length) throw new ShotsError('shots frames needs --at or --fps with --duration');
  const url = toUrl(ctx.positionals[0], ctx.cwd);
  const slug = slugFor(url);
  const sizes = sizesFrom(f);
  const themes = themesFrom(f);
  const pad = Math.max(4, String(times[times.length - 1]).length);
  const ext = f.format === 'jpeg' ? 'jpg' : 'png';
  const run = await startRun(ctx);
  const browser = await launchBrowser({ args: [...FRAMES_LAUNCH_ARGS] });
  try {
    /** @type {ShotRecord[]} */
    const shots = [];
    /** @type {import('./types.mjs').SheetRecord[]} */
    const sheets = [];
    const t0 = Date.now();
    for (const theme of themes) {
      for (const size of sizes) {
        const name = `${theme}-${sizeName(size)}-${slug}`;
        ctx.log(`frames ${name}: ${times.length} frames`);
        const context = await newShotContext(browser, { mode: 'frames', size, colorScheme: themeScheme(theme) });
        /** @type {ShotRecord[]} */
        const recs = [];
        try {
          const page = await context.newPage();
          const watch = measureMod.watchPage(page, {});
          await prepareFrames(page, { seed: f.seed });
          let t = Date.now();
          await page.goto(url, { waitUntil: 'load', timeout: 30_000 });
          const loadMs = Date.now() - t;
          t = Date.now();
          const settled = await settleFrames(page, { waitFor: f.waitFor, waitForFn: f.waitForFn });
          const settleMs = Date.now() - t;
          t = Date.now();
          const frames = await seekFrames(page, times, {
            seekHook: f.seekHook,
            screenshot: screenshotOptions(page, { mode: 'frames', devicePixels: f.devicePixels, type: f.format }),
          });
          const shotMs = Math.round((Date.now() - t) / Math.max(1, frames.length));
          for (const fr of frames) {
            const file = `frames/${name}-${String(fr.ms).padStart(pad, '0')}.${ext}`;
            await writeRunFile(run.dir, file, fr.png);
            recs.push({
              name: `${name}-${String(fr.ms).padStart(pad, '0')}`, file, kind: 'frame', page: slug, theme, state: null, size, url,
              scale: f.devicePixels ? 'device' : 'css', full: false, simulated: false, frameMs: fr.ms, aria: null,
              measure: null, timings: { loadMs, settleMs, shotMs },
            });
          }
          // Page errors belong to the load, not to one frame, so they go on the first frame only.
          const settleWarnings = settled.warnings.map((w) => ({ check: 'settle', level: /** @type {'warn'} */ ('warn'), selector: null, value: null, message: w }));
          if (recs[0]) recs[0].measure = { results: [...settleWarnings, ...watch.results()], axe: null, metrics: { readyTicks: settled.ticks }, boxes: {} };
          watch.dispose();
        } finally {
          await context.close();
        }
        shots.push(...recs);
        sheets.push(...(await contactSheets(browser, run.dir, recs, { budget: f.budget, name: `frames-${name}`, caption: (s) => `${s.frameMs} ms` })));
      }
    }
    return await finishRun(ctx, run, { browser, shots, sheets, stageMs: { frames: Date.now() - t0 } });
  } finally {
    await browser.close();
  }
}
