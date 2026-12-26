import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { launchBrowser, newShotContext } from '../src/browser.mjs';
import { FRAMES_LAUNCH_ARGS, frameTimes, parseDuration, prepareFrames, seekFrames, settleFrames } from '../src/frames.mjs';
import { cli, FIXTURES, readRun, scratch } from './helpers.mjs';

describe('frame times', () => {
  test('parses ms, s and plain numbers', () => {
    assert.equal(parseDuration('250ms'), 250);
    assert.equal(parseDuration('1.5s'), 1500);
    assert.equal(parseDuration('40'), 40);
    assert.throws(() => parseDuration('soon'));
  });
  test('--at is sorted and unique', () => {
    assert.deepEqual(frameTimes({ at: ['1s', '0', '250ms', '1000'] }), [0, 250, 1000]);
  });
  test('--fps with --duration includes the end', () => {
    assert.deepEqual(frameTimes({ fps: 4, duration: '1s' }), [0, 250, 500, 750, 1000]);
    assert.throws(() => frameTimes({ fps: 4 }));
  });
  test('nothing given is empty', () => assert.deepEqual(frameTimes({}), []));
});

describe('seekFrames is deterministic', () => {
  /** @type {import('playwright-core').Browser} */
  let browser;
  before(async () => (browser = await launchBrowser({ args: [...FRAMES_LAUNCH_ARGS] })));
  after(async () => browser?.close());

  const TIMES = [0, 250, 1000, 1750];

  /**
   * @param {string} fixture
   * @param {{ seed?: number, waitForFn?: string[] }} [opts]
   */
  async function shoot(fixture, opts = {}) {
    const context = await newShotContext(browser, { mode: 'frames', size: { width: 800, height: 500, dpr: 1 } });
    try {
      const page = await context.newPage();
      await prepareFrames(page, { seed: opts.seed });
      await page.goto(pathToFileURL(join(FIXTURES, 'frames', fixture)).href);
      await settleFrames(page, { waitForFn: opts.waitForFn });
      return await seekFrames(page, TIMES);
    } finally {
      await context.close();
    }
  }

  for (const [fixture, opts] of /** @type {const} */ ([
    ['css.html', {}],
    ['canvas.html', { seed: 7 }],
    ['seek.html', {}],
  ])) {
    test(`${fixture}: two runs give identical frames, and the frames move`, async () => {
      const a = await shoot(fixture, opts);
      const b = await shoot(fixture, opts);
      assert.deepEqual(a.map((f) => f.ms), TIMES);
      for (let i = 0; i < TIMES.length; i++) assert.ok(a[i].png.equals(b[i].png), `frame ${TIMES[i]} ms differs between runs`);
      assert.ok(!a[0].png.equals(a[a.length - 1].png), 'first and last frame are the same: nothing moved');
    });
  }

  test('canvas without --seed differs between runs (random stars)', async () => {
    const a = await shoot('canvas.html');
    const b = await shoot('canvas.html');
    assert.ok(!a[0].png.equals(b[0].png));
  });
});

describe('shots frames', () => {
  test('writes frames, a sheet with a cell map and a report', () => {
    const s = scratch();
    try {
      const r = cli(['frames', join(FIXTURES, 'frames', 'css.html'), '--at', '0,500ms,1s,1.5s', '--size', '800x400@1', '--label', 'f1'], s.dir);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.last, /^shots: 4 shots, 0 failures, report \.shots\/f1\/report\.md$/);
      const run = join(s.dir, '.shots', 'f1');
      for (const ms of ['0000', '0500', '1000', '1500']) assert.ok(existsSync(join(run, 'frames', `light-800x400-css-${ms}.png`)), ms);
      const { manifest, report } = readRun(run);
      const sheet = manifest.sheets['frames-light-800x400-css'];
      assert.ok(sheet && existsSync(join(run, sheet.file)));
      assert.equal(sheet.cells.A1, 'light-800x400-css-0000');
      assert.equal(report.shots[1].frameMs, 500);
      assert.equal(report.shots[1].kind, 'frame');
    } finally {
      s.cleanup();
    }
  });

  test('refuses without frame times', () => {
    const s = scratch();
    try {
      const r = cli(['frames', join(FIXTURES, 'frames', 'css.html')], s.dir);
      assert.equal(r.code, 2);
      assert.match(r.last, /--at or --fps/);
    } finally {
      s.cleanup();
    }
  });
});
