// `shots run` end to end on a small static page through a config with a file:// baseUrl: --baseline, mask boxes
// and the changed-only sheet. Starts a browser.
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import { cli, readRun, scratch } from './helpers.mjs';

const SHOT = 'light-400x300-home';
/** @param {{ label?: string, title?: string }} [o] */
const page = ({ label = 'Go', title = 'Hello' } = {}) =>
  `<!doctype html><html lang="en"><title>t</title><style>body{font:16px sans-serif}</style>` +
  `<main><h1>${title}</h1><p class="m">one</p><p class="m">two</p><button aria-label="${label}">Go</button></main>`;

/** @type {ReturnType<typeof scratch>} */
let s;
before(() => {
  s = scratch();
  writeFileSync(join(s.dir, 'index.html'), page());
  writeFileSync(
    join(s.dir, 'shots.config.mjs'),
    `export const shotsVersion = 1;
export default {
  baseUrl: ${JSON.stringify(pathToFileURL(s.dir).href + '/')},
  sizes: ['400x300@1'],
  themes: { light: { colorScheme: 'light' } },
  pages: { home: 'index.html' },
  diffMask: ['.m'],
};
`,
  );
});
after(() => s.cleanup());
const run = (/** @type {string} */ label) => readRun(join(s.dir, '.shots', label));

test('run records mask boxes, a Box[] when several elements match', () => {
  const r = cli(['run', '--label', 'r1', '--diff-below', 'h1'], s.dir);
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.last, /changed vs baseline/);
  const boxes = run('r1').report.shots[0].measure.boxes;
  assert.equal(boxes['.m'].length, 2, JSON.stringify(boxes));
  assert.ok(boxes.h1.width > 0, JSON.stringify(boxes));
});

test('--baseline: an unchanged page is 0 changed with a clean diff', () => {
  const r = cli(['run', '--label', 'r2', '--baseline', 'r1'], s.dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.last, /, 0 changed vs baseline, report \.shots\/r2\/report\.md$/);
  const { report, md } = run('r2');
  assert.equal(report.diff.baseline, '.shots/r1');
  assert.equal(report.shots[0].diff.status, 'same');
  assert.doesNotMatch(md, /^- (changed|text|added|removed) /m);
});

test('--baseline: same pixels with another accessible name count as text', () => {
  writeFileSync(join(s.dir, 'index.html'), page({ label: 'Start' }));
  const r = cli(['run', '--label', 'r3', '--baseline', 'r1'], s.dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.last, /1 changed vs baseline/);
  assert.match(run('r3').md, new RegExp(`- text ${SHOT}: aria snapshot changed, pixels the same`));
});

test('--baseline: changed pixels give a diff image and the changed-only sheet', () => {
  writeFileSync(join(s.dir, 'index.html'), page({ title: 'Hello there' }));
  const r = cli(['run', '--label', 'r4', '--baseline', 'r1'], s.dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.last, /1 changed vs baseline/);
  const { report, manifest } = run('r4');
  assert.equal(report.shots[0].diff.status, 'changed');
  assert.ok(existsSync(join(s.dir, '.shots', 'r4', report.shots[0].diff.file)));
  assert.deepEqual(manifest.sheets.changed.cells, { A1: SHOT });
  // Masking the title leaves no changed pixels; its new text still shows in the aria snapshot.
  const masked = cli(['run', '--label', 'r5', '--baseline', 'r1', '--diff-mask', 'h1'], s.dir);
  assert.equal(masked.code, 0, masked.stderr);
  const d = run('r5').report.shots[0].diff;
  assert.deepEqual([d.status, d.pixels], ['text', 0]);
});

test('--baseline that is not a run folder: exit 2 and no run folder', () => {
  const r = cli(['run', '--label', 'r6', '--baseline', 'nope'], s.dir);
  assert.equal(r.code, 2);
  assert.match(r.last, /nope is not a run folder/);
  assert.equal(existsSync(join(s.dir, '.shots', 'r6')), false);
});
