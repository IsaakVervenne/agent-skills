// Needs draw.io desktop and uv ; without them the CLI tests are skipped.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { findTool } from '../src/doc.mjs';
import { parsePalette } from '../src/drawio.mjs';
import { imageSize } from '../src/page.mjs';
import { cli, ENGINE, FIXTURES, readRun, scratch } from './helpers.mjs';

const FIXTURE = join(FIXTURES, 'drawio', 'overlap.drawio');
const drawio = findTool('drawio', 'SHOTS_DRAWIO');
const tools = existsSync(drawio) && spawnSync(process.env.SHOTS_UV || 'uv', ['--version'], { stdio: 'ignore' }).status === 0;
const skip = tools ? false : 'draw.io desktop or uv is missing';

describe('parsePalette', () => {
  test('colours, and #hex values read from a file', async () => {
    const s = scratch();
    try {
      writeFileSync(join(s.dir, 'p.json'), '["#DAE8FC", "#6c8ebf"]');
      assert.equal(await parsePalette(undefined, s.dir), null);
      assert.deepEqual(await parsePalette(['#FFF', 'none', 'p.json'], s.dir), ['#fff', 'none', '#dae8fc', '#6c8ebf']);
      await assert.rejects(parsePalette(['nope.txt'], s.dir), /neither a colour/);
    } finally {
      s.cleanup();
    }
  });
});

describe('shots drawio', { skip }, () => {
  test('PNG next to the source, listed in outputs.txt; the known defects are found', () => {
    const s = scratch();
    try {
      const src = join(s.dir, 'overlap.drawio');
      copyFileSync(FIXTURE, src);
      const r = cli(['drawio', 'overlap.drawio', '--palette', '#ffffff,#000000', '--chars', 'typographic', '--label', 'w'], s.dir);
      assert.equal(r.code, 1, r.stderr);
      assert.match(r.last, /^shots: 1 file, 2 failures, 3 warnings, report \.shots\/w\/report\.md$/);
      const png = join(s.dir, 'overlap.png');
      // Scale 2 of a 360 x 190 diagram plus draw.io's border.
      assert.ok(imageSize(readFileSync(png)).width > 700);
      const run = join(s.dir, '.shots', 'w');
      assert.equal(readFileSync(join(run, 'outputs.txt'), 'utf8'), `${png}\n`);
      const { report, md } = readRun(run);
      const results = report.shots[0].measure.results;
      assert.deepEqual(results.map((/** @type {any} */ x) => `${x.check} ${x.selector}`).sort(), [
        'char sign', 'edge-unattached arrow', 'min-font tiny', 'overlap a + b', 'palette sign',
      ]);
      assert.match(md, /a and b overlap by 60 x 30 px/);
      assert.match(md, /fonts Helvetica \(5\)/);
    } finally {
      s.cleanup();
    }
  });
  test('--font makes every other font an error; --min-px and --chars none apply', () => {
    const s = scratch();
    try {
      copyFileSync(FIXTURE, join(s.dir, 'overlap.drawio'));
      const r = cli(['drawio', '.', '--font', 'Arial', '--min-px', '6', '--chars', 'none', '--label', 'f'], s.dir);
      assert.equal(r.code, 1, r.stderr);
      const { report } = readRun(join(s.dir, '.shots', 'f'));
      const checks = report.shots[0].measure.results.map((/** @type {any} */ x) => x.check);
      assert.equal(checks.filter((/** @type {string} */ c) => c === 'font').length, 5);
      assert.ok(!checks.includes('min-font') && !checks.includes('char'));
    } finally {
      s.cleanup();
    }
  });
});

describe('shots drawio without the tools', () => {
  test('missing tools are one usage error that names them all', () => {
    const s = scratch();
    try {
      copyFileSync(FIXTURE, join(s.dir, 'overlap.drawio'));
      const r = spawnSync(process.execPath, [join(ENGINE, 'src', 'cli.mjs'), 'drawio', 'overlap.drawio'], {
        cwd: s.dir, encoding: 'utf8', env: { ...process.env, SHOTS_DRAWIO: join(s.dir, 'no-drawio'), SHOTS_UV: join(s.dir, 'no-uv') },
      });
      assert.equal(r.status, 2, r.stderr);
      assert.match(r.stdout.trim().split('\n').pop() ?? '', /draw\.io desktop not found .*; uv not found /);
    } finally {
      s.cleanup();
    }
  });
});
