#!/usr/bin/env node
// The `shots` command. It only parses flags and dispatches: every command lives in a fixed module, and
// every module exports its own `flags`, so a module can add flags without an edit here.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import * as capture from './capture.mjs';
import * as diff from './diff.mjs';
import * as doc from './doc.mjs';
import * as drawio from './drawio.mjs';
import * as frames from './frames.mjs';
import * as measure from './measure.mjs';
import * as page from './page.mjs';
import * as sheet from './sheet.mjs';
import * as svg from './svg.mjs';
import { EXIT, ShotsError } from './types.mjs';

/** @typedef {import('./types.mjs').FlagSpec} FlagSpec */
/** @typedef {import('./types.mjs').RunOutcome} RunOutcome */
/** @typedef {import('./types.mjs').CommandHandler} CommandHandler */

const ENGINE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = JSON.parse(readFileSync(join(ENGINE_DIR, 'package.json'), 'utf8')).version;

/** @type {Record<string, { usage: string, summary: string, handler: CommandHandler }>} */
const COMMANDS = {
  run: { usage: 'run', summary: 'shoot the page matrix from shots.config.mjs', handler: capture.runCommand },
  page: { usage: 'page <url|file.html>...', summary: 'shoot one or more pages, with ad-hoc actions', handler: page.pageCommand },
  frames: { usage: 'frames <url|file.html>', summary: 'shoot animation frames at fixed times', handler: frames.framesCommand },
  svg: { usage: 'svg <file|glob>...', summary: 'shoot standalone SVGs the way Markdown shows them', handler: svg.svgCommand },
  doc: { usage: 'doc <file|glob>...', summary: 'render .pptx, .docx, .odp, .odt, .xlsx or .pdf pages and check their text', handler: doc.docCommand },
  drawio: { usage: 'drawio <file|glob>...', summary: 'export .drawio files to PNG next to them and check the diagram', handler: drawio.drawioCommand },
  diff: { usage: 'diff <run-a> <run-b>', summary: 'compare two run folders', handler: diff.diffCommand },
  sheet: { usage: 'sheet <run>', summary: 'make contact sheets for a run folder', handler: sheet.sheetCommand },
};

/** @type {FlagSpec[]} */
const SHARED_FLAGS = [
  { name: 'out', type: 'string', default: '.shots', placeholder: '<dir>', description: 'folder that holds the run folders' },
  { name: 'label', type: 'string', placeholder: '<name>', description: 'run folder name (default r<N>, the next free number)' },
  { name: 'baseline', type: 'string', placeholder: '<run-dir>', description: 'compare every shot with the same name in this run' },
  { name: 'only', type: 'list', placeholder: '<page,...>', description: 'only these pages' },
  { name: 'size', type: 'list', placeholder: '<WxH@dpr,...>', description: 'only these sizes, e.g. 1500x1000@2' },
  { name: 'theme', type: 'list', placeholder: '<theme,...>', description: 'only these themes' },
  { name: 'state', type: 'list', placeholder: '<state,...>', description: 'only these states' },
  { name: 'url', type: 'string', placeholder: '<url>', description: 'use an app that is already running; skip services' },
  { name: 'jobs', type: 'number', default: 4, env: 'SHOTS_JOBS', placeholder: '<n>', description: 'browsers in the pool (2 contexts each)' },
  { name: 'budget', type: 'string', default: 'claude', choices: ['claude', 'claude-std', 'gemini'], placeholder: '<model>', description: 'size sheets for this image budget' },
  { name: 'format', type: 'string', default: 'png', choices: ['png', 'jpeg'], placeholder: '<fmt>', description: 'image format of shots' },
  { name: 'device-pixels', type: 'boolean', default: false, description: 'save at device pixels instead of CSS pixels' },
  { name: 'full', type: 'boolean', default: false, description: 'capture long pages as viewport-high tiles' },
  { name: 'axe', type: 'string', default: 'contrast', choices: ['contrast', 'all', 'off'], placeholder: '<rules>', description: 'axe-core rules to run' },
  { name: 'json', type: 'boolean', default: false, description: 'print the summary as one JSON line instead of text' },
];

/** Modules that may own flags. measure.mjs has no command but may add check flags. */
const FLAG_OWNERS = { capture, page, frames, svg, doc, drawio, diff, sheet, measure };

