// `shots doc`: office documents and PDFs as the reader sees them. LibreOffice turns the file into a PDF (a .pdf
// skips that step), doc_pdf.py renders every page with PyMuPDF and measures its text: text past the page edge, text
// below a minimum size, lines that overlap, and characters you asked it to flag. The report says all that
// in text, so an agent opens a page only when the report or a sheet points at it.
//
// The helpers at the bottom (tool lookup, the character list, running a Python helper) are shared with drawio.mjs.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import { basename, delimiter, dirname, extname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launchBrowser } from './browser.mjs';
import { contactSheets, finishRun, startRun, uniqueName } from './page.mjs';
import { rel } from './report.mjs';
import { expandGlobs } from './svg.mjs';
import { ShotsError } from './types.mjs';

/** @typedef {import('./types.mjs').FlagSpec} FlagSpec */
/** @typedef {import('./types.mjs').ShotRecord} ShotRecord */
/** @typedef {import('./types.mjs').SheetRecord} SheetRecord */

const SRC = dirname(fileURLToPath(import.meta.url));
const OFFICE = ['.pptx', '.ppt', '.odp', '.docx', '.doc', '.odt', '.rtf', '.xlsx', '.xls', '.ods'];
const DOC_EXTS = [...OFFICE, '.pdf'];
/** Formats whose hidden slides LibreOffice can export. */
const SLIDES = new Set(['.pptx', '.ppt', '.odp']);

/** Where the installers of LibreOffice and draw.io put the program when it is not on PATH. */
const PROGRAMS = process.env.ProgramFiles ?? 'C:\\Program Files';
/** @type {Record<string, Partial<Record<NodeJS.Platform, string>>>} */
const USUAL_PLACES = {
  soffice: { win32: join(PROGRAMS, 'LibreOffice', 'program', 'soffice.com'), darwin: '/Applications/LibreOffice.app/Contents/MacOS/soffice' },
  drawio: { win32: join(PROGRAMS, 'draw.io', 'draw.io.exe'), darwin: '/Applications/draw.io.app/Contents/MacOS/draw.io' },
};

/** @param {number} n @param {string} word  singular; the plural adds an s */
export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * The set `--chars typographic`: characters that most keyboards do not have, so in a hand-made document they point at
 * pasted or generated text. Middle dot, dashes, arrows, maths signs, the minus sign (U+2212) and the no-break, narrow
 * no-break and thin spaces.
 */
export const TYPOGRAPHIC = Object.freeze(['·', '—', '–', '→', '←', '↔', '⇢', '×', '±', '≥', '≤', '≈', '−', ' ', ' ', ' ']);

let CHARS_DEFAULT = ['none'];

// Owns its flags; cli.mjs collects them. --chars is shared with drawio.
/** @type {FlagSpec[]} */
export const flags = [
  { name: 'dpi', type: 'number', default: 150, placeholder: '<n>', commands: ['doc'], description: 'resolution of the page images' },
  { name: 'min-pt', type: 'number', default: 9, placeholder: '<pt>', commands: ['doc'], description: 'smallest text size allowed, in points' },
  { name: 'hidden', type: 'boolean', default: false, commands: ['doc'], description: 'also render hidden slides (.pptx, .ppt, .odp); they are named <file>-sNN-hidden' },
  {
    name: 'chars', type: 'list', default: CHARS_DEFAULT, env: 'SHOTS_CHARS', placeholder: '<c,...>', commands: ['doc', 'drawio'],
    description: 'characters to flag: none, typographic (dashes, arrows, no-break spaces and other signs most keyboards lack), a character or U+XXXX',
  },
];

/**
 * Turns the --chars list into characters. `typographic` adds TYPOGRAPHIC, `none` clears what came before.
 * @param {string[]|undefined} list
 * @returns {string[]}
 */
