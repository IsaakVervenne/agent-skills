// Browser launch, context factory and the "same pixels every run" defaults.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { ShotsError } from './types.mjs';

/** @typedef {import('playwright-core').Browser} Browser */
/** @typedef {import('playwright-core').BrowserContext} BrowserContext */
/** @typedef {import('playwright-core').Page} Page */
/** @typedef {import('./types.mjs').Size} Size */
/** @typedef {import('./types.mjs').ReadySpec} ReadySpec */

/**
 * @typedef {Object} ContextDefaults
 * @property {'fixed'|'running'|'none'} clock   fixed: Date is frozen, timers run; running: fake clock that flows from
 *   `time`, for apps whose debounce reads Date.now; none: frames.mjs installs its own clock
 * @property {string} time            ISO start time for fixed and running clocks
 * @property {string} timezoneId
 * @property {string} locale
 * @property {'reduce'|'no-preference'} reducedMotion
 * @property {'light'|'dark'|'no-preference'} colorScheme
 * @property {'disabled'|'allow'} animations   passed to page.screenshot
 * @property {'hide'|'initial'} caret
 */

const ENGINE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');

/** @type {Readonly<ContextDefaults>} */
export const DEFAULTS = Object.freeze({
  clock: 'fixed',
  time: '2026-01-15T09:30:00.000Z',
  timezoneId: 'UTC',
  locale: 'en-GB',
  reducedMotion: 'reduce',
  colorScheme: 'light',
  animations: 'disabled',
  caret: 'hide',
});

// screenshot({ animations: 'disabled' }) jumps finite animations to their end, so frames need it off, and the clock
// is installed by frames.mjs before load so the app can mount with running timers.
/** @type {Readonly<ContextDefaults>} */
export const FRAMES_DEFAULTS = Object.freeze({
  ...DEFAULTS,
  clock: 'none',
  reducedMotion: 'no-preference',
  animations: 'allow',
});

/** @type {Readonly<Size>} */
export const DEFAULT_SIZE = Object.freeze({ width: 1500, height: 1000, dpr: 2 });

/**
 * @param {'shots'|'frames'} [mode]
 * @param {Partial<ContextDefaults>} [overrides]  from the config or flags
 * @returns {ContextDefaults}
 */
export function defaultsFor(mode = 'shots', overrides = {}) {
  return { ...(mode === 'frames' ? FRAMES_DEFAULTS : DEFAULTS), ...overrides };
}

/**
 * Parses `1500x1000@2` (CSS pixels, then device pixel ratio; `@1` when absent).
 * @param {string} text
 * @returns {Size}
 */
export function parseSize(text) {
  const m = /^(\d+)x(\d+)(?:@(\d+(?:\.\d+)?))?$/.exec(String(text).trim());
  if (!m) throw new ShotsError(`bad size "${text}", expected WIDTHxHEIGHT[@DPR] like 1500x1000@2`);
  return { width: Number(m[1]), height: Number(m[2]), dpr: m[3] ? Number(m[3]) : 1 };
}

/** @param {Size} size */
export function sizeName(size) {
  return `${size.width}x${size.height}`;
}

// Same pixels every run: without --disable-partial-raster, soft shadows and blurs came out ±1 grey level
// different between runs on one host (2 of 15 pages per repeat; 0 of 18 with it). --num-raster-threads=1,
// --disable-skia-runtime-opts and --disable-gpu-rasterization alone did not fix it.
const STABLE_ARGS = ['--disable-partial-raster'];

/**
 * Launches chrome-headless-shell from the pinned playwright-core, with STABLE_ARGS before `options.args`.
 * Never resolves Playwright from the project.
 * @param {import('playwright-core').LaunchOptions} [options]
 * @returns {Promise<Browser>}
 */
export async function launchBrowser(options = {}) {
  try {
    return await chromium.launch({ headless: true, ...options, args: [...STABLE_ARGS, ...(options.args ?? [])] });
  } catch (err) {
    const msg = String(err?.message ?? err);
    if (/Executable doesn't exist|browserType\.launch: .*not found/i.test(msg)) {
      throw new ShotsError(
        `chrome-headless-shell for playwright-core ${engineVersions().playwright.version} is missing; run: node "${join(ENGINE_DIR, 'shots.mjs')}" setup`,
      );
    }
    throw err;
  }
}

/**
 * @typedef {Partial<ContextDefaults> & {
 *   mode?: 'shots'|'frames',
 *   size?: Size,
 *   localStorage?: Record<string, string>,
 *   baseURL?: string,
 *   contextOptions?: import('playwright-core').BrowserContextOptions,
 * }} ShotContextOptions
 */

/**
 * A fresh context with the defaults above. Theme storage is set before any page script runs.
 * @param {Browser} browser
 * @param {ShotContextOptions} [options]
 * @returns {Promise<BrowserContext>}
 */
export async function newShotContext(browser, options = {}) {
  const { mode, size = DEFAULT_SIZE, localStorage, baseURL, contextOptions, ...overrides } = options;
  const d = defaultsFor(mode, overrides);
  const context = await browser.newContext({
    viewport: { width: size.width, height: size.height },
    deviceScaleFactor: size.dpr,
    timezoneId: d.timezoneId,
    locale: d.locale,
    reducedMotion: d.reducedMotion,
    colorScheme: d.colorScheme,
    baseURL,
    ...contextOptions,
  });
  if (d.clock === 'fixed') await context.clock.setFixedTime(new Date(d.time));
  else if (d.clock === 'running') await context.clock.install({ time: new Date(d.time) });
  if (localStorage && Object.keys(localStorage).length) {
    await context.addInitScript((entries) => {
      // data: and about: pages have an opaque origin and throw on localStorage access.
      try {
        for (const [k, v] of entries) window.localStorage.setItem(k, v);
      } catch {}
    }, Object.entries(localStorage));
  }
  return context;
}