/** @param {string} name */
const camel = (name) => name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

/** @returns {FlagSpec[]} */
function collectFlags() {
  /** @type {Map<string, string>} */
  const owner = new Map(SHARED_FLAGS.map((f) => [f.name, 'shared']));
  const all = [...SHARED_FLAGS];
  for (const [mod, m] of Object.entries(FLAG_OWNERS)) {
    for (const spec of m.flags ?? []) {
      // A clash is a bug in a module, not a user error, so it fails loudly for every command.
      if (owner.has(spec.name) || spec.name === 'help') throw new Error(`flag --${spec.name} of ${mod}.mjs clashes with ${owner.get(spec.name) ?? 'help'}`);
      owner.set(spec.name, `${mod}.mjs`);
      all.push(spec);
    }
  }
  return all;
}

/**
 * @param {FlagSpec} f
 * @returns {string}
 */
function flagLine(f) {
  const left = `  ${f.short ? `-${f.short}, ` : ''}--${f.name}${f.type === 'boolean' ? '' : ` ${f.placeholder ?? '<value>'}`}`;
  const extra = [
    f.choices ? `one of ${f.choices.join('|')}` : '',
    f.default !== undefined && f.default !== false ? `default ${f.default}` : '',
    f.env ? `env ${f.env}` : '',
    f.multiple ? 'repeatable' : '',
  ].filter(Boolean);
  return `${left.padEnd(30)} ${f.description}${extra.length ? ` (${extra.join('; ')})` : ''}`;
}

/**
 * @param {FlagSpec[]} specs
 * @param {string} [command]
 * @returns {string}
 */
function helpText(specs, command) {
  // A module flag without `commands` works with every command (FlagSpec), so it must show up here too.
  const own = specs.filter((f) => !SHARED_FLAGS.includes(f) && (!command || !f.commands || f.commands.includes(command)));
  const lines = [`shots ${VERSION}: deterministic screenshots, measurements and contact sheets for agents`, ''];
  if (command) {
    lines.push(`Usage: shots ${COMMANDS[command].usage} [options]`, '', `  ${COMMANDS[command].summary}`, '');
  } else {
    lines.push('Usage: shots <command> [options] [args]', '', 'Commands:');
    for (const c of Object.values(COMMANDS)) lines.push(`  ${c.usage.padEnd(28)} ${c.summary}`);
    lines.push('');
  }
  lines.push('Shared options:', ...SHARED_FLAGS.map(flagLine), `  ${'-h, --help'.padEnd(28)} this help; \`shots <command> --help\` for one command`, '');
  if (own.length) {
    lines.push(command ? `Options of ${command}:` : 'Command options:');
    for (const f of own) lines.push(flagLine(f) + (command || !f.commands ? '' : ` [${f.commands.join(', ')}]`));
    lines.push('');
  }
  lines.push(
    'Output: .shots/<run>/report.md (failures and changes only), report.json, manifest.json, shots/, sheets/.',
    'The last stdout line is the summary, e.g.:',
    '  shots: 54 shots, 3 failures, 2 changed vs baseline, report .shots/r2/report.md',
    '',
    'Exit codes: 0 clean, 1 a check failed, 2 wrong usage or config, 3 a service did not start.',
  );
  return lines.join('\n');
}

/**
 * @param {FlagSpec} spec
 * @param {any} raw
 * @returns {any}
 */
function convert(spec, raw) {
  if (spec.type === 'boolean') return raw === true || raw === 'true' || raw === '1';
  if (spec.type === 'list') {
    const parts = [raw].flat().flatMap((v) => String(v).split(','));
    return parts.map((s) => s.trim()).filter(Boolean);
  }
  if (spec.type === 'number') {
    // Number('') is 0, so an empty value would pass as a real number.
    const n = String(raw).trim() === '' ? NaN : Number(raw);
    if (!Number.isFinite(n)) throw new ShotsError(`--${spec.name} needs a number, got "${raw}"`);
    return n;
  }
  const values = [raw].flat().map(String);
  for (const v of values) {
    if (spec.choices && !spec.choices.includes(v)) throw new ShotsError(`--${spec.name} must be one of ${spec.choices.join(', ')}, got "${v}"`);
  }
  return spec.multiple ? values : values[0];
}

