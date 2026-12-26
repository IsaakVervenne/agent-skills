// Measurements and checks per shot. Most checks run in one page.evaluate pass; console
// errors need listeners from before navigation (watchPage); axe-core runs on its own (runAxe).
//
// How capture.mjs uses this module:
//   const watch = watchPage(page, checkOptions);     // right after newPage, before page.goto
//   ... goto, settle, actions ...
//   const m = await measure(page, { ...checkOptions, watch });   // watch results are merged into m.results
//   watch.dispose();
// Each flagged element comes back with `box` (page coordinates, CSS px) so capture can crop it at 1:1.
import { createRequire } from 'node:module';
import { ShotsError } from './types.mjs';

/** @typedef {import('playwright-core').Page} Page */
/** @typedef {import('./types.mjs').FlagSpec} FlagSpec */
/** @typedef {import('./types.mjs').Measurement} Measurement */
/** @typedef {import('./types.mjs').CheckResult} CheckResult */
/** @typedef {import('./types.mjs').AxeSummary} AxeSummary */
/** @typedef {import('./types.mjs').Box} Box */

/** Check levels are set per project in the config's `checks`; absent means this default. */
/** @type {Readonly<Record<string, 'error'|'warn'|'off'>>} */
export const CHECKS = Object.freeze({
  hscroll: 'error', // horizontal page scroll
  'text-overflow': 'error', // text wider than its parent's content box
  'control-truncated': 'error', // value, option or placeholder wider than its control
  fold: 'error', // pages marked `fold: true` scroll vertically
  'min-font': 'error', // smallest effective font size below checks.minFont (default 12 px)
  'id-break': 'error', // ids inside checks.ids broken over lines
  'font-face': 'error', // a used weight or style missing from a declared @font-face family
  console: 'error', // console errors, page errors and failed requests not in checks.console.allow
  'axe:color-contrast': 'error', // axe-core; --axe all adds the other axe rules
});

/** Level of axe rules other than color-contrast under `--axe all`, unless the config sets `axe:<rule>`. */
const AXE_OTHER_LEVEL = 'error';

/** Results per check and shot; the rest is counted in metrics (`flagged:<check>`) so one bad page cannot flood the report. */
const MAX_PER_CHECK = 20;

// Owns its flags; cli.mjs collects them. `--axe` is a shared flag in cli.mjs; the other options come from
// the config's `checks`.
/** @type {FlagSpec[]} */
export const flags = [];

/**
 * @typedef {Object} CheckOptions
 * @property {Record<string, 'error'|'warn'|'off'>} [levels]   overrides of CHECKS; `axe:<rule>` sets one axe rule
 * @property {number} [minFont]
 * @property {string} [ids]          selector for the id-break check
 * @property {boolean} [fold]
 * @property {'contrast'|'all'|'off'} [axe]
 * @property {{ allow?: string[] }} [console]   substrings of a message or URL to ignore
 * @property {Watcher} [watch]       from watchPage; its results are merged into measure's
 */

/** @typedef {{ results(): CheckResult[], dispose(): void }} Watcher */

/**
 * Merges config levels over CHECKS and rejects typos, so a misspelt check id is a config error, not a silent no-op.
 * @param {Record<string, string>} [levels]
 * @returns {Record<string, 'error'|'warn'|'off'>}
 */
export function resolveLevels(levels = {}) {
  for (const [id, level] of Object.entries(levels)) {
    if (!(id in CHECKS) && !id.startsWith('axe:')) throw new ShotsError(`unknown check "${id}" in checks levels`);
    if (!['error', 'warn', 'off'].includes(level)) throw new ShotsError(`check "${id}": level must be error, warn or off`);
  }
  return /** @type {Record<string, 'error'|'warn'|'off'>} */ ({ ...CHECKS, ...levels });
}

/**
 * Starts listening for console errors, page errors and failed requests. Call before navigation, because errors
 * during load are the ones that matter most. Aborted requests (net::ERR_ABORTED) are ignored: apps cancel fetches
 * and streams on purpose. "Failed to load resource" console lines are dropped because the request events report the
 * same failure with its URL.
 * @param {Page} page
 * @param {CheckOptions} [options]
 * @returns {Watcher}
 */
