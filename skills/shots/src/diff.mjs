// Diff against a previous run. Pixels with pixelmatch, aria snapshots as text.
// Two entry points: `shots diff <a> <b>` writes a new run folder, and capture's --baseline calls diffRuns with the
// run it is writing. Diffs run one after the other.
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';
import { launchBrowser } from './browser.mjs';
import { baseManifest, emptyReport, prepareRunDir, rel, writeReport } from './report.mjs';
import { makeSheets } from './sheet.mjs';
import { EXIT, ShotsError } from './types.mjs';

/** @typedef {import('./types.mjs').FlagSpec} FlagSpec */
/** @typedef {import('./types.mjs').Box} Box */
/** @typedef {import('./types.mjs').ShotDiff} ShotDiff */
/** @typedef {import('./types.mjs').DiffReport} DiffReport */
/** @typedef {import('./types.mjs').Manifest} Manifest */
/** @typedef {import('./types.mjs').ShotRecord} ShotRecord */
/** @typedef {import('./types.mjs').SheetRecord} SheetRecord */

// Owns its flags; cli.mjs collects them. No `commands`, so they work with every command that takes --baseline.
/** @type {FlagSpec[]} */
export const flags = [
  { name: 'diff-below', type: 'string', placeholder: '<sel>', description: 'diff only below this element, e.g. a header that is meant to change' },
  { name: 'diff-mask', type: 'list', placeholder: '<sel,...>', description: 'leave these elements out of the diff (adds to config diffMask)' },
];

/**
 * @typedef {Object} DiffOptions
 * @property {string[]} [mask]        selectors whose boxes are left out (config diffMask and --diff-mask)
 * @property {string|null} [below]    --diff-below: everything above the bottom of this element is left out
 * @property {number} [threshold]     pixelmatch threshold (HyAB distance in OKLab), default 0.02
 * @property {number} [ariaMaxLines]  per shot in aria-diff.md, default 30
 * @property {string} [outDir]        where diff/, crops/ and aria-diff.md go; default the head run folder
 * @property {{ manifest: Manifest, shots: ShotRecord[] }} [head]   the run capture is writing, before its files exist
 */

/** @typedef {{ dir: string, manifest: Manifest, shots: Map<string, ShotRecord> }} Run */

// 0.05 missed a border token change (#ccd -> #cce) and a shadow alpha change on real renders at DPR 1 and 2;
// 0.02 is about one just-noticeable difference in OKLab. Same-host renders are identical, so it adds no noise.
const THRESHOLD = 0.02;
const ARIA_MAX_LINES = 30;
/** Padding colour: opaque magenta differs from any real page, so a size change always counts as changed pixels. */
const PAD = [255, 0, 255, 255];
const DIFF_COLOR = /** @type {[number, number, number]} */ ([255, 0, 0]);
const DIFF_COLOR_ALT = /** @type {[number, number, number]} */ ([0, 110, 255]);
const MASK_TINT = [190, 205, 255, 255];
/** Changed pixels are grouped on a grid of CELL px; cells up to MERGE cells apart form one region. */
const CELL = 8;
const MERGE = 2;
/** More regions than this means a broad change: one crop of the whole changed area says more than many small ones. */
const MAX_REGIONS = 8;
const CROP_MARGIN = 16;
/** Two halves side by side stay within Claude's 2576 px long edge. */
const CROP_MAX = { width: 1280, height: 1440 };

/**
 * Refuses when Playwright or browser versions differ, because pixels and aria output change between them;
 * warns when hosts differ, because fonts differ per host.
 * @param {Manifest} a @param {Manifest} b @returns {{ refused: string|null, warnings: string[] }}
 */
export function compareManifests(a, b) {
  /** @type {string[]} */
  const refusals = [];
  const pa = a.playwright?.version ?? null;
  const pb = b.playwright?.version ?? null;
  if (pa !== pb) refusals.push(`playwright ${pa} vs ${pb}`);
  if ((a.browser?.build ?? null) !== (b.browser?.build ?? null)) refusals.push(`browser build ${a.browser?.build} vs ${b.browser?.build}`);
  // The version is null until a browser was launched (report.mjs baseManifest), so only two known versions count.
  const va = a.browser?.version;
  const vb = b.browser?.version;
  if (va && vb && va !== vb) refusals.push(`browser ${va} vs ${vb}`);
  const warnings = [];
  if (a.host?.name !== b.host?.name) warnings.push(`hosts differ: ${a.host?.name} vs ${b.host?.name}`);
  else if (a.host?.os !== b.host?.os) warnings.push(`host OS differs: ${a.host?.os} vs ${b.host?.os}`);
  return { refused: refusals.length ? refusals.join(', ') : null, warnings };
}

