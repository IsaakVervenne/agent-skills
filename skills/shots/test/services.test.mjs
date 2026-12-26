// `shots run` with prepare steps and a service: placeholders, free ports, quotes in a command, caching, teardown, and
// exit 3 when a service does not come up. Starts a browser. The {tmp} tests end at a service that exits, before the browser.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { cli, ENGINE, scratch } from './helpers.mjs';

/** @type {ReturnType<typeof scratch>} */
let s;
before(() => {
  s = scratch();
  writeFileSync(join(s.dir, 'seed.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[2] + '/seed.txt', process.argv[3]);`);
  writeFileSync(
    join(s.dir, 'server.mjs'),
    `import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
const [port, title, data] = process.argv.slice(2);
writeFileSync('port.txt', port);
createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end('<!doctype html><html lang="en"><title>t</title><h1>' + title + '</h1><p>' + readFileSync(data + '/seed.txt', 'utf8') + '</p>'); }).listen(Number(port), '127.0.0.1');
`,
  );
  const config = (/** @type {string} */ cmd) => `export const shotsVersion = 1;
export default {
  prepare: [{ cmd: 'node seed.mjs "{data}" "two words"', cacheOn: 'seed.mjs', creates: '{data}/seed.txt' }],
  services: [{ name: 'web', cmd: ${JSON.stringify(cmd)}, ports: ['web'], ready: 'http://127.0.0.1:{port.web}/' }],
  baseUrl: 'http://127.0.0.1:{port.web}',
  sizes: ['400x300@1'],
  pages: { home: '/' },
  checks: { console: { allow: ['favicon.ico'] } },
};
`;
  writeFileSync(join(s.dir, 'shots.config.mjs'), config('node server.mjs {port.web} "My title" "{data}"'));
  writeFileSync(join(s.dir, 'broken.config.mjs'), config('node -e "console.error(\'no database\'); process.exit(7)"'));
});
after(() => s.cleanup());

test('a service starts on a free port, gets its quoted arguments, and is gone after the run', async () => {
  const r = cli(['run', '--label', 'r1'], s.dir);
  assert.equal(r.code, 0, r.stderr);
  const aria = readFileSync(join(s.dir, '.shots', 'r1', 'aria', 'default-400x300-home.yml'), 'utf8');
  assert.match(aria, /My title/);
  assert.match(aria, /two words/);
  const port = readFileSync(join(s.dir, 'port.txt'), 'utf8');
  await assert.rejects(fetch(`http://127.0.0.1:${port}/`), 'the service still answers after the run');
});

test('an unchanged prepare step is skipped', () => {
  const r = cli(['run', '--label', 'r2', '--baseline', 'r1'], s.dir);
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /prepare 1:/);
  assert.match(r.last, /, 0 changed vs baseline/);
});

test('a service that exits ends the run with exit 3 and its log', () => {
  const r = cli(['run', '--config', 'broken.config.mjs', '--label', 'r3'], s.dir);
  assert.equal(r.code, 3, r.stderr);
  assert.match(r.stderr, /exited with 7/);
  assert.match(r.stderr, /no database/);
  assert.ok(existsSync(join(s.dir, '.shots', 'r3', 'logs', 'service-web.log')));
});

/**
 * A project whose service runs `script` with {tmp} as its argument and then exits, so the run ends with exit 3.
 * @param {string} dir
 * @param {string} name
 * @param {string} script
 * @param {string} [prepare]   the prepare steps, as source
 */
function tmpProject(dir, name, script, prepare = '[]') {
  writeFileSync(join(dir, `${name}.mjs`), `import { existsSync, writeFileSync } from 'node:fs';\nconst tmp = process.argv[2];\n${script}\nprocess.exit(7);\n`);
  writeFileSync(
    join(dir, `${name}.config.mjs`),
    `export const shotsVersion = 1;
export default {
  prepare: ${prepare},
  services: [{ name: 'web', cmd: 'node ${name}.mjs "{tmp}"', ports: ['web'], ready: 'http://127.0.0.1:{port.web}/' }],
  baseUrl: 'http://127.0.0.1:{port.web}',
  sizes: ['400x300@1'],
  pages: { home: '/' },
};
`,
  );
}

test('--out . leaves the tmp folder of the project alone and deletes only its own', () => {
  const p = scratch();
  try {
    mkdirSync(join(p.dir, 'tmp'));
    writeFileSync(join(p.dir, 'tmp', 'notes.txt'), 'mine');
    writeFileSync(join(p.dir, 'prepare.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[2] + '/prepared.txt', 'x');`);
    tmpProject(
      p.dir,
      'one',
      `writeFileSync('seen.json', JSON.stringify({ tmp, prepared: existsSync(tmp + '/prepared.txt') }));`,
      `[{ cmd: 'node prepare.mjs "{tmp}"', cacheOn: 'prepare.mjs' }]`,
    );
    const r = cli(['run', '--config', 'one.config.mjs', '--out', '.', '--label', 'r1'], p.dir);
    assert.equal(r.code, 3, r.stderr);
    assert.equal(readFileSync(join(p.dir, 'tmp', 'notes.txt'), 'utf8'), 'mine');
    const seen = JSON.parse(readFileSync(join(p.dir, 'seen.json'), 'utf8'));
    assert.ok(seen.prepared, 'the service does not see what the prepare step wrote to {tmp}');
    assert.equal(existsSync(seen.tmp), false, `${seen.tmp} is left behind`);

    // {tmp} is a new path in every run; that alone must not rerun the step.
    const again = cli(['run', '--config', 'one.config.mjs', '--out', '.', '--label', 'r2'], p.dir);
    assert.equal(again.code, 3, again.stderr);
    assert.doesNotMatch(again.stderr, /prepare 1:/);
    assert.notEqual(JSON.parse(readFileSync(join(p.dir, 'seen.json'), 'utf8')).tmp, seen.tmp);
  } finally {
    p.cleanup();
  }
});

test('a run that ends does not delete {tmp} of a run that is still going', () => {
  const p = scratch();
  try {
    tmpProject(p.dir, 'inner', '');
    // The service of the outer run does a whole second run in the same .shots, then looks at its own file.
    tmpProject(
      p.dir,
      'outer',
      `import { spawnSync } from 'node:child_process';
writeFileSync(tmp + '/outer.txt', 'x');
const r = spawnSync(process.execPath, [${JSON.stringify(join(ENGINE, 'src', 'cli.mjs'))}, 'run', '--config', 'inner.config.mjs', '--label', 'inner']);
writeFileSync('result.json', JSON.stringify({ inner: r.status, kept: existsSync(tmp + '/outer.txt') }));`,
    );
    const r = cli(['run', '--config', 'outer.config.mjs', '--label', 'outer'], p.dir);
    assert.equal(r.code, 3, r.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(p.dir, 'result.json'), 'utf8')), { inner: 3, kept: true });
  } finally {
    p.cleanup();
  }
});
