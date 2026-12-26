import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { launchBrowser } from '../src/browser.mjs';
import { imageSize } from '../src/page.mjs';
import { expandGlobs, shootSvgs } from '../src/svg.mjs';
import { cli, FIXTURES, readRun, scratch } from './helpers.mjs';

const SVG = join(FIXTURES, 'svg');

describe('expandGlobs', () => {
  test('expands a glob, a folder and a plain file, sorted and unique', async () => {
    const all = await expandGlobs(['svg/*.svg', 'svg', 'svg/clean.svg'], FIXTURES);
    assert.deepEqual(all.map((p) => p.slice(SVG.length + 1)), ['clean.svg', 'external-font.svg', 'outside.svg']);
  });
  test('a missing file, an empty glob or a folder without SVGs is a usage error', async () => {
    await assert.rejects(expandGlobs(['svg/nope.svg'], FIXTURES), /no such file/);
    await assert.rejects(expandGlobs(['svg/*.nothing'], FIXTURES), /no files match/);
    await assert.rejects(expandGlobs(['page'], FIXTURES), /no SVG files/);
  });
});

describe('shootSvgs', () => {
  /** @type {import('playwright-core').Browser} */
  let browser;
  /** @type {Record<string, import('../src/types.mjs').ShotRecord>} */
  const byPage = {};
  const s = scratch();
  before(async () => {
    browser = await launchBrowser();
    const files = await expandGlobs(['*.svg'], SVG);
    for (const rec of await shootSvgs(browser, files, { runDir: s.dir, cwd: SVG })) byPage[rec.page] = rec;
  });
  after(async () => {
    await browser?.close();
    s.cleanup();
  });

  /** @param {string} page */
  const checks = (page) => byPage[page].measure?.results.map((r) => r.check) ?? [];

  test('a clean SVG has no findings', () => {
    assert.deepEqual(checks('clean'), []);
    assert.equal(byPage.clean.measure?.metrics.minFontPx, 16);
  });
  test('text past the viewBox and small text are errors', () => {
    const results = byPage.outside.measure?.results ?? [];
    const outside = results.filter((r) => r.check === 'svg-outside');
    assert.deepEqual(outside.map((r) => r.selector), ['#cut']);
    const min = results.find((r) => r.check === 'min-font');
    assert.equal(min?.selector, '#tiny');
    assert.equal(min?.value, '7px');
  });
  test('external references are flagged', () => {
    const refs = (byPage['external-font'].measure?.results ?? []).filter((r) => r.check === 'svg-external').map((r) => r.value);
    assert.equal(refs.length, 3, JSON.stringify(refs));
    assert.ok(refs.some((v) => String(v).startsWith('https://fonts.googleapis.com/')));
    assert.ok(refs.includes('fonts/hand.woff2'));
    assert.ok(refs.includes('logo.png'));
  });
  test('shots are the <img> at the width the reader sees', () => {
    assert.deepEqual(imageSize(readFileSync(join(s.dir, byPage.clean.file))), { width: 400, height: 200 });
    assert.deepEqual(imageSize(readFileSync(join(s.dir, byPage.outside.file))), { width: 800, height: 150 });
  });
});

describe('shots svg', () => {
  test('one sheet per run, exit 1 on errors', () => {
    const s = scratch();
    try {
      const r = cli(['svg', join(SVG, '*.svg'), '--label', 's1', '--theme', 'light,dark'], s.dir);
      assert.equal(r.code, 1, r.stderr);
      assert.match(r.last, /^shots: 6 shots, 2 failures, 3 warnings, report/);
      const run = join(s.dir, '.shots', 's1');
      const { manifest, md } = readRun(run);
      assert.deepEqual(Object.keys(manifest.sheets), ['svg']);
      assert.ok(existsSync(join(run, manifest.sheets.svg.file)));
      assert.equal(Object.keys(manifest.sheets.svg.cells).length, 6);
      assert.match(md, /svg-outside #cut/);
    } finally {
      s.cleanup();
    }
  });
});