/** A version mismatch is a usage error; changes alone are reported, not failed. @param {DiffReport|null} diff */
export function diffExitCode(diff) {
  return diff?.refused ? EXIT.USAGE : EXIT.OK;
}

/** @param {DiffReport} diff */
export function countChanged(diff) {
  return diff.shots.filter((s) => s.status !== 'same').length;
}

/** DiffOptions from parsed flags plus the config's `diffMask`. @param {Record<string, any>} flags @param {string[]} [configMask] @returns {DiffOptions} */
export function diffOptions(flags, configMask = []) {
  return { mask: [...configMask, ...(flags.diffMask ?? [])], below: flags.diffBelow ?? null };
}

/** A run folder as a path, else as a name under --out (`shots diff r1 r2`). @param {string} cwd @param {string} outDir @param {string} arg */
export function resolveRunDir(cwd, outDir, arg) {
  const direct = resolve(cwd, arg);
  if (existsSync(join(direct, 'manifest.json'))) return direct;
  const named = resolve(outDir, arg);
  if (existsSync(join(named, 'manifest.json'))) return named;
  throw new ShotsError(`${arg} is not a run folder (no manifest.json in ${direct} or ${named})`);
}

/** @param {string} path */
async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (err) {
    if (/** @type {any} */ (err).code === 'ENOENT') return null;
    throw new ShotsError(`cannot read ${path}: ${/** @type {Error} */ (err).message}`);
  }
}

/**
 * Shots of a run: the manifest's list, completed by report.json's records (size, scale, aria, element boxes).
 * @param {Manifest} manifest @param {ShotRecord[]} records @returns {Map<string, ShotRecord>}
 */
function shotMap(manifest, records) {
  const byName = new Map(records.map((r) => [r.name, r]));
  const list = manifest.shots?.length ? manifest.shots : records;
  return new Map(list.map((s) => [s.name, /** @type {ShotRecord} */ ({ ...byName.get(s.name), ...s })]));
}

/** @param {string} dir @returns {Promise<Run>} */
export async function loadRun(dir) {
  const manifest = await readJson(join(dir, 'manifest.json'));
  if (!manifest) throw new ShotsError(`${dir} is not a run folder (no manifest.json)`);
  const report = await readJson(join(dir, 'report.json'));
  return { dir, manifest, shots: shotMap(manifest, report?.shots ?? []) };
}

/** @param {PNG} png @param {number} width @param {number} height @returns {Buffer} */
function padTo(png, width, height) {
  if (png.width === width && png.height === height) return png.data;
  const out = Buffer.alloc(width * height * 4);
  for (let i = 0; i < out.length; i += 4) out.set(PAD, i);
  for (let y = 0; y < png.height; y++) png.data.copy(out, y * width * 4, y * png.width * 4, (y + 1) * png.width * 4);
  return out;
}

/** @param {Box[]} boxes in image pixels @param {number} width @param {number} height */
function ignoreMask(boxes, width, height) {
  if (!boxes.length) return undefined;
  const mask = new Uint8Array(width * height);
  for (const b of boxes) {
    const x0 = Math.max(0, Math.floor(b.x));
    const y0 = Math.max(0, Math.floor(b.y));
    const x1 = Math.min(width, Math.ceil(b.x + b.width));
    const y1 = Math.min(height, Math.ceil(b.y + b.height));
    for (let y = y0; y < y1; y++) mask.fill(1, y * width + x0, y * width + Math.max(x0, x1));
  }
  return mask;
}

/**
 * Bounding boxes of changed pixels, read back from pixelmatch's output: only counted differences get DIFF_COLOR or
 * DIFF_COLOR_ALT; unchanged pixels are drawn grey and anti-aliasing yellow.
 * @param {Buffer} out @param {number} width @param {number} height @returns {Box[]}
 */
