// Run folder, report.md, report.json and manifest.json.
import { execFileSync } from 'node:child_process';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join, relative, sep } from 'node:path';
import { engineVersions } from './browser.mjs';
import { SCHEMA_VERSION, ShotsError } from './types.mjs';

/** @typedef {import('./types.mjs').Report} Report */
/** @typedef {import('./types.mjs').Manifest} Manifest */
/** @typedef {import('./types.mjs').CommandContext} CommandContext */

const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Creates .shots/<run>: the --label, else r<N> with the next free number. mkdir without `recursive` fails on an
 * existing folder, so two runs started at once never share one.
 * @param {string} outDir
 * @param {string} [label]
 * @returns {Promise<{ run: string, dir: string }>}
 */
export async function prepareRunDir(outDir, label) {
  await mkdir(outDir, { recursive: true });
  if (label) {
    if (!LABEL.test(label)) throw new ShotsError(`bad --label "${label}": use letters, digits, dot, dash, underscore`);
    try {
      await mkdir(join(outDir, label));
    } catch (err) {
      if (/** @type {any} */ (err).code === 'EEXIST') throw new ShotsError(`run folder ${join(outDir, label)} exists; pick another --label`);
      throw err;
    }
    return { run: label, dir: join(outDir, label) };
  }
  for (let attempt = 0; attempt < 20; attempt++) {
    const used = (await readdir(outDir)).map((n) => /^r(\d+)$/.exec(n)?.[1]).filter(Boolean).map(Number);
    const run = `r${Math.max(0, ...used) + 1}`;
    try {
      await mkdir(join(outDir, run));
      return { run, dir: join(outDir, run) };
    } catch (err) {
      if (/** @type {any} */ (err).code !== 'EEXIST') throw err;
    }
  }
  throw new ShotsError(`could not create a run folder in ${outDir}`);
}

/**
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string|null}
 */
function git(cwd, args) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
  } catch {
    return null;
  }
}

/**
 * The parts of manifest.json known before any shot. A wrapper that copies the engine without .git can pass its commit in
 * SHOTS_ENGINE_COMMIT.
 * @param {CommandContext} ctx
 * @param {string} run
 * @param {import('playwright-core').Browser} [browser]
 * @returns {Manifest}
 */
export function baseManifest(ctx, run, browser) {
  const commit = git(ctx.cwd, ['rev-parse', 'HEAD']);
  const status = commit === null ? null : git(ctx.cwd, ['status', '--porcelain', '--untracked-files=no']);
  return {
    schema: SCHEMA_VERSION,
    run,
    createdAt: new Date().toISOString(),
    command: ctx.command,
    argv: ctx.argv,
    options: ctx.flags,
    project: { dir: ctx.cwd, commit, dirty: status === null ? null : status.length > 0 },
    engine: { version: ctx.engineVersion, commit: process.env.SHOTS_ENGINE_COMMIT || git(ctx.engineDir, ['rev-parse', 'HEAD']) },
    host: { name: os.hostname(), os: `${os.type()} ${os.release()}`, platform: process.platform, arch: process.arch, release: os.release(), node: process.version },
    ...engineVersions(browser),
    configHash: null,
    sheets: {},
    shots: [],
  };
}

/**
 * @param {string} run
 * @param {string} command
 * @returns {Report}
 */
export function emptyReport(run, command) {
  return {
    schema: SCHEMA_VERSION,
    run,
    command,
    summary: { shots: 0, failures: 0, warnings: 0, changed: null, axeIncomplete: 0 },
    failures: [],
    shots: [],
    reviewSet: [],
    diff: null,
    stageMs: {},
    notes: [],
  };
}

/** Without :nth-of-type(n) and :nth-child(n), the ticks of one chart axis share one selector. @param {string|null} sel */
const shape = (sel) => sel?.replace(/:nth-(?:of-type|child)\(\d+\)/g, '') ?? null;

/**
 * Groups check results by check, level, value and selector without sibling indices, so one defect on 54 shots and
 * on 7 axis ticks is one entry with a count. report.json keeps every result per shot.
 * @param {import('./types.mjs').ShotRecord[]} shots
 * @returns {import('./types.mjs').FailureGroup[]}
 */
export function groupFailures(shots) {
  /** @type {Map<string, import('./types.mjs').FailureGroup>} */
  const groups = new Map();
  for (const shot of shots) {
    for (const r of shot.measure?.results ?? []) {
      const selector = shape(r.selector);
      const key = JSON.stringify([r.check, r.level, selector, r.value]);
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { check: r.check, level: r.level, selector, value: r.value, message: r.message, shots: [], count: 0 }));
      g.count++;
      if (!g.shots.includes(shot.name)) g.shots.push(shot.name);
    }
  }
  // measure.mjs cuts a selector as soon as it is unique, so ticks of one axis come out as `axis > tick > text` and
  // `tick > text`; the longer one folds into the shorter one it ends with.
  const list = [...groups.values()].sort((a, b) => (a.selector?.length ?? 0) - (b.selector?.length ?? 0));
  const kept = [];
  for (const g of list) {
    const into = g.selector && kept.find((k) => k.selector && k.check === g.check && k.level === g.level && k.value === g.value && g.selector?.endsWith(` > ${k.selector}`));
    if (!into) {
      kept.push(g);
      continue;
    }
    into.count += g.count;
    for (const s of g.shots) if (!into.shots.includes(s)) into.shots.push(s);
  }
  // Errors first, then the groups that hit the most shots.
  return kept.sort((a, b) => (a.level === b.level ? b.shots.length - a.shots.length : a.level === 'error' ? -1 : 1));
}

