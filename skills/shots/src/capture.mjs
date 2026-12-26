// The `run` command: the page matrix from shots.config.mjs.
// Stages: config, prepare, services, warm-up, capture (pool), sheets, report, teardown; each is timed in stageMs.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  applyReplace,
  engineVersions,
  launchBrowser,
  newShotContext,
  parseSize,
  screenshotOptions,
  settle,
  sizeName,
} from './browser.mjs';
import { configPath, loadConfig, pagePath, prepare, startServices, stateDirs } from './config.mjs';
import { diffExitCode, diffOptions, diffRuns, makeChangedSheet, resolveRunDir } from './diff.mjs';
import { measure, watchPage } from './measure.mjs';
import { applyActions } from './page.mjs';
import { runPool } from './pool.mjs';
import { baseManifest, buildReport, prepareRunDir, rel, writeReport } from './report.mjs';
import { makeSheets } from './sheet.mjs';
import { EXIT, ShotsError } from './types.mjs';

/** @typedef {import('./types.mjs').FlagSpec} FlagSpec */
/** @typedef {import('./types.mjs').ShotRecord} ShotRecord */
/** @typedef {import('./types.mjs').Size} Size */
/** @typedef {import('./config.mjs').Config} Config */
/** @typedef {import('./config.mjs').StateSpec} StateSpec */

// Owns its flags; cli.mjs collects them.
/** @type {FlagSpec[]} */
export const flags = [
  { name: 'config', type: 'string', placeholder: '<file>', description: 'config file (default shots.config.mjs)', commands: ['run'] },
];

/**
 * One entry of the matrix, ready to shoot.
 * @typedef {Object} ShotSpec
 * @property {string} name
 * @property {'page'|'state'} kind
 * @property {string} page
 * @property {string} theme
 * @property {StateSpec|null} state
 * @property {Size} size
 * @property {string} url
 * @property {import('./types.mjs').ReadySpec|null} ready
 * @property {boolean} fold
 * @property {boolean} full
 */

/**
 * Builds the matrix: every page in every theme and size, then every state in its themes and sizes, filtered by
 * --only, --theme, --size and --state. With --state only those states are shot.
 * @param {Config} config
 * @param {Record<string, string>} paths    page name -> resolved path
 * @param {string} baseUrl
 * @param {Record<string, any>} f            parsed flags
 * @returns {ShotSpec[]}
 */
export function buildMatrix(config, paths, baseUrl, f) {
  const sizeOk = (/** @type {Size} */ s) =>
    !f.size?.length || f.size.some((/** @type {string} */ x) => (x.includes('@') ? sameSize(parseSize(x), s) : x === sizeName(s)));
  const themes = Object.keys(config.themes).filter((t) => !f.theme?.length || f.theme.includes(t));
  const pageOk = (/** @type {string} */ p) => !f.only?.length || f.only.includes(p);
  const url = (/** @type {string} */ p) => new URL(paths[p], baseUrl).href;
  /** @type {ShotSpec[]} */
  const specs = [];
  if (!f.state?.length) {
    for (const theme of themes) {
      for (const size of config.sizes.filter(sizeOk)) {
        for (const p of config.pages.filter((x) => pageOk(x.name))) {
          if (p.sizes && !p.sizes.some((s) => sameSize(s, size))) continue;
          specs.push({ name: `${theme}-${sizeName(size)}-${p.name}`, kind: 'page', page: p.name, theme, state: null, size, url: url(p.name), ready: p.ready, fold: p.fold, full: p.full || !!f.full });
        }
      }
    }
  }
  for (const theme of themes) {
    for (const size of config.sizes.filter(sizeOk)) {
      for (const st of config.states) {
        if (f.state?.length && !f.state.includes(st.name)) continue;
        if (!pageOk(st.page) || (st.themes && !st.themes.includes(theme))) continue;
        if (st.sizes && !st.sizes.some((s) => sameSize(s, size))) continue;
        const p = /** @type {import('./config.mjs').PageSpec} */ (config.pages.find((x) => x.name === st.page));
        // States are named `<page>-<state>`; a state already named after its page keeps its own name.
        const label = st.name.startsWith(`${p.name}-`) ? st.name : `${p.name}-${st.name}`;
        specs.push({ name: `${theme}-${sizeName(size)}-${label}`, kind: 'state', page: p.name, theme, state: st, size, url: url(p.name), ready: p.ready, fold: p.fold, full: p.full || !!f.full });
      }
    }
  }
  return specs;
}

/**
 * @param {Size} a
 * @param {Size} b
 */
const sameSize = (a, b) => a.width === b.width && a.height === b.height && a.dpr === b.dpr;

/**
 * Turns a Playwright error into one readable line: the first line of its message, without the call log.
 * @param {unknown} err
 */
