// Standalone SVG as the reader sees it. Each file is measured as a document (text outside the viewBox,
// smallest text at the display width, external references) and shot as an <img>, the way GitHub and VS Code show it
// in Markdown, so external fonts, images and scripts are dropped in the shot as they are for the reader.
import { existsSync, statSync } from 'node:fs';
import { glob, readFile } from 'node:fs/promises';
import { extname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { launchBrowser, parseSize } from './browser.mjs';
import { CHECKS } from './measure.mjs';
import { contactSheets, finishRun, startRun, themeScheme, themesFrom, uniqueName, writeRunFile } from './page.mjs';
import { ShotsError } from './types.mjs';

/** @typedef {import('playwright-core').Browser} Browser */
/** @typedef {import('./types.mjs').FlagSpec} FlagSpec */
/** @typedef {import('./types.mjs').ShotRecord} ShotRecord */
/** @typedef {import('./types.mjs').CheckResult} CheckResult */

const MIN_FONT_PX = 12;
/** Backgrounds of GitHub's light and dark Markdown view. */
const BACKGROUND = { light: '#ffffff', dark: '#0d1117' };

// Owns its flags; cli.mjs collects them.
/** @type {FlagSpec[]} */
export const flags = [
  { name: 'display-width', type: 'number', default: 800, placeholder: '<px>', commands: ['svg'], description: 'width the reader sees the SVG at; text size is measured there' },
];

const GLOB_CHARS = /[*?[\]{}]/;

/**
 * Expands file globs in the engine, because PowerShell does not. A folder means every file below it with one of
 * `exts` (SVGs by default; doc.mjs and drawio.mjs pass their own).
 * @param {string[]} patterns
 * @param {string} cwd
 * @param {{ exts?: string[], what?: string }} [options]
 * @returns {Promise<string[]>}  absolute paths, sorted
 */
export async function expandGlobs(patterns, cwd, { exts = ['.svg'], what = 'SVG' } = {}) {
  /** @type {Set<string>} */
  const out = new Set();
  for (const raw of patterns) {
    const pattern = process.platform === 'win32' ? raw.replace(/\\/g, '/') : raw;
    if (!GLOB_CHARS.test(pattern)) {
      const path = resolve(cwd, pattern);
      if (!existsSync(path)) throw new ShotsError(`no such file: ${path}`);
      if (statSync(path).isDirectory()) {
        let found = 0;
        for (const ext of exts) {
          for await (const p of glob(`**/*${ext}`, { cwd: path })) {
            out.add(resolve(path, p));
            found++;
          }
        }
        // An empty folder would otherwise end in "0 shots" and exit 0, which reads as a clean run.
        if (!found) throw new ShotsError(`no ${what} files in ${path}`);
      } else out.add(path);
      continue;
    }
    let matched = 0;
    for await (const p of glob(pattern, { cwd })) {
      const path = resolve(cwd, p);
      if (statSync(path).isFile()) {
        out.add(path);
        matched++;
      }
    }
    if (!matched) throw new ShotsError(`no files match ${raw}`);
  }
  return [...out].sort();
}

/**
 * Runs in the SVG document. Coordinates are in the root's user units (the viewBox).
 * @returns {any}
 */
function measureSvgDocument() {
  const root = document.documentElement;
  if (!(root instanceof SVGSVGElement)) return { error: `root element is <${root?.localName ?? 'none'}>, not <svg>` };
  /** @param {SVGLength} len */
  const absolute = (len) => (len.unitType === SVGLength.SVG_LENGTHTYPE_PERCENTAGE ? null : len.value);
  const intrinsic = {
    width: root.hasAttribute('width') ? absolute(root.width.baseVal) : null,
    height: root.hasAttribute('height') ? absolute(root.height.baseVal) : null,
  };
  const v = root.viewBox.baseVal;
  const hasViewBox = root.hasAttribute('viewBox') && v && v.width > 0 && v.height > 0;
  const vb = hasViewBox
    ? { x: v.x, y: v.y, width: v.width, height: v.height }
    : { x: 0, y: 0, width: intrinsic.width ?? root.getBoundingClientRect().width, height: intrinsic.height ?? root.getBoundingClientRect().height };
  const toUser = root.getScreenCTM()?.inverse();

  /** @param {Element} el */
  const path = (el) => {
    if (el.id) return `#${el.id}`;
    const parts = [];
    for (let e = el; e && e !== root; e = /** @type {Element} */ (e.parentElement)) {
      const same = e.parentElement ? [...e.parentElement.children].filter((c) => c.localName === e.localName) : [e];
      parts.unshift(same.length > 1 ? `${e.localName}:nth-of-type(${same.indexOf(e) + 1})` : e.localName);
      if (e.id) {
        parts[0] = `#${e.id}`;
        break;
      }
    }
    return parts.join(' > ');
  };
  /** @param {Element} el */
  const snippet = (el) => (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);

  const texts = [];
  for (const el of root.querySelectorAll('text')) {
    const r = el.getBoundingClientRect();
    if (!r.width && !r.height) continue;
    const pts = [
      [r.left, r.top],
      [r.right, r.top],
      [r.left, r.bottom],
      [r.right, r.bottom],
    ].map(([x, y]) => new DOMPoint(x, y).matrixTransform(toUser));
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    texts.push({ selector: path(el), text: snippet(el), box: { x: Math.min(...xs), y: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) } });
  }

  // Effective size per element that carries text itself, so a small <tspan> inside a large <text> counts.
  const sizes = [];
  for (const el of root.querySelectorAll('text, tspan, textPath')) {
    const own = [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim());
    if (!own) continue;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') continue;
    const ctm = /** @type {SVGGraphicsElement} */ (el).getScreenCTM();
    if (!ctm || !toUser) continue;
    const m = toUser.multiply(ctm);
    const scale = Math.sqrt(Math.abs(m.a * m.d - m.b * m.c));
    sizes.push({ selector: path(el), text: snippet(el), user: parseFloat(style.fontSize) * scale });
  }

  const externals = [];
  const XLINK = 'http://www.w3.org/1999/xlink';
  /** @param {string} ref */
  const external = (ref) => !!ref && !ref.startsWith('#') && !ref.startsWith('data:');
  for (const el of [root, ...root.querySelectorAll('*')]) {
    const name = el.localName;
    const href = el.getAttribute('href') ?? el.getAttributeNS(XLINK, 'href');
    if (name === 'script') externals.push({ selector: path(el), kind: 'script', ref: href || 'inline' });
    else if (href && name !== 'a' && external(href.trim())) externals.push({ selector: path(el), kind: name, ref: href.trim() });
    const css = name === 'style' ? el.textContent ?? '' : el.getAttribute('style') ?? '';
    for (const m of css.matchAll(/@import\s+(?:url\(\s*)?['"]?([^'")\s;]+)|url\(\s*['"]?([^'")]+)/g)) {
      const ref = (m[1] ?? m[2]).trim();
      if (external(ref)) externals.push({ selector: path(el), kind: m[1] ? 'css @import' : 'css url()', ref });
    }
  }
  return { hasViewBox, vb, intrinsic, texts, sizes, externals };
}

/**
 * Shoots and measures each SVG: text outside the viewBox, smallest text at displayWidth, external references.
 * @param {Browser} browser
 * @param {string[]} files
 * @param {{ runDir: string, displayWidth?: number, themes?: string[], dpr?: number, devicePixels?: boolean,
 *   cwd?: string, log?: (msg: string) => void }} options
 * @returns {Promise<ShotRecord[]>}
 */
export async function shootSvgs(browser, files, options) {
  const displayWidth = options.displayWidth ?? 800;
  const themes = options.themes ?? ['light'];
  const cwd = options.cwd ?? process.cwd();
  const minLevel = CHECKS['min-font'] === 'off' ? null : CHECKS['min-font'];
  /** @type {ShotRecord[]} */
  const shots = [];
  const used = new Set();
  const context = await browser.newContext({ viewport: { width: displayWidth, height: 600 }, deviceScaleFactor: options.dpr ?? 2 });
  // The document view is for measuring only; nothing may load from the network, as in an <img>.
  await context.route(/^(https?|wss?):/, (route) => route.abort());
  try {
    for (const file of files) {
      const slug = relative(cwd, file).replace(new RegExp(`${extname(file)}$`), '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'svg';
      const page = await context.newPage();
      /** @type {CheckResult[]} */
      const results = [];
      /** @type {Record<string, number>} */
      const metrics = {};
      let width = displayWidth;
      try {
        await page.goto(pathToFileURL(file).href, { waitUntil: 'load', timeout: 15_000 });
        const doc = await page.evaluate(measureSvgDocument);
        if (doc.error) {
          results.push({ check: 'svg-parse', level: 'error', selector: null, value: null, message: doc.error });
        } else {
          // Markdown shows an SVG at its own width, never wider than the column.
          const own = doc.intrinsic.width ?? (doc.hasViewBox ? null : doc.vb.width);
          width = Math.max(1, Math.round(Math.min(own ?? displayWidth, displayWidth)));
          const scale = width / doc.vb.width;
          metrics.displayWidth = width;
          metrics.scale = Number(scale.toFixed(4));
          metrics.texts = doc.texts.length;
          const tol = Math.max(1, 0.005 * Math.max(doc.vb.width, doc.vb.height));
          const vb = doc.vb;
          for (const t of doc.texts) {
            const over = {
              left: vb.x - t.box.x,
              top: vb.y - t.box.y,
              right: t.box.right - (vb.x + vb.width),
              bottom: t.box.bottom - (vb.y + vb.height),
            };
            const [side, amount] = Object.entries(over).sort((a, b) => b[1] - a[1])[0];
            if (amount > tol) {
              results.push({
                check: 'svg-outside', level: 'error', selector: t.selector, value: `+${Math.round(amount * scale)}px`,
                message: `text "${t.text}" ends ${Math.round(amount * scale)} px past the viewBox (${side}) and is cut off`,
              });
            }
          }
          if (doc.sizes.length) {
            const min = doc.sizes.reduce((a, b) => (b.user < a.user ? b : a));
            const px = Number((min.user * scale).toFixed(1));
            metrics.minFontPx = px;
            if (minLevel && px < MIN_FONT_PX) {
              results.push({
                check: 'min-font', level: minLevel, selector: min.selector, value: `${px}px`,
                message: `smallest text "${min.text}" is ${px} px at ${width} px wide (minimum ${MIN_FONT_PX})`,
              });
            }
          }
          const seen = new Set();
          for (const e of doc.externals) {
            const key = `${e.kind} ${e.ref}`;
            if (seen.has(key)) continue;
            seen.add(key);
            results.push({ check: 'svg-external', level: 'warn', selector: e.selector, value: e.ref, message: `${e.kind} ${e.ref} is not loaded when the SVG is shown as an <img>` });
          }
        }
      } catch (err) {
        results.push({ check: 'load', level: 'error', selector: null, value: null, message: String(/** @type {Error} */ (err)?.message ?? err).split('\n')[0] });
      } finally {
        await page.close();
      }

      const src = `data:image/svg+xml;base64,${(await readFile(file)).toString('base64')}`;
      for (const theme of themes) {
        const scheme = themeScheme(theme);
        const name = uniqueName(used, `${theme}-${displayWidth}w-${slug}`);
        options.log?.(`svg ${name}`);
        const out = `shots/${name}.png`;
        const shotPage = await context.newPage();
        /** @type {ShotRecord} */
        const rec = {
          name, file: out, kind: 'svg', page: slug, theme, state: null, size: { width, height: 0, dpr: options.dpr ?? 2 },
          url: pathToFileURL(file).href, scale: options.devicePixels ? 'device' : 'css', full: false, simulated: false,
          aria: null, measure: { results, axe: null, metrics, boxes: {} }, timings: { loadMs: 0, settleMs: 0, shotMs: 0 },
        };
        try {
          await shotPage.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
          const t = Date.now();
          await shotPage.setContent(
            `<!doctype html><style>html,body{margin:0;background:${BACKGROUND[scheme]}}img{display:block;width:${width}px;height:auto}</style><img alt="">`,
          );
          await shotPage.locator('img').evaluate((img, s) => {
            /** @type {HTMLImageElement} */ (img).src = s;
            return /** @type {HTMLImageElement} */ (img).decode().catch(() => undefined);
          }, src);
          rec.timings.loadMs = Date.now() - t;
          const box = await shotPage.locator('img').boundingBox();
          rec.size.height = Math.round(box?.height ?? 0);
          await shotPage.setViewportSize({ width, height: Math.max(1, Math.ceil(box?.height ?? 1)) });
          const s = Date.now();
          const png = await shotPage.locator('img').screenshot({ scale: options.devicePixels ? 'device' : 'css', animations: 'disabled', timeout: 10_000 });
          rec.timings.shotMs = Date.now() - s;
          await writeRunFile(options.runDir, out, png);
          shots.push(rec);
        } catch (err) {
          rec.measure = { ...rec.measure, results: [...results, { check: 'load', level: 'error', selector: null, value: null, message: `as <img>: ${String(/** @type {Error} */ (err)?.message ?? err).split('\n')[0]}` }] };
          shots.push(rec);
        } finally {
          await shotPage.close();
        }
      }
    }
  } finally {
    await context.close();
  }
  return shots;
}

/**
 * `shots svg <file|glob>...`: one sheet per run.
 * @type {import('./types.mjs').CommandHandler}
 */
export async function svgCommand(ctx) {
  const f = ctx.flags;
  if (!ctx.positionals.length) throw new ShotsError('shots svg needs at least one file, folder or glob');
  if (!(f.displayWidth > 0)) throw new ShotsError('--display-width must be a positive number');
  const files = await expandGlobs(ctx.positionals, ctx.cwd);
  const run = await startRun(ctx);
  const browser = await launchBrowser();
  try {
    const t = Date.now();
    const shots = await shootSvgs(browser, files, {
      runDir: run.dir, displayWidth: f.displayWidth, themes: themesFrom(f), dpr: f.size?.length ? parseSize(f.size[0]).dpr : 2,
      devicePixels: f.devicePixels, cwd: ctx.cwd, log: ctx.log,
    });
    const stageMs = { svg: Date.now() - t };
    const ok = shots.filter((s) => existsSync(join(run.dir, s.file)));
    const sheets = await contactSheets(browser, run.dir, ok, { budget: f.budget, name: 'svg', caption: (s) => `${s.page}${s.theme === 'light' ? '' : ` (${s.theme})`}` });
    return await finishRun(ctx, run, { browser, shots, sheets, stageMs });
  } finally {
    await browser.close();
  }
}