/**
 * Races a page-side wait against a Node-side timer. Page timers may be faked or paused, so the timeout must not
 * depend on them.
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @returns {Promise<T|'timeout'>}
 */
function within(promise, ms) {
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  const timeout = new Promise((resolve) => (timer = setTimeout(() => resolve('timeout'), ms)));
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Waits until a page is ready to shoot: the load event, the page's ready selector or function, fonts, decoded
 * images and two animation frames. No networkidle: SSE and polling keep the network busy.
 * @param {Page} page
 * @param {ReadySpec|null|undefined} ready
 * @param {{ timeout?: number, assetTimeout?: number }} [options]
 * @returns {Promise<{ ms: number, warnings: string[] }>}
 */
export async function settle(page, ready, { timeout = 15_000, assetTimeout = 5_000 } = {}) {
  const start = Date.now();
  /** @type {string[]} */
  const warnings = [];
  await page.waitForLoadState('load', { timeout });
  if (typeof ready === 'string') await page.locator(ready).first().waitFor({ state: 'visible', timeout });
  else if (ready && 'selector' in ready) await page.locator(ready.selector).first().waitFor({ state: 'visible', timeout });
  else if (ready && 'fn' in ready) await page.waitForFunction(ready.fn, undefined, { timeout });

  const assets = page.evaluate(async () => {
    await document.fonts.ready;
    // Lazy images below the fold never load, so waiting on them would hang.
    const imgs = [...document.images].filter((img) => img.complete || img.loading !== 'lazy');
    await Promise.all(imgs.map((img) => img.decode().catch(() => undefined)));
  });
  if ((await within(assets, assetTimeout)) === 'timeout') warnings.push(`fonts or images not ready after ${assetTimeout} ms`);

  const frames = page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined)))),
  );
  if ((await within(frames, 1_000)) === 'timeout') warnings.push('no animation frame within 1000 ms (paused clock?)');
  return { ms: Date.now() - start, warnings };
}

/**
 * Replaces text that changes per run, such as a server address with a random port. Walks text nodes and
 * input values; returns the number of replacements.
 * @param {Page} page
 * @param {Record<string, string>|undefined} replace   regex source -> replacement
 * @returns {Promise<number>}
 */
export async function applyReplace(page, replace) {
  if (!replace || !Object.keys(replace).length) return 0;
  return page.evaluate((pairs) => {
    const rules = pairs.map(([src, to]) => [new RegExp(src, 'g'), to]);
    let count = 0;
    /** @param {string} text */
    const swap = (text) => {
      let out = text;
      for (const [re, to] of rules) out = out.replace(re, () => (count++, to));
      return out;
    };
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const next = swap(n.nodeValue ?? '');
      if (next !== n.nodeValue) n.nodeValue = next;
    }
    for (const el of document.querySelectorAll('input, textarea')) {
      const field = /** @type {HTMLInputElement} */ (el);
      const next = swap(field.value);
      if (next !== field.value) field.value = next;
    }
    return count;
  }, Object.entries(replace));
}

/**
 * Screenshot options for one shot. CSS scale is the default: the page renders at the target DPR but is saved
 * at CSS pixels, which costs 59 % fewer image tokens. Long pages are tiled by capture.mjs, so fullPage stays off.
 * @param {Page} page
 * @param {{ path?: string, devicePixels?: boolean, mask?: string[], mode?: 'shots'|'frames',
 *           animations?: 'disabled'|'allow', caret?: 'hide'|'initial', type?: 'png'|'jpeg', quality?: number,
 *           clip?: import('./types.mjs').Box }} [options]
 * @returns {import('playwright-core').PageScreenshotOptions}
 */
export function screenshotOptions(page, options = {}) {
  const d = defaultsFor(options.mode);
  return {
    path: options.path,
    type: options.type ?? 'png',
    quality: options.type === 'jpeg' ? (options.quality ?? 80) : undefined,
    scale: options.devicePixels ? 'device' : 'css',
    animations: options.animations ?? d.animations,
    caret: options.caret ?? d.caret,
    mask: (options.mask ?? []).map((sel) => page.locator(sel)),
    clip: options.clip,
    fullPage: false,
  };
}

/**
 * Versions for manifest.json. The browser version is only known after launch; pass the browser to get it.
 * @param {Browser} [browser]
 * @returns {{ playwright: { version: string }, browser: { name: string, build: string|null, version: string|null } }}
 */
export function engineVersions(browser) {
  const require = createRequire(import.meta.url);
  const root = dirname(require.resolve('playwright-core'));
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  /** @type {string|null} */
  let build = null;
  try {
    const { browsers } = JSON.parse(readFileSync(join(root, 'browsers.json'), 'utf8'));
    build = browsers.find((/** @type {{name: string}} */ b) => b.name === 'chromium-headless-shell')?.revision ?? null;
  } catch {}
  return {
    playwright: { version: pkg.version },
    browser: { name: 'chromium-headless-shell', build, version: browser ? browser.version() : null },
  };
}