function errorLine(err) {
  const msg = String(/** @type {Error} */ (err)?.message ?? err);
  return msg.split('\n')[0].replace(/\s+/g, ' ').slice(0, 300);
}

/**
 * Waits until no finite animation or transition runs. A focus ring or hover colour started by a state's key press
 * is a transition, and a shot taken halfway shows a colour between the two (seen on a nav focus ring).
 * Infinite animations are left to the screenshot's `animations: 'disabled'`.
 * @param {import('playwright-core').Page} page
 * @param {number} [timeout]
 * @returns {Promise<boolean>} false on timeout
 */
async function transitionsDone(page, timeout = 2000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const running = await page.evaluate(() =>
      document.getAnimations().filter((a) => a.playState === 'running' && Number.isFinite(a.effect?.getComputedTiming().endTime ?? Infinity)).length,
    );
    if (!running) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

/**
 * Boxes of the diff mask selectors (config diffMask, --diff-mask, --diff-below) for diff.mjs: a Box, or a Box[] when
 * several elements match. Taken before the screenshot, at scroll 0, so viewport and page coordinates agree.
 * @param {import('playwright-core').Page} page
 * @param {string[]} selectors
 * @returns {Promise<Record<string, import('./types.mjs').Box|import('./types.mjs').Box[]>>}
 */
async function maskBoxes(page, selectors) {
  /** @type {Record<string, import('./types.mjs').Box|import('./types.mjs').Box[]>} */
  const out = {};
  for (const sel of selectors) {
    const all = await page.locator(sel).all().catch(() => []);
    const boxes = (await Promise.all(all.map((l) => l.boundingBox({ timeout: 500 }).catch(() => null)))).filter((b) => b !== null);
    if (boxes.length) out[sel] = boxes.length === 1 ? boxes[0] : boxes;
  }
  return out;
}

/**
 * Loads, settles, acts, measures and shoots one entry of the matrix. Expected failures (a ready selector that
 * never shows, a click target that is missing) become a `capture` check result on the shot instead of ending the
 * run, so one broken page does not hide the other 53.
 * @param {import('playwright-core').BrowserContext} context
 * @param {ShotSpec & { runDir: string, config: Config, flags: Record<string, any> }} spec
 * @returns {Promise<ShotRecord>}
 */
export async function captureShot(context, spec) {
  const { config, flags: f, runDir } = spec;
  const ext = f.format === 'jpeg' ? 'jpg' : 'png';
  const file = `shots/${spec.name}.${ext}`;
  const simulated = !!spec.state && Object.keys(spec.state.route).length > 0;
  /** @type {ShotRecord} */
  const record = {
    name: spec.name,
    file,
    kind: spec.kind,
    page: spec.page,
    theme: spec.theme,
    state: spec.state?.name ?? null,
    size: spec.size,
    url: spec.url,
    scale: f.devicePixels ? 'device' : 'css',
    full: spec.full,
    simulated,
    aria: null,
    measure: null,
    timings: { loadMs: 0, settleMs: 0, shotMs: 0 },
  };
  const checkOptions = {
    levels: Object.fromEntries(Object.entries(config.checks).filter(([, v]) => ['error', 'warn', 'off'].includes(/** @type {string} */ (v)))),
    minFont: config.checks.minFont,
    ids: config.checks.ids,
    console: config.checks.console,
    fold: spec.fold,
    axe: f.axe,
  };
  const page = await context.newPage();
  const watch = watchPage(page, checkOptions);
  let step = 'load';
  try {
    for (const [pattern, r] of Object.entries(spec.state?.route ?? {})) {
      const body = r.file ? await readFile(configPath(config, r.file)) : undefined;
      await page.route(pattern, (route) =>
        r.json !== undefined
          ? route.fulfill({ status: r.status ?? 200, json: r.json })
          : route.fulfill({ status: r.status ?? 200, body: body ?? r.body ?? '', contentType: r.contentType ?? (r.file?.endsWith('.json') ? 'application/json' : undefined) }),
      );
    }
    if (spec.state?.emulateMedia) await page.emulateMedia(spec.state.emulateMedia);
    let t = Date.now();
    await page.goto(spec.url, { waitUntil: 'load', timeout: 30_000 });
    record.timings.loadMs = Date.now() - t;
    t = Date.now();
    step = 'ready';
    const settled = await settle(page, spec.ready);
    if (spec.state) {
      step = 'state actions';
      await applyActions(page, spec.state.actions);
      // A click may start a fetch, so the page's own ready check runs again unless the state names its own.
      const again = await settle(page, spec.state.ready ?? spec.ready);
      settled.warnings.push(...again.warnings);
      if (!(await transitionsDone(page))) settled.warnings.push('transitions still running after 2000 ms');
    }
    record.timings.settleMs = Date.now() - t;
    step = 'beforeShot hook';
    await config.hooks.beforeShot?.(page, { ...record });
    await applyReplace(page, config.replace);

    step = 'measure';
    // measure() merges the console, page-error and request results of the watch handle.
    const m = await measure(page, { ...checkOptions, watch });
    for (const w of settled.warnings) m.results.push({ check: 'settle', level: 'warn', selector: null, value: null, message: w });
    // Recorded on every run, not only with --baseline: this run may be the baseline of the next one.
    const masks = [...new Set([...config.diffMask, ...(f.diffMask ?? []), ...(f.diffBelow ? [f.diffBelow] : [])])];
    Object.assign(m.boxes, await maskBoxes(page, masks));
    record.measure = m;

    step = 'aria';
    const aria = await page.locator('body').ariaSnapshot({ timeout: 5_000 }).catch(() => null);
    if (aria !== null) {
      record.aria = `aria/${spec.name}.yml`;
      await writeFile(join(runDir, record.aria), aria + '\n');
    }

    step = 'screenshot';
    t = Date.now();
    const shotOpts = (/** @type {string} */ path) =>
      screenshotOptions(page, { path, devicePixels: f.devicePixels, mask: config.mask, type: f.format === 'jpeg' ? 'jpeg' : 'png' });
    if (spec.full) {
      const height = await page.evaluate(() => document.scrollingElement?.scrollHeight ?? innerHeight);
      const count = Math.min(10, Math.ceil(height / spec.size.height));
      record.tiles = [];
      for (let i = 0; i < count; i++) {
        await page.evaluate((y) => window.scrollTo(0, y), i * spec.size.height);
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        const tile = i === 0 ? file : `shots/${spec.name}-tile${i + 1}.${ext}`;
        await page.screenshot(shotOpts(join(runDir, tile)));
        if (i) record.tiles.push(tile);
      }
    } else {
      await page.screenshot(shotOpts(join(runDir, file)));
    }
    // Crops at 1:1 for flagged elements, at most five per shot. Boxes may reach outside the viewport, so the
    // clip is cut to the captured area, and a box entirely outside it gets no crop.
    if (spec.full) await page.evaluate(() => window.scrollTo(0, 0));
    let crops = 0;
    for (const r of m.results) {
      if (!r.box || crops >= 5) continue;
      const pad = 16;
      const x = Math.max(0, r.box.x - pad);
      const y = Math.max(0, r.box.y - pad);
      const clip = { x, y, width: Math.min(spec.size.width, r.box.x + r.box.width + pad) - x, height: Math.min(spec.size.height, r.box.y + r.box.height + pad) - y };
      if (clip.width < 1 || clip.height < 1) continue;
      r.crop = `crops/${spec.name}-${r.check.replace(/[^\w-]/g, '_')}-${++crops}.png`;
      await page.screenshot({ ...shotOpts(join(runDir, r.crop)), clip }).catch(() => (r.crop = undefined));
    }
    record.timings.shotMs = Date.now() - t;
  } catch (err) {
    if (err instanceof ShotsError) throw err;
    record.measure ??= { results: [], axe: null, metrics: {}, boxes: {} };
    record.measure.results.push({ check: 'capture', level: 'error', selector: null, value: step, message: `${step} failed: ${errorLine(err)}` });
    record.file = '';
  } finally {
    watch.dispose();
    await page.close().catch(() => undefined);
  }
  return record;
}

/**
 * Loads every page once in one context before the pool starts, so Vite bundles its dependencies once instead of
 * reloading pages halfway through the run. A page that does not load here ends the run with exit 3.
 * @param {import('playwright-core').Browser} browser
 * @param {Config} config
 * @param {ShotSpec[]} specs
 */
async function warmUp(browser, config, specs) {
  const first = specs[0];
  const context = await newShotContext(browser, { ...config.defaults, size: first.size, ...config.themes[first.theme] });
  try {
    const seen = new Set();
    for (const s of specs) {
      if (seen.has(s.url)) continue;
      seen.add(s.url);
      const page = await context.newPage();
      try {
        await page.goto(s.url, { waitUntil: 'load', timeout: 60_000 });
        await settle(page, s.ready, { timeout: 60_000 });
      } catch (err) {
        throw new ShotsError(`warm-up: ${s.page} (${s.url}) did not load: ${errorLine(err)}`, EXIT.SERVICE);
      } finally {
        await page.close().catch(() => undefined);
      }
    }
  } finally {
    await context.close();
  }
}

/** @type {import('./types.mjs').CommandHandler} */
export async function runCommand(ctx) {
  const f = ctx.flags;
  /** @type {Record<string, number>} */
  const stageMs = {};
  /** @template T @param {string} name @param {() => Promise<T>} fn @returns {Promise<T>} */
  const stage = async (name, fn) => {
    const t = Date.now();
    try {
      return await fn();
    } finally {
      stageMs[name] = Date.now() - t;
      ctx.log(`stage ${name}: ${(stageMs[name] / 1000).toFixed(1)} s`);
    }
  };

  const config = await loadConfig(ctx.cwd, f);
  // Before the run folder exists, so a wrong --baseline leaves nothing behind.
  const baseDir = f.baseline ? resolveRunDir(ctx.cwd, resolve(ctx.cwd, f.out), f.baseline) : null;
  const { run, dir: runDir } = await prepareRunDir(resolve(ctx.cwd, f.out), f.label);
  const logDir = join(runDir, 'logs');
  await Promise.all(['shots', 'aria', 'crops', 'logs'].map((d) => mkdir(join(runDir, d), { recursive: true })));
  // In the run folder, which prepareRunDir just created: nothing of the user or of another run can be in it.
  const tmp = join(runDir, 'tmp');
  const sctx = { cwd: ctx.cwd, out: f.out, logDir, tmp, log: ctx.log };

  /** @type {Awaited<ReturnType<typeof startServices>> | null} */
  let services = null;
  try {
    let baseUrl = f.url;
    /** @type {Record<string, string>} */
    let vars = { data: stateDirs(ctx.cwd, f.out).data, root: ctx.cwd };
    if (!baseUrl) {
      await mkdir(tmp);
      await stage('prepare', () => prepare(config, sctx));
      services = await stage('services', () => startServices(config, sctx));
      baseUrl = services.baseUrl;
      vars = services.vars;
    }
    if (!baseUrl) throw new ShotsError('no baseUrl: set it in the config or pass --url');
    /** @type {Record<string, string>} */
    const paths = {};
    for (const p of config.pages) paths[p.name] = await pagePath(p, vars);
    const specs = buildMatrix(config, paths, baseUrl, f);
    if (!specs.length) throw new ShotsError('the filters leave no shots');
    ctx.log(`${specs.length} shots, base ${baseUrl}`);

    const manifest = baseManifest(ctx, run);
    manifest.configHash = config.hash;
    await stage('warmup', async () => {
      const browser = await launchBrowser();
      try {
        Object.assign(manifest, engineVersions(browser));
        await warmUp(browser, config, specs);
      } finally {
        await browser.close();
      }
    });

    const shots = await stage('capture', () =>
      runPool(
        specs,
        async (browser, spec) => {
          const context = await newShotContext(browser, {
            ...config.defaults,
            size: spec.size,
            colorScheme: config.themes[spec.theme]?.colorScheme,
            localStorage: { ...config.themes[spec.theme]?.localStorage, ...spec.state?.localStorage },
          });
          try {
            return await captureShot(context, { ...spec, runDir, config, flags: f });
          } finally {
            await context.close();
          }
        },
        { jobs: f.jobs },
      ),
    );

    const reviewSet = shots
      .filter((s) => s.kind === 'page' && s.file && sameSize(s.size, config.mainSize))
      .map((s) => s.name);
    manifest.shots = shots.map((s) => ({ name: s.name, file: s.file, simulated: s.simulated }));
    // diffRuns sets `diff` on each record, so report.json carries it per shot.
    const diff = baseDir
      ? await stage('diff', () => diffRuns(baseDir, runDir, { ...diffOptions(f, config.diffMask), head: { manifest, shots } }))
      : null;
    if (diff && baseDir) {
      diff.baseline = rel(ctx.cwd, baseDir);
      if (diff.refused) ctx.log(`diff refused: ${diff.refused}`);
    }
    await stage('sheets', async () => {
      const browser = await launchBrowser();
      try {
        const sheets = await makeSheets(browser, runDir, shots, { budget: f.budget });
        if (diff && !diff.refused) sheets.push(...(await makeChangedSheet(browser, runDir, diff, runDir, shots, f.budget)));
        manifest.sheets = Object.fromEntries(sheets.map((s) => [s.name, s]));
      } finally {
        await browser.close();
      }
    });
    if (services) await stage('teardown', () => /** @type {NonNullable<typeof services>} */ (services).stop());
    services = null;

    const report = buildReport(run, ctx.command, shots, { reviewSet, stageMs, diff });
    const paths2 = await writeReport(runDir, report, manifest);
    return {
      // A refused diff (other Playwright or browser) is exit 2; the shots and report are still written.
      exitCode: diffExitCode(diff) || (report.summary.failures ? EXIT.CHECK_FAILED : EXIT.OK),
      shots: shots.length,
      failures: report.summary.failures,
      warnings: report.summary.warnings,
      changed: report.summary.changed,
      report: rel(ctx.cwd, paths2.md),
    };
  } finally {
    await services?.stop();
    await rm(tmp, { recursive: true, force: true });
  }
}