export function findRegions(out, width, height) {
  const cols = Math.ceil(width / CELL);
  const rows = Math.ceil(height / CELL);
  const n = cols * rows;
  const minX = new Int32Array(n).fill(-1);
  const minY = new Int32Array(n);
  const maxX = new Int32Array(n);
  const maxY = new Int32Array(n);
  const isDiff = (/** @type {number} */ p) =>
    (out[p] === DIFF_COLOR[0] && out[p + 1] === DIFF_COLOR[1] && out[p + 2] === DIFF_COLOR[2]) ||
    (out[p] === DIFF_COLOR_ALT[0] && out[p + 1] === DIFF_COLOR_ALT[1] && out[p + 2] === DIFF_COLOR_ALT[2]);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!isDiff((y * width + x) * 4)) continue;
      const c = ((y / CELL) | 0) * cols + ((x / CELL) | 0);
      if (minX[c] < 0) [minX[c], minY[c], maxX[c], maxY[c]] = [x, y, x, y];
      else {
        minX[c] = Math.min(minX[c], x);
        maxX[c] = Math.max(maxX[c], x);
        maxY[c] = y; // rows are scanned top to bottom
      }
    }
  }
  const seen = new Uint8Array(n);
  /** @type {Box[]} */
  const regions = [];
  for (let start = 0; start < n; start++) {
    if (minX[start] < 0 || seen[start]) continue;
    const box = { x0: Infinity, y0: Infinity, x1: -1, y1: -1 };
    const stack = [start];
    seen[start] = 1;
    while (stack.length) {
      const c = /** @type {number} */ (stack.pop());
      box.x0 = Math.min(box.x0, minX[c]);
      box.y0 = Math.min(box.y0, minY[c]);
      box.x1 = Math.max(box.x1, maxX[c]);
      box.y1 = Math.max(box.y1, maxY[c]);
      const cx = c % cols;
      const cy = (c / cols) | 0;
      for (let ny = Math.max(0, cy - MERGE); ny <= Math.min(rows - 1, cy + MERGE); ny++) {
        for (let nx = Math.max(0, cx - MERGE); nx <= Math.min(cols - 1, cx + MERGE); nx++) {
          const k = ny * cols + nx;
          if (minX[k] >= 0 && !seen[k]) {
            seen[k] = 1;
            stack.push(k);
          }
        }
      }
    }
    regions.push({ x: box.x0, y: box.y0, width: box.x1 - box.x0 + 1, height: box.y1 - box.y0 + 1 });
  }
  if (regions.length <= MAX_REGIONS) return regions;
  const x = Math.min(...regions.map((r) => r.x));
  const y = Math.min(...regions.map((r) => r.y));
  return [{ x, y, width: Math.max(...regions.map((r) => r.x + r.width)) - x, height: Math.max(...regions.map((r) => r.y + r.height)) - y }];
}

/**
 * Before and after of one region side by side at 1:1, so a reviewer sees both without opening the full shots.
 * @param {Buffer} a @param {Buffer} b @param {number} width of both padded images @param {number} height
 * @param {Box} region @param {string} path
 */
async function writeCrop(a, b, width, height, region, path) {
  const x0 = Math.max(0, region.x - CROP_MARGIN);
  const y0 = Math.max(0, region.y - CROP_MARGIN);
  const w = Math.min(width, region.x + region.width + CROP_MARGIN, x0 + CROP_MAX.width) - x0;
  const h = Math.min(height, region.y + region.height + CROP_MARGIN, y0 + CROP_MAX.height) - y0;
  const gap = 4;
  const png = new PNG({ width: w * 2 + gap, height: h });
  png.data.fill(128);
  for (let y = 0; y < h; y++) {
    const src = ((y0 + y) * width + x0) * 4;
    a.copy(png.data, y * png.width * 4, src, src + w * 4);
    b.copy(png.data, (y * png.width + w + gap) * 4, src, src + w * 4);
  }
  await writeFile(path, PNG.sync.write(png));
}

/**
 * Pixel diff of two PNGs; pads the smaller one and writes the diff image and crops when they differ.
 * @param {string} aPath @param {string} bPath @param {string} outPath diff image
 * @param {{ boxes?: Box[], threshold?: number, shot?: string, runDir?: string }} [options]
 *   `boxes` are masked areas in image pixels; crops go to <runDir>/crops/<shot>-diff-<n>.png when runDir is given
 * @returns {Promise<ShotDiff>}
 */