export function parseChars(list) {
  /** @type {Set<string>} */
  const out = new Set();
  for (const raw of list ?? CHARS_DEFAULT) {
    const v = raw.trim();
    if (v === 'typographic') TYPOGRAPHIC.forEach((c) => out.add(c));
    else if (v === 'none') out.clear();
    else if (/^U\+[0-9A-F]{4,6}$/i.test(v)) out.add(String.fromCodePoint(parseInt(v.slice(2), 16)));
    else if ([...v].length === 1) out.add(v);
    else throw new ShotsError(`--chars takes none, typographic, one character or U+XXXX per entry, got "${raw}"`);
  }
  return [...out];
}

/**
 * The command for a converter: the environment variable, else the usual install folder on Windows and macOS, else the
 * name on PATH.
 * @param {string} name   `soffice` or `drawio`
 * @param {string} envVar
 */
export function findTool(name, envVar) {
  if (process.env[envVar]) return process.env[envVar];
  const usual = USUAL_PLACES[name]?.[process.platform];
  return usual && existsSync(usual) ? usual : name;
}

/** What `doc` and `drawio` need besides Node, and where to get it. */
export const TOOLS = {
  soffice: { what: 'LibreOffice', hint: 'install it (https://www.libreoffice.org) or set SHOTS_SOFFICE to its soffice program', find: () => findTool('soffice', 'SHOTS_SOFFICE') },
  drawio: { what: 'draw.io desktop', hint: 'install it (https://github.com/jgraph/drawio-desktop) or set SHOTS_DRAWIO to its program', find: () => findTool('drawio', 'SHOTS_DRAWIO') },
  uv: { what: 'uv', hint: 'install it (https://docs.astral.sh/uv/) or set SHOTS_UV to its program', find: () => process.env.SHOTS_UV || 'uv' },
};

/** @param {string} cmd  a path, or a name to look up on PATH */
function onDisk(cmd) {
  if (/[\\/]/.test(cmd)) return existsSync(cmd);
  const exts = process.platform === 'win32' ? ['', ...(process.env.PATHEXT ?? '.EXE;.CMD').split(';')] : [''];
  return (process.env.PATH ?? '').split(delimiter).some((dir) => exts.some((ext) => existsSync(join(dir, cmd + ext))));
}

/**
 * Checks the converters before a run starts, so one message names everything that is missing.
 * @param {(keyof typeof TOOLS)[]} names
 */
export function requireTools(names) {
  const missing = names.map((n) => TOOLS[n]).filter((t) => !onDisk(t.find()));
  if (missing.length) throw new ShotsError(missing.map((t) => `${t.what} not found (${t.find()}): ${t.hint}`).join('; '));
}

/**
 * Runs a program and collects its output.
 * @param {string} cmd
 * @param {string[]} args
 * @param {{ timeoutMs: number, cwd?: string }} options
 * @returns {Promise<{ code: number|null, stdout: string, stderr: string, timedOut: boolean }>}
 */
export function runTool(cmd, args, { timeoutMs, cwd }) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr, timedOut });
    });
  });
}

/**
 * Runs a helper next to this file with `uv run --script`, which installs the pinned dependencies from its header
 * into uv's cache once. Returns the JSON it prints.
 * @param {string} script   file name in src/
 * @param {string[]} args
 * @param {number} [timeoutMs]
 * @returns {Promise<any>}
 */
export async function runPython(script, args, timeoutMs = 600_000) {
  const r = await runTool(TOOLS.uv.find(), ['run', '--quiet', '--script', join(SRC, script), ...args], { timeoutMs });
  if (r.timedOut) throw new Error(`${script} took longer than ${timeoutMs / 1000} s`);
  if (r.code !== 0) throw new Error(`${script} exited ${r.code}: ${r.stderr.trim().split('\n').slice(-3).join(' | ')}`);
  return JSON.parse(r.stdout);
}

/**
 * A slug for a file name: its path relative to cwd without the extension, so two decks in different folders differ.
 * @param {string} file
 * @param {string} cwd
 */
