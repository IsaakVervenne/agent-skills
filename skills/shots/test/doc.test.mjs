// Needs LibreOffice and uv ; without them the CLI tests are skipped.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { findTool, parseChars, TYPOGRAPHIC } from '../src/doc.mjs';
import { cli, ENGINE, FIXTURES, readRun, scratch } from './helpers.mjs';

const DOC = join(FIXTURES, 'doc');
const have = (cmd, args) => spawnSync(cmd, args, { stdio: 'ignore', timeout: 60_000 }).status === 0;
const tools = have(findTool('soffice', 'SHOTS_SOFFICE'), ['--version']) && have(process.env.SHOTS_UV || 'uv', ['--version']);
const skip = tools ? false : 'LibreOffice or uv is missing';

/** @param {any} report @param {string} shot */
const checksOf = (report, shot) => report.shots.find((/** @type {any} */ s) => s.name === shot)?.measure.results.map((/** @type {any} */ r) => r.check).sort();

describe('parseChars', () => {
  test('typographic, none, single characters and U+ codes', () => {
    assert.deepEqual(parseChars(['typographic']), [...TYPOGRAPHIC]);
    assert.deepEqual(parseChars(['none']), []);
    assert.deepEqual(parseChars(['none', 'U+2022', '§']), ['•', '§']);
    assert.equal(parseChars(['typographic', 'U+2022']).length, TYPOGRAPHIC.length + 1);
    assert.ok(TYPOGRAPHIC.includes(' ') && TYPOGRAPHIC.includes('−'));
  });
  test('a word is a usage error', () => {
    assert.throws(() => parseChars(['ab']), /one character or U\+XXXX/);
  });
});

describe('shots doc', { skip }, () => {
  test('a deck and a docx: known defects, hidden slide counted, pages named by slide', () => {
    const s = scratch();
    try {
      const r = cli(['doc', join(DOC, 'deck.pptx'), join(DOC, 'note.docx'), '--chars', 'typographic', '--label', 'd1'], s.dir);
      assert.equal(r.code, 1, r.stderr);
      assert.match(r.last, /^shots: 5 pages, 5 failures, 1 warnings, 1 hidden slide not rendered, report \.shots\/d1\/report\.md$/);
      const run = join(s.dir, '.shots', 'd1');
      const { report, manifest, md } = readRun(run);
      assert.deepEqual(report.shots.map((/** @type {any} */ x) => x.name), ['deck-s01', 'deck-s02', 'deck-s03', 'deck-s05', 'note-p01']);
      assert.deepEqual(checksOf(report, 'deck-s01'), ['char']);
      assert.deepEqual(checksOf(report, 'deck-s02'), ['min-font']);
      assert.deepEqual(checksOf(report, 'deck-s03'), ['doc-outside']);
      assert.deepEqual(checksOf(report, 'deck-s05'), ['text-overlap']);
      assert.deepEqual(checksOf(report, 'note-p01'), ['char', 'char']);
      assert.match(md, /U\+00B7 middle dot in "Phase 1 \[·\] Phase 2"/);
      assert.match(md, /U\+202F narrow no-break space/);
      assert.match(md, /1 hidden slide not rendered \(4\)/);
      assert.ok(existsSync(join(run, 'pdf', 'deck', 'deck.pdf')));
      assert.ok(existsSync(join(run, 'shots', 'deck-s05.png')));
      assert.deepEqual(Object.keys(manifest.sheets).sort(), ['deck', 'note']);
      assert.equal(report.shots[0].measure.results[0].level, 'error');
    } finally {
      s.cleanup();
    }
  });
  test('--hidden renders the hidden slide under its own name; --chars none drops the character check', () => {
    const s = scratch();
    try {
      const r = cli(['doc', join(DOC, 'deck.pptx'), '--hidden', '--chars', 'none', '--label', 'h'], s.dir);
      assert.equal(r.code, 1, r.stderr);
      assert.match(r.last, /^shots: 5 pages, 2 failures, 1 warnings, report/);
      const { report } = readRun(join(s.dir, '.shots', 'h'));
      assert.ok(report.shots.some((/** @type {any} */ x) => x.name === 'deck-s04-hidden' && x.state === 'hidden'));
      assert.ok(report.shots.every((/** @type {any} */ x) => x.measure.results.every((/** @type {any} */ y) => y.check !== 'char')));
    } finally {
      s.cleanup();
    }
  });
  test('a PDF skips LibreOffice; --min-pt and --dpi apply', () => {
    const s = scratch();
    try {
      const r = cli(['doc', join(DOC, 'note.pdf'), '--chars', 'typographic', '--min-pt', '12', '--dpi', '72', '--label', 'p'], s.dir);
      assert.equal(r.code, 1, r.stderr);
      assert.match(r.last, /^shots: 1 page, 3 failures, report/);
      const run = join(s.dir, '.shots', 'p');
      assert.ok(!existsSync(join(run, 'pdf')));
      const { report } = readRun(run);
      assert.deepEqual(checksOf(report, 'note-p01'), ['char', 'char', 'min-font']);
      // python-docx writes US Letter, 612 x 792 pt: at 72 dpi one pixel per point.
      assert.equal(report.shots[0].size.width, 612);
    } finally {
      s.cleanup();
    }
  });
});

describe('shots doc without the tools', () => {
  test('a missing LibreOffice is a usage error that says where to get it', () => {
    const s = scratch();
    try {
      const r = spawnSync(process.execPath, [join(ENGINE, 'src', 'cli.mjs'), 'doc', join(DOC, 'deck.pptx')], {
        cwd: s.dir, encoding: 'utf8', env: { ...process.env, SHOTS_SOFFICE: join(s.dir, 'no-soffice') },
      });
      assert.equal(r.status, 2);
      assert.match(r.stdout.trim().split('\n').pop() ?? '', /LibreOffice not found .*libreoffice\.org/);
    } finally {
      s.cleanup();
    }
  });
  test('an unsupported file is refused before anything runs', () => {
    const r = cli(['doc', join(FIXTURES, 'svg', 'clean.svg')], FIXTURES);
    assert.equal(r.code, 2);
    assert.match(r.last, /shots doc takes/);
  });
});