export function watchPage(page, options = {}) {
  const level = resolveLevels(options.levels).console;
  if (level === 'off') return { results: () => [], dispose() {} };
  const allow = options.console?.allow ?? [];
  /** @type {Map<string, number>} */
  const seen = new Map();
  /** @param {string} text */
  const note = (text) => {
    if (allow.some((a) => text.includes(a))) return;
    // Relative URLs keep one defect one group across runs with random ports, and across checkouts for a local file
    // (whose origin is "null", so its folder goes).
    let base = '';
    try {
      const u = new URL(page.url());
      base = u.protocol === 'file:' ? new URL('.', u).href : u.origin === 'null' ? '' : u.origin;
    } catch {}
    const value = (base ? text.split(base).join('') : text).replace(/\s+/g, ' ').slice(0, 160);
    seen.set(value, (seen.get(value) ?? 0) + 1);
  };
  /** @param {import('playwright-core').ConsoleMessage} msg */
  const onConsole = (msg) => {
    if (msg.type() !== 'error' || msg.text().startsWith('Failed to load resource')) return;
    note(`console: ${msg.text()} ${msg.location().url ?? ''}`.trim());
  };
  /** @param {Error} err */
  const onPageError = (err) => note(`pageerror: ${err.message}`);
  /** @param {import('playwright-core').Request} req */
  const onFailed = (req) => {
    const why = req.failure()?.errorText ?? '';
    if (!why.includes('ERR_ABORTED')) note(`request: ${req.method()} ${req.url()} ${why}`);
  };
  /** @param {import('playwright-core').Response} res */
  const onResponse = (res) => {
    if (res.status() >= 400) note(`request: ${res.request().method()} ${res.url()} ${res.status()}`);
  };
  page.on('console', onConsole);
  page.on('pageerror', onPageError);
  page.on('requestfailed', onFailed);
  page.on('response', onResponse);
  return {
    results: () =>
      [...seen].map(([value, n]) => ({
        check: 'console',
        level,
        selector: null,
        value,
        message: n > 1 ? `${value} (${n}x)` : value,
      })),
    dispose() {
      page.off('console', onConsole);
      page.off('pageerror', onPageError);
      page.off('requestfailed', onFailed);
      page.off('response', onResponse);
    },
  };
}

/**
 * Runs the checks on a settled page.
 * @param {Page} page
 * @param {CheckOptions} [options]
 * @returns {Promise<Measurement>}
 */
export async function measure(page, options = {}) {
  const levels = resolveLevels(options.levels);
  const r = await page.evaluate(pageChecks, {
    levels,
    minFont: options.minFont ?? 12,
    ids: options.ids ?? null,
    fold: Boolean(options.fold),
    cap: MAX_PER_CHECK,
  });
  if (r.error) throw new ShotsError(r.error);
  const results = [...r.results, ...(options.watch?.results() ?? [])];
  const mode = options.axe ?? 'contrast';
  /** @type {AxeSummary|null} */
  let axe = null;
  if (mode === 'all' || (mode === 'contrast' && levels['axe:color-contrast'] !== 'off')) {
    const a = await runAxe(page, mode, levels);
    axe = a.summary;
    for (const res of a.results) {
      results.push(res);
      if (res.selector && res.box) r.boxes[res.selector] = res.box;
    }
  }
  return { results, axe, metrics: r.metrics, boxes: r.boxes };
}

/** @type {string|undefined} */
let axeSource;

/**
 * Runs axe-core (`color-contrast` by default, the default rule set with `all`). Violations become results;
 * `incomplete` (text on gradients and images) is only counted.
 * @param {Page} page
 * @param {'contrast'|'all'} [mode]
 * @param {Record<string, 'error'|'warn'|'off'>} [levels]   resolved levels; CHECKS when absent
 * @returns {Promise<{ summary: AxeSummary, results: CheckResult[] }>}
 */
