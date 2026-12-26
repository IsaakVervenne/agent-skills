// Tests for diff.mjs on the run folders in fixtures/diff (made by fixtures/diff/make.mjs). The CLI test with changes
// starts a browser for the changed-only sheet.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { PNG } from 'pngjs';
import { compareManifests, countChanged, diffExitCode, diffImages, diffRuns, lineDiff, loadRun } from '../src/diff.mjs';

const FIX = join(import.meta.dirname, 'fixtures', 'diff');
const CLI = join(import.meta.dirname, '..', 'src', 'cli.mjs');
const A = join(FIX, 'a');
const B = join(FIX, 'b');
const C = join(FIX, 'c');

/** @type {string} */
let tmp;
let n = 0;
before(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'shots-diff-'));
});
after(async () => {
  await rm(tmp, { recursive: true, force: true });
});
const outDir = () => join(tmp, `o${++n}`);
/** @param {import('../src/types.mjs').DiffReport} r */
const byShot = (r) => Object.fromEntries(r.shots.map((s) => [s.shot, s]));

test('manifests: versions refuse, hosts warn', async () => {
  const [a, b, c] = await Promise.all([A, B, C].map(loadRun));
  assert.deepEqual(compareManifests(a.manifest, b.manifest), { refused: null, warnings: ['hosts differ: laptop vs server'] });
  assert.equal(compareManifests(a.manifest, c.manifest).refused, 'playwright 1.64.0 vs 1.65.1');
  const otherBuild = { ...a.manifest, browser: { ...a.manifest.browser, build: '1250' } };
  assert.match(String(compareManifests(a.manifest, otherBuild).refused), /browser build 1248 vs 1250/);
  // An unlaunched browser has version null; that alone must not refuse.
  const noVersion = { ...a.manifest, browser: { ...a.manifest.browser, version: null } };
  assert.equal(compareManifests(a.manifest, noVersion).refused, null);
});

test('identical, changed, resized, added and removed shots', async () => {
  const out = outDir();
  const r = await diffRuns(A, B, { outDir: out });
  const s = byShot(r);
  assert.equal(r.refused, null);
  assert.deepEqual(Object.keys(s).sort(), ['added', 'changed', 'masked', 'removed', 'resized', 'same']);

  assert.equal(s.same.status, 'same');
  assert.equal(s.same.pixels, 0);
  assert.equal(s.same.file, null);
  assert.equal(existsSync(join(out, 'diff', 'same.png')), false);

  assert.equal(s.changed.status, 'changed');
  assert.equal(s.changed.pixels, 24);
  assert.equal(s.changed.resized, false);
  assert.deepEqual(s.changed.regions, [{ x: 10, y: 12, width: 6, height: 4 }]);
  assert.equal(s.changed.file, 'diff/changed.png');
  assert.deepEqual(s.changed.crops, ['crops/changed-diff-1.png']);
  assert.ok(existsSync(join(out, 'diff', 'changed.png')));
  assert.ok(existsSync(join(out, 'crops', 'changed-diff-1.png')));

  assert.equal(s.resized.status, 'changed');
  assert.equal(s.resized.resized, true);
  assert.deepEqual([s.resized.sizeA, s.resized.sizeB], [{ width: 40, height: 30 }, { width: 40, height: 36 }]);
  // Only the padded rows differ: the first 30 rows are the same picture.
  assert.ok(s.resized.pixels > 0 && s.resized.pixels <= 40 * 6, `pixels ${s.resized.pixels}`);
  assert.equal(s.resized.regions.length, 1);
  assert.ok(s.resized.regions[0].y >= 29, JSON.stringify(s.resized.regions));

  assert.equal(s.masked.status, 'changed', 'without a mask the clock change counts');
  assert.equal(s.added.status, 'added');
  assert.equal(s.removed.status, 'removed');
  assert.deepEqual(r.warnings, ['hosts differ: laptop vs server']);
});

test('masks by selector and --diff-below leave regions out', async () => {
  const masked = byShot(await diffRuns(A, B, { outDir: outDir(), mask: ['.clock'] })).masked;
  assert.equal(masked.status, 'same');
  assert.equal(masked.pixels, 0);
  assert.equal(byShot(await diffRuns(A, B, { outDir: outDir(), below: 'header' })).masked.status, 'same');
  // A mask must not hide changes outside its box.
  assert.equal(byShot(await diffRuns(A, B, { outDir: outDir(), mask: ['.clock'] })).changed.pixels, 24);
  const r = await diffRuns(A, B, { outDir: outDir(), mask: ['.nope'] });
  assert.ok(r.warnings.includes('mask ".nope" not applied: no box recorded for it in either run'), r.warnings.join('; '));
});