export function fileSlug(file, cwd) {
  const r = relative(cwd, file);
  const base = r.startsWith('..') ? basename(file) : r;
  return base.replace(new RegExp(`${extname(file).replace('.', '\\.')}$`), '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'file';
}

// ---------------------------------------------------------------------------------------------------------------

/**
 * One file to PDF with LibreOffice. The profile folder is the run's own, so two runs never share a lock.
 * @param {string} file
 * @param {string} outDir
 * @param {{ profile: string, hidden: boolean }} options
 * @returns {Promise<string>}  the PDF
 */
async function toPdf(file, outDir, { profile, hidden }) {
  // LibreOffice 7.4 and later take export options as JSON after the filter name.
  const target = hidden && SLIDES.has(extname(file).toLowerCase())
    ? 'pdf:impress_pdf_Export:{"ExportHiddenSlides":{"type":"boolean","value":"true"}}'
    : 'pdf';
  const r = await runTool(
    TOOLS.soffice.find(),
    ['--headless', '--norestore', '--nologo', `-env:UserInstallation=${pathToFileURL(profile).href}`, '--convert-to', target, '--outdir', outDir, file],
    { timeoutMs: 300_000 },
  );
  const pdf = join(outDir, `${basename(file, extname(file))}.pdf`);
  if (r.timedOut) throw new Error('LibreOffice took longer than 300 s');
  if (r.code !== 0 || !existsSync(pdf)) {
    throw new Error(`LibreOffice could not convert it (exit ${r.code}): ${(r.stderr || r.stdout).trim().split('\n').slice(-2).join(' | ')}`);
  }
  return pdf;
}

/**
 * `shots doc <file|glob>...`: one sheet set per file, one record per page.
 * @type {import('./types.mjs').CommandHandler}
 */
export async function docCommand(ctx) {
  const f = ctx.flags;
  if (!ctx.positionals.length) throw new ShotsError('shots doc needs at least one file, folder or glob');
  if (!(f.dpi > 0 && f.dpi <= 600)) throw new ShotsError('--dpi must be between 1 and 600');
  if (!(f.minPt >= 0)) throw new ShotsError('--min-pt must be a number of points');
  const chars = parseChars(f.chars);
  const files = await expandGlobs(ctx.positionals, ctx.cwd, { exts: DOC_EXTS, what: 'document' });
  for (const file of files) {
    if (!DOC_EXTS.includes(extname(file).toLowerCase())) throw new ShotsError(`${file}: shots doc takes ${DOC_EXTS.join(' ')}`);
  }
  requireTools(files.every((file) => extname(file).toLowerCase() === '.pdf') ? ['uv'] : ['soffice', 'uv']);
  const run = await startRun(ctx);
  await mkdir(join(run.dir, 'shots'), { recursive: true });
  const profile = await mkdtemp(join(os.tmpdir(), 'shots-lo-'));
  /** @type {ShotRecord[]} */
  const shots = [];
  /** @type {string[]} */
  const notes = [];
  /** @type {{ slug: string, records: ShotRecord[] }[]} */
  const perFile = [];
  const slugs = new Set();
  let hiddenSkipped = 0;
  const stageMs = { convert: 0, measure: 0 };
  try {
    for (const file of files) {
      const slug = uniqueName(slugs, fileSlug(file, ctx.cwd));
      const ext = extname(file).toLowerCase();
      const shown = rel(ctx.cwd, file);
      let pdf = file;
      /** @type {any} */
      let data;
      try {
        if (ext !== '.pdf') {
          const t = Date.now();
          ctx.log(`doc ${shown}: LibreOffice to PDF`);
          pdf = await toPdf(file, join(run.dir, 'pdf', slug), { profile, hidden: !!f.hidden });
          stageMs.convert += Date.now() - t;
        }
        const t = Date.now();
        ctx.log(`doc ${shown}: pages and text`);
        data = await runPython('doc_pdf.py', [
          pdf, '--source', file, '--shots-dir', join(run.dir, 'shots'), '--prefix', slug, '--dpi', String(f.dpi),
          '--min-pt', String(f.minPt), '--chars', JSON.stringify(chars), ...(f.hidden ? ['--hidden-included'] : []),
        ]);
        stageMs.measure += Date.now() - t;
      } catch (err) {
        if (err instanceof ShotsError) throw err;
        const message = String(/** @type {Error} */ (err)?.message ?? err).split('\n')[0];
        shots.push({
          name: slug, file: '', kind: 'doc', page: slug, theme: null, state: null, size: { width: 0, height: 0, dpr: 1 },
          url: pathToFileURL(file).href, scale: 'css', full: false, simulated: false, aria: null,
          measure: { results: [{ check: 'load', level: 'error', selector: null, value: null, message }], axe: null, metrics: {}, boxes: {} },
          timings: { loadMs: 0, settleMs: 0, shotMs: 0 },
        });
        notes.push(`- ${shown}: not rendered (${message})`);
        continue;
      }
      /** @type {ShotRecord[]} */
      const records = data.pages.map((/** @type {any} */ p) => ({
        name: p.name, file: `shots/${basename(p.file)}`, kind: 'doc', page: slug, theme: null, state: p.hidden ? 'hidden' : null,
        size: { width: p.width, height: p.height, dpr: 1 }, url: `${pathToFileURL(file).href}#page=${p.number}`, scale: 'css',
        full: false, simulated: false, aria: null, measure: { results: p.results, axe: null, metrics: p.metrics, boxes: {} },
        timings: { loadMs: 0, settleMs: 0, shotMs: 0 },
      }));
      shots.push(...records);
      perFile.push({ slug, records });
      const parts = [plural(data.pdfPages, 'page')];
      if (ext !== '.pdf') parts.push(`PDF ${rel(ctx.cwd, pdf)}`);
      if (data.slides) {
        const h = data.slides.hidden;
        if (!h.length) parts.push('no hidden slides');
        else if (f.hidden) parts.push(`${plural(h.length, 'hidden slide')} rendered (${h.join(', ')}), named -hidden`);
        else {
          hiddenSkipped += h.length;
          parts.push(`${plural(h.length, 'hidden slide')} not rendered (${h.join(', ')}); --hidden renders them`);
        }
        if (!data.namedBySlide) parts.push(`the PDF has ${data.pdfPages} pages for ${data.slides.count} slides, so pages keep their PDF number`);
      } else if (SLIDES.has(ext)) {
        parts.push(f.hidden ? 'hidden slides rendered' : 'hidden slides are not counted for this format and not rendered; --hidden renders them');
      }
      const fonts = Object.entries(data.fonts).sort((a, b) => b[1] - a[1]).map(([n, c]) => `${n} (${c})`);
      parts.push(`fonts ${fonts.join(', ') || 'none'}`);
      notes.push(`- ${shown}: ${parts.join('; ')}`);
    }
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
  if (notes.length) notes.unshift('Files:');
  notes.push(`Checks: text past the page edge, text below ${f.minPt} pt, overlapping lines (warn), ${chars.length} characters from --chars.`);
  const browser = await launchBrowser();
  try {
    /** @type {SheetRecord[]} */
    const sheets = [];
    const t = Date.now();
    for (const { slug, records } of perFile) {
      sheets.push(...(await contactSheets(browser, run.dir, records, {
        budget: f.budget, name: slug, caption: (s) => s.name.slice(slug.length + 1),
      })));
    }
    stageMs.sheets = Date.now() - t;
    // Pages that were rendered; a file that could not be converted is a failure, not a page.
    return await finishRun(ctx, run, {
      browser, shots, sheets, stageMs, notes, unit: 'pages', count: shots.filter((s) => s.file).length,
      extra: hiddenSkipped ? [`${plural(hiddenSkipped, 'hidden slide')} not rendered`] : [],
    });
  } finally {
    await browser.close();
  }
}