export async function runAxe(page, mode = 'contrast', levels = CHECKS) {
  if (!(await page.evaluate(() => typeof (/** @type {any} */ (window).axe?.run) === 'function'))) {
    axeSource ??= createRequire(import.meta.url)('axe-core').source;
    // evaluate, not addScriptTag: a Content-Security-Policy without 'unsafe-inline' blocks an inline script tag.
    await page.evaluate(axeSource);
  }
  const raw = await page.evaluate(async (all) => {
    const axe = /** @type {any} */ (window).axe;
    const r = await axe.run(document, {
      ...(all ? {} : { runOnly: { type: 'rule', values: ['color-contrast'] } }),
      resultTypes: ['violations', 'incomplete'],
    });
    const box = (/** @type {any[]} */ target) => {
      const el = target.length === 1 && typeof target[0] === 'string' ? document.querySelector(target[0]) : null;
      if (!el) return undefined;
      const b = el.getBoundingClientRect();
      return { x: Math.round(b.left + scrollX), y: Math.round(b.top + scrollY), width: Math.round(b.width), height: Math.round(b.height) };
    };
    return {
      incomplete: r.incomplete.reduce((/** @type {number} */ n, /** @type {any} */ v) => n + v.nodes.length, 0),
      nodes: r.violations.flatMap((/** @type {any} */ v) =>
        v.nodes.map((/** @type {any} */ n) => ({
          id: v.id,
          help: v.help,
          selector: n.target.flat().join(' >>> '),
          data: n.any.find((/** @type {any} */ c) => c.data?.contrastRatio)?.data ?? null,
          box: box(n.target),
        })),
      ),
    };
  }, mode === 'all');
  /** @type {CheckResult[]} */
  const results = [];
  for (const n of raw.nodes) {
    const check = `axe:${n.id}`;
    const level = levels[check] ?? AXE_OTHER_LEVEL;
    if (level === 'off') continue;
    const d = n.data;
    results.push({
      check,
      level,
      selector: n.selector,
      value: d ? `${d.contrastRatio}:1` : null,
      message: d ? `contrast ${d.contrastRatio}:1 (${d.fgColor} on ${d.bgColor}), needs ${d.expectedContrastRatio}` : n.help,
      ...(n.box ? { box: n.box } : {}),
    });
  }
  return { summary: { mode, violations: results.length, incomplete: raw.incomplete }, results };
}

/**
 * Runs in the page; must be self-contained. One walk over the text nodes feeds text-overflow, min-font and
 * font-face, so a large page is walked once.
 * @param {{ levels: Record<string, string>, minFont: number, ids: string|null, fold: boolean, cap: number }} o
 */