export async function diffImages(aPath, bPath, outPath, options = {}) {
  const [pa, pb] = await Promise.all([aPath, bPath].map(async (p) => PNG.sync.read(await readFile(p))));
  const width = Math.max(pa.width, pb.width);
  const height = Math.max(pa.height, pb.height);
  const a = padTo(pa, width, height);
  const b = padTo(pb, width, height);
  const resized = pa.width !== pb.width || pa.height !== pb.height;
  const mask = ignoreMask(options.boxes ?? [], width, height);
  const out = Buffer.alloc(width * height * 4);
  const threshold = options.threshold ?? THRESHOLD;
  const pixels = pixelmatch(a, b, out, width, height, { threshold, diffColor: DIFF_COLOR, diffColorAlt: DIFF_COLOR_ALT, ignoreMask: mask });
  const shot = options.shot ?? '';
  const status = pixels > 0 || resized ? 'changed' : 'same';
  const [sizeA, sizeB] = [pa, pb].map((p) => ({ width: p.width, height: p.height }));
  /** @type {ShotDiff} */
  const result = { shot, status, pixels, ratio: pixels / (width * height), sizeA, sizeB, resized, file: null, regions: [], crops: [] };
  if (result.status === 'same') return result;
  if (mask) for (let i = 0; i < mask.length; i++) if (mask[i]) out.set(MASK_TINT, i * 4);
  const png = new PNG({ width, height });
  out.copy(png.data);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, PNG.sync.write(png));
  result.regions = findRegions(out, width, height);
  result.file = options.runDir ? rel(options.runDir, outPath) : outPath;
  if (!options.runDir) return result;
  await mkdir(join(options.runDir, 'crops'), { recursive: true });
  for (const [i, region] of result.regions.entries()) {
    const crop = `crops/${shot}-diff-${i + 1}.png`;
    await writeCrop(a, b, width, height, region, join(options.runDir, crop));
    result.crops.push(crop);
  }
  return result;
}

/**
 * Masked areas of one shot in image pixels. Boxes come from `measure.boxes[selector]` (CSS pixels, page coordinates,
 * a Box or a Box[] for several matches), which capture must record for every mask selector.
 * @param {ShotRecord|undefined} rec @param {DiffOptions} options @param {Set<string>} found selectors that had a box
 * @returns {Box[]}
 */
function maskBoxes(rec, options, found) {
  if (!rec) return [];
  const k = rec.scale === 'device' ? rec.size?.dpr ?? 1 : 1;
  const all = /** @type {Record<string, Box|Box[]>} */ (rec.measure?.boxes ?? {});
  const get = (/** @type {string} */ sel) => {
    const list = [all[sel] ?? []].flat();
    if (list.length) found.add(sel);
    return list;
  };
  const scale = (/** @type {Box} */ b) => ({ x: b.x * k, y: b.y * k, width: b.width * k, height: b.height * k });
  const boxes = (options.mask ?? []).flatMap(get).map(scale);
  if (options.below) {
    const list = get(options.below);
    if (list.length) boxes.push(scale({ x: 0, y: 0, width: 1e9, height: Math.max(...list.map((b) => b.y + b.height)) }));
  }
  return boxes;
}

/** Removed and added lines of one change block in pairs, so a capped diff still shows both sides of an edit. @param {string[]} gone @param {string[]} come */
function pairs(gone, come) {
  const out = [];
  for (let k = 0; k < Math.max(gone.length, come.length); k++) {
    if (k < gone.length) out.push(`- ${gone[k]}`);
    if (k < come.length) out.push(`+ ${come[k]}`);
  }
  return out;
}

/**
 * Line diff by longest common subsequence after trimming the common head and tail. A middle too large for the table
 * is one change block, which still names every changed line.
 * @param {string[]} a @param {string[]} b @returns {string[]} `- line` and `+ line`, paired per change block
 */
export function lineDiff(a, b) {
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let e = 0;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  const x = a.slice(s, a.length - e);
  const y = b.slice(s, b.length - e);
  if (x.length * y.length > 4e6) return pairs(x, y);
  const m = y.length + 1;
  const lcs = new Uint32Array((x.length + 1) * m);
  for (let i = x.length - 1; i >= 0; i--) {
    for (let j = y.length - 1; j >= 0; j--) {
      lcs[i * m + j] = x[i] === y[j] ? lcs[(i + 1) * m + j + 1] + 1 : Math.max(lcs[(i + 1) * m + j], lcs[i * m + j + 1]);
    }
  }
  const out = [];
  /** @type {string[]} */
  const gone = [];
  /** @type {string[]} */
  const come = [];
  let i = 0;
  let j = 0;
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) {
      out.push(...pairs(gone.splice(0), come.splice(0)));
      i++;
      j++;
    } else if (j >= y.length || (i < x.length && lcs[(i + 1) * m + j] >= lcs[i * m + j + 1])) gone.push(x[i++]);
    else come.push(y[j++]);
  }
  out.push(...pairs(gone, come));
  return out;
}

