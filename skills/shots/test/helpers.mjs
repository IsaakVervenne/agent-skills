// Shared by the engine tests: run the CLI in a scratch folder and read its output.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ENGINE = join(dirname(fileURLToPath(import.meta.url)), '..');
export const FIXTURES = join(ENGINE, 'test', 'fixtures');

export function scratch() {
  const dir = mkdtempSync(join(os.tmpdir(), 'shots-test-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * @param {string[]} args
 * @param {string} cwd
 */
export function cli(args, cwd) {
  const r = spawnSync(process.execPath, [join(ENGINE, 'src', 'cli.mjs'), ...args], { cwd, encoding: 'utf8', timeout: 120_000 });
  const lines = r.stdout.trim().split('\n');
  return { code: r.status, last: lines[lines.length - 1], stdout: r.stdout, stderr: r.stderr };
}

/** @param {string} runDir */
export function readRun(runDir) {
  return {
    report: JSON.parse(readFileSync(join(runDir, 'report.json'), 'utf8')),
    manifest: JSON.parse(readFileSync(join(runDir, 'manifest.json'), 'utf8')),
    md: readFileSync(join(runDir, 'report.md'), 'utf8'),
  };
}