test('aria snapshots are diffed as text, capped per shot', async () => {
  const out = outDir();
  const r = await diffRuns(A, B, { outDir: out });
  // changed.yml: 40 rows edited = 80 diff lines, 30 shown; resized.yml: 2 lines; same.yml: none.
  assert.deepEqual(r.aria, { file: 'aria-diff.md', lines: 32, more: 50 });
  const md = await readFile(join(out, 'aria-diff.md'), 'utf8');
  assert.match(md, /## changed\n/);
  assert.match(md, /50 more lines/);
  assert.match(md, /- - button "Save"\n\+ - button "Save all"/);
  assert.doesNotMatch(md, /## same/);
  // Edits come in pairs, so the cap never shows only one side.
  assert.match(md, /- - listitem: row 1\n\+ - listitem: row 1!\n- - listitem: row 2\n/);
  assert.deepEqual(lineDiff(['a', 'b', 'c', 'd'], ['a', 'x', 'y', 'c', 'e']), ['- b', '+ x', '+ y', '- d', '+ e']);
});

test('a border token change (#ccd -> #cce) counts at the default threshold', async () => {
  const png = (/** @type {number} */ blue) => {
    const p = new PNG({ width: 20, height: 20 });
    for (let i = 0; i < 400; i++) p.data.set(i % 20 === 5 ? [0xcc, 0xcc, blue, 255] : [255, 255, 255, 255], i * 4);
    return PNG.sync.write(p);
  };
  const [a, b] = [join(tmp, 'border-a.png'), join(tmp, 'border-b.png')];
  await Promise.all([writeFile(a, png(0xdd)), writeFile(b, png(0xee))]);
  const d = await diffImages(a, b, join(tmp, 'border-diff.png'));
  assert.equal(d.status, 'changed');
  assert.equal(d.pixels, 20);
});

test('version mismatch refuses without diffing', async () => {
  const out = outDir();
  const r = await diffRuns(A, C, { outDir: out });
  assert.equal(r.refused, 'playwright 1.64.0 vs 1.65.1');
  assert.deepEqual(r.shots, []);
  assert.equal(diffExitCode(r), 2);
  assert.equal(existsSync(out), false);
});

test('baseline: the run capture is writing, passed in memory', async () => {
  const head = await loadRun(B);
  const shots = [...head.shots.values()];
  const r = await diffRuns(A, B, { outDir: outDir(), head: { manifest: head.manifest, shots } });
  assert.equal(byShot(r).changed.pixels, 24);
  assert.equal(shots.find((s) => s.name === 'changed')?.diff?.status, 'changed');
  assert.equal(diffExitCode(r), 0);
});

test('same pixels with a changed aria snapshot count as changed (text)', async () => {
  const head = join(tmp, 'text-head');
  await cp(A, head, { recursive: true });
  await writeFile(join(head, 'aria', 'same.yml'), '- button "Saved"\n');
  const r = await diffRuns(A, head);
  assert.equal(byShot(r).same.status, 'text');
  assert.equal(byShot(r).changed.status, 'same');
  assert.equal(countChanged(r), 1);
});

/** @param {string[]} args */
async function cli(args) {
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [CLI, ...args], { cwd: tmp });
    return { code: 0, stdout };
  } catch (err) {
    const e = /** @type {any} */ (err);
    if (typeof e.code !== 'number') throw err;
    return { code: e.code, stdout: String(e.stdout) };
  }
}
const lastLine = (/** @type {string} */ s) => s.trim().split('\n').at(-1);

test('cli: shots diff a b writes a new run folder and reports changes', async () => {
  const { code, stdout } = await cli(['diff', A, B, '--out', 'runs', '--label', 'd1']);
  assert.equal(code, 0, stdout);
  assert.match(String(lastLine(stdout)), /^shots: 6 shots, 0 failures, \d+ warnings, 5 changed vs baseline, report runs\/d1\/report\.md$/);
  const md = await readFile(join(tmp, 'runs', 'd1', 'report.md'), 'utf8');
  assert.match(md, /- changed changed: 24 px \(diff\/changed\.png\)/);
  assert.match(md, /- changed resized: \d+ px, size 40x30 -> 40x36/);
  assert.match(md, /- diff warning: hosts differ: laptop vs server/);
  assert.match(md, /- aria diff: aria-diff\.md \(32 lines, 50 more\)/);
  const report = JSON.parse(await readFile(join(tmp, 'runs', 'd1', 'report.json'), 'utf8'));
  assert.equal(report.command, 'diff');
  assert.equal(report.summary.changed, 5);
  assert.ok(existsSync(join(tmp, 'runs', 'd1', 'crops', 'changed-diff-1.png')));
  // Inputs stay untouched.
  assert.equal(existsSync(join(B, 'diff')), false);

  const masked = await cli(['diff', A, B, '--out', 'runs', '--label', 'd2', '--diff-mask', '.clock']);
  assert.match(String(lastLine(masked.stdout)), /4 changed vs baseline/);
});

test('cli: identical runs, a version mismatch and a bad folder', async () => {
  const same = await cli(['diff', A, A, '--out', 'runs', '--label', 's1']);
  assert.equal(same.code, 0);
  assert.equal(lastLine(same.stdout), 'shots: 5 shots, 0 failures, 0 changed vs baseline, report runs/s1/report.md');
  const md = await readFile(join(tmp, 'runs', 's1', 'report.md'), 'utf8');
  assert.match(md, /Clean: no failures, no warnings/);

  const refused = await cli(['diff', A, C, '--out', 'runs', '--label', 'x1']);
  assert.equal(refused.code, 2);
  assert.equal(lastLine(refused.stdout), 'shots: error: diff refused: playwright 1.64.0 vs 1.65.1');
  assert.equal(existsSync(join(tmp, 'runs', 'x1')), false);

  const missing = await cli(['diff', A, join(FIX, 'nope')]);
  assert.equal(missing.code, 2);
  assert.match(String(lastLine(missing.stdout)), /is not a run folder/);
});