/** @param {string} path */
async function readLines(path) {
  if (!existsSync(path)) return null;
  return (await readFile(path, 'utf8')).replace(/\n$/, '').split('\n');
}

/**
 * aria-diff.md: aria snapshots diffed as text, capped per shot.
 * @param {Run} base @param {Run} head @param {string[]} names shots in both runs @param {string} outDir @param {number} max
 */
async function diffAria(base, head, names, outDir, max) {
  const parts = [];
  /** @type {string[]} */
  const shots = [];
  let lines = 0;
  let more = 0;
  for (const name of names) {
    const ariaPath = (/** @type {Run} */ run) => join(run.dir, run.shots.get(name)?.aria ?? `aria/${name}.yml`);
    const [a, b] = await Promise.all([readLines(ariaPath(base)), readLines(ariaPath(head))]);
    if (!a && !b) continue;
    const diff = lineDiff(a ?? [], b ?? []);
    if (!diff.length) continue;
    shots.push(name);
    const shown = diff.slice(0, max);
    lines += shown.length;
    more += diff.length - shown.length;
    const rest = diff.length > max ? `\n${diff.length - max} more lines\n` : '';
    parts.push(`## ${name}\n\n\`\`\`diff\n${shown.join('\n')}\n\`\`\`\n${rest}`);
  }
  if (!parts.length) return null;
  const file = 'aria-diff.md';
  await writeFile(join(outDir, file), `# aria diff: ${rel(outDir, base.dir)} -> ${rel(outDir, head.dir)}\n\n${parts.join('\n')}`);
  return { file, lines, more, shots };
}

/** @param {Run} base @param {Run} head @param {DiffOptions} options @returns {Promise<DiffReport>} */
async function diffLoaded(base, head, options) {
  const outDir = options.outDir ?? head.dir;
  const { refused, warnings } = compareManifests(base.manifest, head.manifest);
  /** @type {DiffReport} */
  const report = { baseline: base.dir, refused, warnings, shots: [], changedSheet: null, aria: null };
  if (refused) return report;
  const names = [...new Set([...head.shots.keys(), ...base.shots.keys()])];
  /** @type {Set<string>} */
  const found = new Set();
  const both = [];
  for (const name of names) {
    const a = base.shots.get(name);
    const b = head.shots.get(name);
    const sizeOf = (/** @type {ShotRecord|undefined} */ r) => (r?.size ? { width: r.size.width, height: r.size.height } : null);
    /** @type {ShotDiff} */
    let d = { shot: name, status: a ? 'removed' : 'added', pixels: 0, ratio: 0, sizeA: sizeOf(a), sizeB: sizeOf(b), resized: false, file: null, regions: [], crops: [] };
    if (a && b) {
      both.push(name);
      const boxes = [...maskBoxes(a, options, found), ...maskBoxes(b, options, found)];
      try {
        const opts = { boxes, threshold: options.threshold, shot: name, runDir: outDir };
        d = await diffImages(join(base.dir, a.file), join(head.dir, b.file), join(outDir, 'diff', `${name}.png`), opts);
      } catch (err) {
        // A JPEG run (--format jpeg) or a missing file must not hide the other shots' diffs.
        warnings.push(`${name}: not diffed (${/** @type {Error} */ (err).message})`);
        continue;
      }
    }
    if (b) b.diff = d;
    report.shots.push(d);
  }
  for (const sel of [...(options.mask ?? []), ...(options.below ? [options.below] : [])]) {
    if (!found.has(sel)) warnings.push(`mask "${sel}" not applied: no box recorded for it in either run`);
  }
  const aria = await diffAria(base, head, both, outDir, options.ariaMaxLines ?? ARIA_MAX_LINES);
  // A text-only change counts as changed, so it never hides behind identical pixels.
  for (const d of report.shots) if (d.status === 'same' && aria?.shots.includes(d.shot)) d.status = 'text';
  report.aria = aria && { file: aria.file, lines: aria.lines, more: aria.more };
  return report;
}