/**
 * The full report of a run from its shot records.
 * @param {string} run
 * @param {string} command
 * @param {import('./types.mjs').ShotRecord[]} shots
 * @param {{ reviewSet?: string[], stageMs?: Record<string, number>, diff?: import('./types.mjs').DiffReport|null,
 *   notes?: string[], unit?: string, count?: number }} [extra]
 * @returns {Report}
 */
export function buildReport(run, command, shots, extra = {}) {
  const failures = groupFailures(shots);
  const diff = extra.diff ?? null;
  return {
    schema: SCHEMA_VERSION,
    run,
    command,
    summary: {
      shots: shots.length,
      failures: failures.filter((f) => f.level === 'error').length,
      warnings: failures.filter((f) => f.level === 'warn').length,
      changed: diff && !diff.refused ? diff.shots.filter((d) => d.status !== 'same').length : null,
      axeIncomplete: shots.reduce((n, s) => n + (s.measure?.axe?.incomplete ?? 0), 0),
    },
    failures,
    shots,
    reviewSet: extra.reviewSet ?? [],
    diff,
    stageMs: extra.stageMs ?? {},
    notes: extra.notes ?? [],
    ...(extra.unit ? { unit: extra.unit, count: extra.count ?? shots.length } : {}),
  };
}

/**
 * report.md lists only failures and changes, plus one line that says what to look at; a clean run is two lines
 * under the header.
 * @param {Report} report
 * @returns {string}
 */
export function renderReportMd(report) {
  const s = report.summary;
  const changed = s.changed === null ? '' : `, ${s.changed} changed vs baseline`;
  const unit = report.unit && report.count === 1 ? report.unit.replace(/s$/, '') : report.unit ?? 'shots';
  const head = `# shots ${report.run}: ${report.count ?? s.shots} ${unit}, ${s.failures} failures, ${s.warnings} warnings${changed}`;
  const lines = report.failures.map((f) => {
    const count = f.count > f.shots.length ? ` (${f.count} elements in ${f.shots.length} shots)` : '';
    return `- ${f.level} ${f.check} ${f.selector ?? '(page)'} ${f.value ?? ''}${count}: ${f.message} [${f.shots.join(', ')}]`;
  });
  const d = report.diff;
  if (d) {
    if (d.refused) lines.push(`- diff refused against ${d.baseline}: ${d.refused}`);
    for (const w of d.warnings) lines.push(`- diff warning: ${w}`);
    for (const c of d.shots.filter((x) => x.status !== 'same')) {
      if (c.status === 'text') {
        lines.push(`- text ${c.shot}: aria snapshot changed, pixels the same`);
        continue;
      }
      const size = c.resized ? `, size ${c.sizeA?.width}x${c.sizeA?.height} -> ${c.sizeB?.width}x${c.sizeB?.height}` : '';
      lines.push(`- ${c.status} ${c.shot}: ${c.pixels} px${size}${c.file ? ` (${c.file})` : ''}`);
    }
    if (d.changedSheet) lines.push(`- changed-only sheet: ${d.changedSheet}`);
    if (d.aria) lines.push(`- aria diff: ${d.aria.file} (${d.aria.lines} lines, ${d.aria.more} more)`);
  }
  // axe `incomplete` means axe could not decide (text on gradients, images); counted, never a failure.
  const undecided = report.shots.filter((x) => x.measure?.axe?.incomplete).length;
  const foot = [
    s.axeIncomplete ? `axe could not decide ${s.axeIncomplete} elements on ${undecided} shots (\`measure.axe\` per shot in report.json).` : '',
    report.reviewSet.length ? `Look at: review set (${report.reviewSet.length} shots, \`reviewSet\` in report.json), then sheets/ (cell map in manifest.json).` : '',
  ].filter(Boolean).join('\n');
  const body = lines.length ? lines.join('\n') : 'Clean: no failures, no warnings.';
  // Notes (doc, drawio) say what was looked at: pages, hidden slides, fonts, files written next to the source.
  const notes = report.notes?.length ? `\n\n${report.notes.join('\n')}` : '';
  return `${head}\n\n${body}${foot ? `${lines.length ? '\n\n' : '\n'}${foot}` : ''}${notes}\n`;
}

/**
 * @param {string} runDir
 * @param {Report} report
 * @param {Manifest} manifest
 * @returns {Promise<{ md: string, json: string, manifest: string }>}
 */
export async function writeReport(runDir, report, manifest) {
  const paths = { md: join(runDir, 'report.md'), json: join(runDir, 'report.json'), manifest: join(runDir, 'manifest.json') };
  await writeFile(paths.json, JSON.stringify(report, null, 2) + '\n');
  await writeFile(paths.manifest, JSON.stringify(manifest, null, 2) + '\n');
  await writeFile(paths.md, renderReportMd(report));
  return paths;
}

/**
 * A relative path with forward slashes on every platform: agents paste these paths into a POSIX shell, sheets use them
 * in HTML, and runs from two hosts stay comparable.
 * @param {string} cwd
 * @param {string} path
 */
export function rel(cwd, path) {
  return relative(cwd, path).split(sep).join('/') || '.';
}
