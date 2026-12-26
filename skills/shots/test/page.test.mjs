import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { actionsFromArgv, imageSize, parseFill, slugFor, toUrl } from '../src/page.mjs';
import { layout } from '../src/sheet.mjs';
import { cli, FIXTURES, readRun, scratch } from './helpers.mjs';

const HASH = join(FIXTURES, 'page', 'hash.html');

describe('page flags', () => {
  test('--fill splits at the first = outside brackets', () => {
    assert.deepEqual(parseFill('input[name=q]=a=b'), { fill: 'input[name=q]', text: 'a=b' });
    assert.throws(() => parseFill('#name'));
  });
  test('actions keep the order they were typed in, across flags', () => {
    const argv = ['page', 'x.html', '--wait-for-fn', 'window.ok', '--click', '#a', '--fill=#n=Ada', '--press', 'Tab', '--hover', 'b', '--eval', '1', '--wait-for', '#c', '--size', '1x1'];
    assert.deepEqual(actionsFromArgv(argv), [
      { waitForFn: 'window.ok' }, { click: '#a' }, { fill: '#n', text: 'Ada' }, { press: 'Tab' }, { hover: 'b' }, { eval: '1' }, { waitFor: '#c' },
    ]);
  });
  test('files keep their hash; URLs pass through', () => {
    assert.match(toUrl('page/hash.html#s=1.2', FIXTURES), /^file:\/\/.*\/page\/hash\.html#s=1\.2$/);
    assert.equal(toUrl('http://localhost:5173/x', FIXTURES), 'http://localhost:5173/x');
    assert.throws(() => toUrl('page/missing.html', FIXTURES), /no such file/);
  });
  test('slugs include the hash, so fragments get their own names', () => {
    assert.equal(slugFor('file:///a/video.html#s=1.2'), 'video-s-1.2');
    assert.equal(slugFor('http://localhost:5173/runs?x=1'), 'localhost-5173-runs-x-1');
  });
  test('sheet layout stays inside the budget', () => {
    const L = layout(12, 1.5, { width: 2576, height: 1449 });
    assert.ok(L.width <= 2576 && L.height <= 1449, JSON.stringify(L));
    assert.equal(L.cols * L.rows >= 12, true);
  });
});

describe('shots page', () => {
  test('a fresh load per URL, also when only the hash differs', () => {
    const s = scratch();
    try {
      const r = cli(['page', `${HASH}#s=1`, `${HASH}#s=2.1`, '--wait-for-fn', 'window.pageReady', '--size', '800x500@1', '--label', 'p1'], s.dir);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.last, /^shots: 2 shots, 0 failures, report/);
      const run = join(s.dir, '.shots', 'p1');
      const a = readFileSync(join(run, 'shots', 'light-800x500-hash-s-1.png'));
      const b = readFileSync(join(run, 'shots', 'light-800x500-hash-s-2.1.png'));
      assert.ok(!a.equals(b), 'two hashes gave the same shot: the second load reused the first page');
      assert.deepEqual(imageSize(a), { width: 800, height: 500 });
      const { manifest } = readRun(run);
      assert.ok(manifest.sheets.pages, 'two shots make a sheet');
    } finally {
      s.cleanup();
    }
  });

  test('ad-hoc actions change the shot; --selector shoots one element; --full tiles', () => {
    const s = scratch();
    try {
      const base = ['page', HASH, '--wait-for-fn', 'window.pageReady', '--size', '800x500@1'];
      assert.equal(cli([...base, '--label', 'plain'], s.dir).code, 0);
      const acted = cli([...base, '--click', '#toggle', '--fill', '#name=Ada', '--hover', '#toggle', '--label', 'acted'], s.dir);
      assert.equal(acted.code, 0, acted.stderr);
      const name = 'shots/light-800x500-hash.png';
      const plain = readFileSync(join(s.dir, '.shots', 'plain', name));
      assert.ok(!plain.equals(readFileSync(join(s.dir, '.shots', 'acted', name))));

      const sel = cli([...base, '--selector', '#step', '--label', 'sel'], s.dir);
      assert.equal(sel.code, 0, sel.stderr);
      const size = imageSize(readFileSync(join(s.dir, '.shots', 'sel', name)));
      assert.ok(size.width < 800 && size.height < 100, JSON.stringify(size));

      const full = cli([...base, '--full', '--label', 'full'], s.dir);
      assert.equal(full.code, 0, full.stderr);
      const { report } = readRun(join(s.dir, '.shots', 'full'));
      assert.ok(report.shots[0].tiles.length >= 3, JSON.stringify(report.shots[0].tiles));
      for (const t of report.shots[0].tiles) assert.ok(existsSync(join(s.dir, '.shots', 'full', t)));
    } finally {
      s.cleanup();
    }
  });

  test('a missing ready condition fails the shot, not the run', () => {
    const s = scratch();
    try {
      const r = cli(['page', HASH, '--wait-for', '#never', '--size', '800x500@1', '--label', 'bad'], s.dir);
      assert.equal(r.code, 1);
      const { report } = readRun(join(s.dir, '.shots', 'bad'));
      assert.equal(report.failures[0].check, 'load');
    } finally {
      s.cleanup();
    }
  });
});