/**
 * Diffs every shot of `headDir` against the same name in `baseDir`, plus aria YAML as text. For --baseline, capture
 * passes the run it is writing as `options.head` (its manifest and shot records, files already saved), calls this
 * after the last shot and before writeReport, and puts the result in report.diff. Each head record gets its `diff`.
 * A version mismatch returns `refused` and no shots; capture should then exit with diffExitCode().
 * @param {string} baseDir @param {string} headDir @param {DiffOptions} [options] @returns {Promise<DiffReport>}
 */
export async function diffRuns(baseDir, headDir, options = {}) {
  const base = await loadRun(baseDir);
  // capture's own record objects, so the `diff` set on each lands in its report.
  const head = options.head
    ? { dir: headDir, manifest: options.head.manifest, shots: new Map(options.head.shots.map((r) => [r.name, r])) }
    : await loadRun(headDir);
  return diffLoaded(base, head, options);
}

/**
 * The changed-only sheet: changed and added shots of the head run on sheets named `changed`, through sheet.mjs.
 * Shot files are passed relative to `runDir`, so the sheet works when the head run is another folder.
 * @param {import('playwright-core').Browser} browser @param {string} runDir @param {DiffReport} diff
 * @param {string} headDir @param {ShotRecord[]} headShots @param {'claude'|'claude-std'|'gemini'} budget
 * @returns {Promise<SheetRecord[]>}
 */
export async function makeChangedSheet(browser, runDir, diff, headDir, headShots, budget) {
  const changed = new Set(diff.shots.filter((s) => s.status === 'changed' || s.status === 'added').map((s) => s.shot));
  const shots = headShots.filter((s) => changed.has(s.name)).map((s) => ({ ...s, file: rel(runDir, join(headDir, s.file)) }));
  if (!shots.length) return [];
  const sheets = await makeSheets(browser, runDir, shots, { budget, name: 'changed' });
  diff.changedSheet = sheets[0]?.file ?? null;
  return sheets;
}

/**
 * `shots diff <a> <b>`: a new run folder with report.md, report.json, diff/, crops/, aria-diff.md and the
 * changed-only sheet. Neither input folder is written to.
 * @type {import('./types.mjs').CommandHandler}
 */
export async function diffCommand(ctx) {
  if (ctx.positionals.length !== 2) throw new ShotsError('shots diff needs two run folders: shots diff <run-a> <run-b>');
  const outRoot = resolve(ctx.cwd, ctx.flags.out ?? '.shots');
  const [aDir, bDir] = ctx.positionals.map((p) => resolveRunDir(ctx.cwd, outRoot, p));
  const [base, head] = await Promise.all([loadRun(aDir), loadRun(bDir)]);
  // Refuse before creating a run folder, so a refused diff leaves nothing behind.
  const { refused } = compareManifests(base.manifest, head.manifest);
  if (refused) throw new ShotsError(`diff refused: ${refused}`, EXIT.USAGE);
  const { run, dir } = await prepareRunDir(outRoot, ctx.flags.label);
  const diff = await diffLoaded(base, head, { ...diffOptions(ctx.flags), outDir: dir });
  diff.baseline = rel(ctx.cwd, aDir);
  const changed = countChanged(diff);
  /** @type {import('playwright-core').Browser|undefined} */
  let browser;
  /** @type {SheetRecord[]} */
  let sheets = [];
  if (changed) {
    try {
      browser = await launchBrowser();
      sheets = await makeChangedSheet(browser, dir, diff, head.dir, [...head.shots.values()], ctx.flags.budget ?? 'claude');
    } catch (err) {
      // The pixel diff stands on its own; a host without the browser still gets report, diff images and crops.
      diff.warnings.push(`changed-only sheet skipped: ${/** @type {Error} */ (err).message.split('\n')[0]}`);
    } finally {
      await browser?.close();
    }
  }
  const manifest = baseManifest(ctx, run);
  manifest.sheets = Object.fromEntries(sheets.map((s) => [s.name, s]));
  const report = emptyReport(run, ctx.command);
  report.diff = diff;
  report.summary = { ...report.summary, shots: diff.shots.length, warnings: diff.warnings.length, changed };
  const paths = await writeReport(dir, report, manifest);
  return { exitCode: EXIT.OK, shots: diff.shots.length, failures: 0, warnings: diff.warnings.length, changed, report: rel(ctx.cwd, paths.md) };
}