function pageChecks(o) {
  /** @type {any[]} */
  const results = [];
  /** @type {Record<string, number>} */
  const metrics = {};
  /** @type {Record<string, any>} */
  const boxes = {};
  const on = (/** @type {string} */ id) => o.levels[id] !== 'off';
  const cs = (/** @type {Element} */ el) => getComputedStyle(el);
  const pf = (/** @type {string} */ v) => parseFloat(v) || 0;
  const round1 = (/** @type {number} */ n) => Math.round(n * 10) / 10;
  const snip = (/** @type {string} */ t) => (t.length > 40 ? `${t.slice(0, 39)}…` : t);
  const pageBox = (/** @type {DOMRect} */ r) => ({
    x: Math.round(r.left + scrollX),
    y: Math.round(r.top + scrollY),
    width: Math.round(r.width),
    height: Math.round(r.height),
  });

  // Short selector that is unique now and stable between runs of the same page: an id, else a path of tag, up to
  // two classes and nth-of-type, cut as soon as it matches one element.
  const cssPath = (/** @type {Element} */ el) => {
    /** @type {string[]} */
    const parts = [];
    for (let e = /** @type {Element|null} */ (el); e && e !== document.documentElement; e = e.parentElement) {
      let part;
      if (e.id) part = `#${CSS.escape(e.id)}`;
      else {
        const cls = [...e.classList].filter((c) => /^[a-zA-Z][\w-]*$/.test(c)).slice(0, 2);
        part = e.localName + cls.map((c) => `.${CSS.escape(c)}`).join('');
        const sibs = e.parentElement ? [...e.parentElement.children] : [];
        const p = part;
        if (sibs.filter((s) => s.matches(p)).length > 1) {
          part += `:nth-of-type(${sibs.filter((s) => s.localName === e.localName).indexOf(e) + 1})`;
        }
      }
      parts.unshift(part);
      const s = parts.join(' > ');
      if (document.querySelectorAll(s).length === 1) return s;
    }
    return parts.join(' > ');
  };

  /** @type {Record<string, number>} */
  const counts = {};
  const add = (
    /** @type {string} */ check,
    /** @type {Element|null} */ el,
    /** @type {string} */ value,
    /** @type {string} */ message,
    /** @type {DOMRect|null} */ rect = null,
  ) => {
    counts[check] = (counts[check] ?? 0) + 1;
    metrics[`flagged:${check}`] = counts[check];
    if (counts[check] > o.cap) return;
    const selector = el ? cssPath(el) : null;
    const r = rect ?? el?.getBoundingClientRect();
    const box = r ? pageBox(r) : undefined;
    if (selector && box) boxes[selector] = box;
    results.push({ check, level: o.levels[check], selector, value, message, ...(box ? { box } : {}) });
  };

  // Visually hidden (sr-only) text is skipped: a 1 px clipped box, clip: rect(0 0 0 0) or clip-path: inset(50%) on
  // the element or an ancestor.
  /** @type {Map<Element, boolean>} */
  const clipCache = new Map();
  /** @returns {boolean} */
  const clipped = (/** @type {Element|null} */ el) => {
    if (!el) return false;
    const hit = clipCache.get(el);
    if (hit !== undefined) return hit;
    const c = cs(el);
    let v = /^inset\(50%/.test(c.clipPath) || /^rect\(0px,? 0px,? 0px,? 0px\)$/.test(c.clip);
    if (!v && (c.overflowX !== 'visible' || c.overflowY !== 'visible')) {
      const r = el.getBoundingClientRect();
      v = r.width <= 1 || r.height <= 1;
    }
    v = v || clipped(el.parentElement);
    clipCache.set(el, v);
    return v;
  };
  const visible = (/** @type {Element} */ el) =>
    el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true }) && !clipped(el);

  // Effective size = computed size x every ancestor's transform and scale; SVG text uses its screen matrix, which
  // holds the viewBox scale.
  const yScale = (/** @type {Element} */ el) => {
    if (el instanceof SVGGraphicsElement) {
      const m = el.getScreenCTM();
      if (m) return Math.hypot(m.c, m.d);
    }
    let s = 1;
    for (let a = /** @type {Element|null} */ (el); a; a = a.parentElement) {
      const c = cs(a);
      if (c.transform !== 'none') {
        const m = new DOMMatrixReadOnly(c.transform);
        s *= Math.hypot(m.c, m.d);
      }
      if (c.scale !== 'none') {
        const p = c.scale.split(' ').map(Number);
        s *= p[1] ?? p[0];
      }
    }
    return s;
  };

  const se = document.scrollingElement ?? document.documentElement;
  Object.assign(metrics, { scrollWidth: se.scrollWidth, scrollHeight: se.scrollHeight, innerWidth, innerHeight });

  if (on('hscroll') && se.scrollWidth > innerWidth + 1) {
    // Name the outermost element that sticks out, so the crop shows the cause.
    const culprit = [...document.body.querySelectorAll('*')].find((e) => e.getBoundingClientRect().right > innerWidth + 1);
    const where = culprit ? `; first element past the edge: ${cssPath(culprit)}` : '';
    add('hscroll', null, `+${se.scrollWidth - innerWidth}px`, `page scrolls sideways: ${se.scrollWidth}px wide in a ${innerWidth}px viewport${where}`, culprit?.getBoundingClientRect() ?? null);
  }
  if (o.fold && on('fold') && se.scrollHeight > innerHeight + 1) {
    add('fold', null, `+${se.scrollHeight - innerHeight}px`, `page is ${se.scrollHeight}px high in a ${innerHeight}px viewport`);
  }

  // Text nodes: text-overflow per box, min-font and font-face per element.
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'OPTION', 'OPTGROUP', 'SELECT', 'TITLE']);
  /** @type {Set<Element>} */
  const fontEls = new Set();
  /** @type {Set<Element>} */
  const overBoxes = new Set();
  const range = document.createRange();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const parent = n.parentElement;
    const text = n.nodeValue ?? '';
    const start = text.search(/\S/);
    if (!parent || start < 0 || SKIP.has(parent.tagName) || !visible(parent)) continue;
    range.setStart(n, start);
    range.setEnd(n, text.trimEnd().length);
    const r = range.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    fontEls.add(parent);
    if (!on('text-overflow') || parent instanceof SVGElement) continue;
    // The box is the nearest non-inline ancestor. Scroll containers and ellipsis truncate on purpose; ellipsis only
    // takes effect when the box clips, so without that the text still runs out.
    let box = /** @type {Element|null} */ (parent);
    while (box && ['inline', 'contents'].includes(cs(box).display)) box = box.parentElement;
    if (!box || overBoxes.has(box)) continue;
    const b = cs(box);
    if (['auto', 'scroll'].includes(b.overflowX) || (b.textOverflow === 'ellipsis' && b.overflowX !== 'visible')) continue;
    const br = box.getBoundingClientRect();
    const left = br.left + pf(b.borderLeftWidth) + pf(b.paddingLeft);
    const right = br.right - pf(b.borderRightWidth) - pf(b.paddingRight);
    const over = Math.max(r.right - right, left - r.left);
    if (over > 1) {
      overBoxes.add(box);
      add('text-overflow', box, `+${Math.round(over)}px`, `text "${snip(text.trim())}" sticks out of its box by ${Math.round(over)}px`, br);
    }
  }

  // Controls: what the control shows (value, else placeholder; selected option) against its room.
  const ctx = /** @type {CanvasRenderingContext2D} */ (document.createElement('canvas').getContext('2d'));
  const textWidth = (/** @type {string} */ t, /** @type {CSSStyleDeclaration} */ c) => {
    ctx.font = `${c.fontStyle} ${c.fontWeight} ${c.fontSize} ${c.fontFamily}`;
    ctx.letterSpacing = c.letterSpacing === 'normal' ? '0px' : c.letterSpacing;
    const tt = c.textTransform;
    return ctx.measureText(tt === 'uppercase' ? t.toUpperCase() : tt === 'lowercase' ? t.toLowerCase() : t).width;
  };
  const SELECT_COPY = ['font-family', 'font-size', 'font-weight', 'font-style', 'font-stretch', 'letter-spacing',
    'text-transform', 'padding-left', 'padding-right', 'appearance'];
  const TEXT_TYPES = new Set(['text', 'search', 'email', 'url', 'tel', 'number', 'password', 'submit', 'button', 'reset']);
  // These draw no text, so their font size and face do not matter.
  const NO_TEXT_TYPES = new Set(['checkbox', 'radio', 'range', 'color', 'image', 'hidden']);
  for (const el of document.querySelectorAll('input, select')) {
    if (!visible(el) || (el instanceof HTMLInputElement && NO_TEXT_TYPES.has(el.type))) continue;
    fontEls.add(el);
    if (!on('control-truncated')) continue;
    const c = cs(el);
    const room = el.clientWidth - pf(c.paddingLeft) - pf(c.paddingRight);
    if (el instanceof HTMLSelectElement) {
      if (el.multiple || el.size > 1 || !el.selectedOptions[0]) continue;
      const shown = el.selectedOptions[0].label;
      // Chrome draws the arrow inside the content box, and its width depends on font and appearance, so the room
      // for the text comes from laying out a max-content copy holding only the selected option. The copy has no id,
      // so `#id` rules miss it; its inline style carries what sizes the text and the arrow.
      const copy = /** @type {HTMLSelectElement} */ (el.cloneNode(false));
      copy.removeAttribute('id');
      copy.append(new Option(shown));
      for (const p of SELECT_COPY) copy.style.setProperty(p, c.getPropertyValue(p));
      Object.assign(copy.style, { position: 'absolute', visibility: 'hidden', width: 'max-content', minWidth: '0', maxWidth: 'none' });
      el.after(copy);
      const arrow = copy.clientWidth - pf(c.paddingLeft) - pf(c.paddingRight) - textWidth(shown, c);
      copy.remove();
      const over = textWidth(shown, c) - (room - Math.max(0, arrow));
      if (over > 1) add('control-truncated', el, `+${Math.round(over)}px`, `select shows "${snip(shown)}", ${Math.round(over)}px wider than its room`);
      continue;
    }
    const input = /** @type {HTMLInputElement} */ (el);
    // A filled password field shows bullets and hides its placeholder, so neither can be cut off.
    if (!TEXT_TYPES.has(input.type) || (input.type === 'password' && input.value)) continue;
    const isValue = input.value !== '';
    const shown = isValue ? input.value : input.placeholder;
    if (!shown) continue;
    const over = textWidth(shown, isValue ? c : getComputedStyle(input, '::placeholder')) - room;
    if (over > 1) add('control-truncated', el, `+${Math.round(over)}px`, `${isValue ? 'value' : 'placeholder'} "${snip(shown)}" is ${Math.round(over)}px wider than its field`);
  }

  // min-font and font-face per element that shows text.
  let minSeen = Infinity;
  /** @type {Map<string, FontFace[]>} */
  const declared = new Map();
  const unquote = (/** @type {string} */ f) => f.trim().replace(/^["']|["']$/g, '').toLowerCase();
  for (const f of document.fonts) {
    const fam = unquote(f.family);
    declared.set(fam, [...(declared.get(fam) ?? []), f]);
  }
  const weights = (/** @type {string} */ w) => {
    const p = w.split(/\s+/).map((x) => (x === 'normal' ? 400 : x === 'bold' ? 700 : Number(x)));
    return [p[0], p[1] ?? p[0]];
  };
  /** @type {Set<string>} */
  const faceSeen = new Set();
  for (const el of fontEls) {
    const c = cs(el);
    const size = pf(c.fontSize) * yScale(el);
    minSeen = Math.min(minSeen, size);
    if (on('min-font') && size < o.minFont - 0.05) {
      add('min-font', el, `${round1(size)}px`, `text at ${round1(size)}px, below the ${o.minFont}px minimum`);
    }
    const family = c.fontFamily.split(',')[0];
    const faces = declared.get(unquote(family));
    if (!faces || !on('font-face')) continue;
    const w = Number(c.fontWeight);
    const italic = c.fontStyle !== 'normal';
    const key = `${unquote(family)}|${w}|${italic}`;
    if (faceSeen.has(key)) continue;
    faceSeen.add(key);
    const ok = faces.some((f) => {
      const [lo, hi] = weights(f.weight);
      return (f.style !== 'normal') === italic && w >= lo && w <= hi;
    });
    if (!ok) {
      const what = `${family.trim()} ${w}${italic ? ' italic' : ''}`;
      add('font-face', el, what, `${what} is used but no @font-face declares it; the browser fakes or substitutes it`);
    }
  }
  if (minSeen < Infinity) metrics.minFontPx = round1(minSeen);

  // Ids broken over lines: a text node whose rects start on more than one line.
  if (o.ids && on('id-break')) {
    let els;
    try {
      els = document.querySelectorAll(o.ids);
    } catch {
      return { error: `checks.ids is not a valid selector: ${o.ids}`, results, metrics, boxes };
    }
    for (const el of els) {
      if (!visible(el)) continue;
      const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        const text = n.nodeValue ?? '';
        if (!text.trim()) continue;
        range.selectNodeContents(n);
        const rects = [...range.getClientRects()].filter((r) => r.width > 0).sort((a, b) => a.top - b.top);
        const lines = rects.filter((r, i) => i === 0 || r.top > rects[i - 1].top + rects[i - 1].height / 2).length;
        if (lines > 1) {
          add('id-break', el, `${lines} lines`, `"${snip(text.trim())}" breaks over ${lines} lines`);
          break;
        }
      }
    }
  }
  return { error: null, results, metrics, boxes };
}