/**
 * @param {string[]} argv
 * @param {FlagSpec[]} specs
 */
function parse(argv, specs) {
  /** @type {import('node:util').ParseArgsConfig['options']} */
  const options = { help: { type: 'boolean', short: 'h' } };
  for (const f of specs) {
    options[f.name] = { type: f.type === 'boolean' ? 'boolean' : 'string', multiple: f.type === 'list' || !!f.multiple };
    if (f.short) options[f.name].short = f.short;
  }
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true });
  } catch (err) {
    throw new ShotsError(String(/** @type {Error} */ (err).message));
  }
  const [command, ...positionals] = parsed.positionals;
  return { command, positionals, values: parsed.values };
}

/**
 * @param {string|undefined} command
 * @param {Record<string, any>} values
 * @param {FlagSpec[]} specs
 * @returns {Record<string, any>}
 */
function resolveFlags(command, values, specs) {
  /** @type {Record<string, any>} */
  const flags = {};
  for (const f of specs) {
    const given = values[f.name];
    if (given !== undefined && f.commands && !(command && f.commands.includes(command))) {
      throw new ShotsError(`--${f.name} only works with: ${f.commands.join(', ')}`);
    }
    const envValue = f.env ? process.env[f.env] : undefined;
    const raw = given ?? (envValue !== undefined && envValue !== '' ? envValue : f.default);
    if (raw !== undefined) flags[camel(f.name)] = convert(f, raw);
  }
  return flags;
}

/**
 * The last stdout line. Agents read only this line, so its shape is fixed.
 * @param {RunOutcome} o
 * @returns {string}
 */
function formatSummary(o) {
  // A unit (doc: pages, drawio: files) is singular for one; "1 shots" stays as it always was.
  const unit = o.unit && o.shots === 1 ? o.unit.replace(/s$/, '') : o.unit ?? 'shots';
  const parts = [`${o.shots} ${unit}`, `${o.failures} failures`];
  if (o.warnings) parts.push(`${o.warnings} warnings`);
  parts.push(...(o.extra ?? []));
  if (o.changed !== null && o.changed !== undefined) parts.push(`${o.changed} changed vs baseline`);
  if (o.report) parts.push(`report ${o.report}`);
  return `shots: ${parts.join(', ')}`;
}

/**
 * @param {string[]} argv
 * @returns {Promise<number>} exit code
 */
async function main(argv) {
  const wantsJson = argv.includes('--json');
  /** @param {string} message @param {number} code */
  const fail = (message, code) => {
    process.stderr.write(`shots: ${message}\n`);
    process.stdout.write((wantsJson ? JSON.stringify({ exitCode: code, error: message }) : `shots: error: ${message}`) + '\n');
    return code;
  };
  try {
    const specs = collectFlags();
    const { command, positionals, values } = parse(argv, specs);
    if (command && !COMMANDS[command]) throw new ShotsError(`unknown command "${command}"; try shots --help`);
    if (values.help) {
      process.stdout.write(helpText(specs, command) + '\n');
      return EXIT.OK;
    }
    if (!command) {
      process.stderr.write(helpText(specs) + '\n');
      return fail('no command given', EXIT.USAGE);
    }
    const flags = resolveFlags(command, values, specs);
    const outcome = await COMMANDS[command].handler({
      command,
      positionals,
      flags,
      argv,
      cwd: process.cwd(),
      engineDir: ENGINE_DIR,
      engineVersion: VERSION,
      log: (msg) => process.stderr.write(`${msg}\n`),
    });
    process.stdout.write((flags.json ? JSON.stringify(outcome) : formatSummary(outcome)) + '\n');
    return outcome.exitCode;
  } catch (err) {
    if (err instanceof ShotsError) return fail(err.message, err.exitCode);
    // An engine bug has no exit code of its own; 2 tells the agent to read stderr instead of the report.
    process.stderr.write(`${/** @type {Error} */ (err)?.stack ?? err}\n`);
    return fail(`internal error: ${/** @type {Error} */ (err)?.message ?? err}`, EXIT.USAGE);
  }
}

process.exitCode = await main(process.argv.slice(2));
