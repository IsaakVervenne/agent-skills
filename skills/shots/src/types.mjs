// Shared types for the shots engine, plus the few runtime constants every module needs.

/** Bumped when report.json or manifest.json change in a way readers must notice. */
export const SCHEMA_VERSION = 1;

/** Exit codes: see `shots --help`. */
export const EXIT = Object.freeze({ OK: 0, CHECK_FAILED: 1, USAGE: 2, SERVICE: 3 });

/** An error that ends the run with a known exit code and a one-line message on the last stdout line. */
export class ShotsError extends Error {
  /**
   * @param {string} message
   * @param {number} [exitCode]
   */
  constructor(message, exitCode = EXIT.USAGE) {
    super(message);
    this.name = 'ShotsError';
    this.exitCode = exitCode;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// CLI

/**
 * One flag. Every module exports `flags: FlagSpec[]`; cli.mjs only collects them.
 * @typedef {Object} FlagSpec
 * @property {string} name            long name without dashes, kebab-case (`display-width`)
 * @property {'boolean'|'string'|'number'|'list'} type   `list` splits on commas and may repeat
 * @property {string} description     one line for --help
 * @property {string} [short]         one-letter alias
 * @property {string} [placeholder]   shown in --help, e.g. `<sel>`
 * @property {boolean} [multiple]     may be given more than once (strings collect into an array)
 * @property {string[]} [choices]     allowed values for a string flag
 * @property {string|number|boolean|string[]} [default]
 * @property {string} [env]           environment variable read when the flag is absent (`SHOTS_JOBS`)
 * @property {string[]} [commands]    commands that accept the flag; absent means every command
 */

/**
 * What a command handler gets. `flags` holds parsed values keyed by camelCase name (`devicePixels`).
 * @typedef {Object} CommandContext
 * @property {string} command
 * @property {string[]} positionals   arguments after the command
 * @property {Record<string, any>} flags
 * @property {string} cwd             the project directory (process.cwd())
 * @property {string[]} argv            the raw arguments after `shots`, for manifest.json
 * @property {string} engineDir       the folder of package.json
 * @property {string} engineVersion   version from package.json
 * @property {(msg: string) => void} log   progress to stderr; stdout is kept for the last line
 */

/**
 * What a command handler returns. cli.mjs turns it into the last stdout line and the exit code.
 * @typedef {Object} RunOutcome
 * @property {number} exitCode        one of EXIT
 * @property {number} shots
 * @property {number} failures        failure groups at level `error` (report.md entries)
 * @property {number} [warnings]
 * @property {number|null} [changed]  shots changed against the baseline; null or absent without --baseline
 * @property {string|null} report     path of report.md relative to cwd
 * @property {string} [note]          short extra text, e.g. `stub run`
 * @property {string} [unit]          what `shots` counts in the summary line; `pages` for doc, `files` for drawio
 * @property {string[]} [extra]       more summary parts after the warnings, e.g. `6 hidden slides`
 */

/** @typedef {(ctx: CommandContext) => Promise<RunOutcome>} CommandHandler */

// ---------------------------------------------------------------------------------------------------------------
// Shots and checks

/** @typedef {{ width: number, height: number, dpr: number }} Size   CSS pixels and device pixel ratio */
/** @typedef {{ x: number, y: number, width: number, height: number }} Box   CSS pixels, page coordinates */

/**
 * When a shot may be taken. A string is a selector.
 * @typedef {string | { selector: string } | { fn: string }} ReadySpec
 */

/**
 * One interaction step for states and `shots page`. Run by page.mjs `applyActions`.
 * @typedef {{ click: string } | { press: string } | { hover: string } | { fill: string, text: string }
 *   | { eval: string } | { waitFor: string } | { waitForFn: string }} Action
 */

/**
 * One result of a check on one shot.
 * @typedef {Object} CheckResult
 * @property {string} check           id from measure.mjs CHECKS, e.g. `hscroll`, `text-overflow`, `axe:color-contrast`
 * @property {'error'|'warn'} level
 * @property {string|null} selector   short unique selector of the element, null for page-level checks
 * @property {string|number|null} value   the measured value (`11px`, `3.1:1`, `+24px`)
 * @property {string} message
 * @property {Box} [box]
 * @property {string} [crop]          crops/<shot>-<check>.png, relative to the run folder
 */

/**
 * axe-core summary for one shot. `incomplete` is counted, not listed.
 * @typedef {Object} AxeSummary
 * @property {'contrast'|'all'|'off'} mode
 * @property {number} violations
 * @property {number} incomplete
 */

/**
 * Everything measured on one shot, from measure.mjs.
 * @typedef {Object} Measurement
 * @property {CheckResult[]} results
 * @property {AxeSummary|null} axe
 * @property {Record<string, number>} metrics   e.g. scrollWidth, scrollHeight, minFontPx
 * @property {Record<string, Box>} boxes        element boxes keyed by selector, for report.json
 */

/**
 * Diff of one shot against the baseline.
 * @typedef {Object} ShotDiff
 * @property {string} shot
 * @property {'same'|'changed'|'added'|'removed'|'text'} status   text: same pixels, changed aria snapshot
 * @property {number} pixels          changed pixels after masks
 * @property {number} ratio           pixels / area of the larger image
 * @property {{ width: number, height: number }|null} sizeA   null when absent in that run
 * @property {{ width: number, height: number }|null} sizeB
 * @property {boolean} resized        sizes differ; the smaller image was padded
 * @property {string|null} file       diff/<shot>.png
 * @property {Box[]} regions          bounding boxes of changed areas, for crops
 * @property {string[]} crops         crops of changed regions, relative to the run folder
 */

/**
 * The diff section of report.json.
 * @typedef {Object} DiffReport
 * @property {string} baseline        folder compared against
 * @property {string|null} refused    reason when versions differ, else null
 * @property {string[]} warnings      e.g. `hosts differ: laptop vs server`
 * @property {ShotDiff[]} shots
 * @property {string|null} changedSheet   sheets/changed.png
 * @property {{ file: string, lines: number, more: number }|null} aria   aria-diff.md, capped at 30 lines per shot
 */

/**
 * One saved shot. File names: shots/<theme>-<w>x<h>-<page>[-<state>].png, sizes in CSS pixels.
 * @typedef {Object} ShotRecord
 * @property {string} name            file stem, e.g. `dark-1500x1000-runs-empty`
 * @property {string} file            relative to the run folder
 * @property {string[]} [tiles]       extra files for --full, viewport-high tiles in order
 * @property {'page'|'state'|'frame'|'svg'|'doc'|'drawio'} kind
 * @property {string} page
 * @property {string|null} theme
 * @property {string|null} state
 * @property {Size} size
 * @property {string} url
 * @property {'css'|'device'} scale
 * @property {boolean} full
 * @property {boolean} simulated      a route mocked a response
 * @property {number|null} [frameMs]  frames only
 * @property {string|null} [aria]     aria/<name>.yml, without boxes
 * @property {Measurement|null} measure
 * @property {ShotDiff|null} [diff]
 * @property {{ loadMs: number, settleMs: number, shotMs: number }} timings
 */

/**
 * A failure group in report.md: one defect on many shots is one entry.
 * @typedef {Object} FailureGroup
 * @property {string} check
 * @property {'error'|'warn'} level
 * @property {string|null} selector
 * @property {string|number|null} value
 * @property {string} message         of the first result in the group
 * @property {string[]} shots
 * @property {number} count           results in the group; above shots.length when one shot has several elements
 */

/**
 * A contact sheet. Cell labels are spreadsheet style (`B2` = column B, row 2) and map to shot names.
 * @typedef {Object} SheetRecord
 * @property {string} name
 * @property {string} file            sheets/<name>.png
 * @property {'claude'|'claude-std'|'gemini'} budget
 * @property {number} width
 * @property {number} height
 * @property {Record<string, string>} cells
 */

// ---------------------------------------------------------------------------------------------------------------
// Run output

/**
 * report.json. Holds every measurement; report.md lists only failures and changes.
 * @typedef {Object} Report
 * @property {number} schema          SCHEMA_VERSION
 * @property {string} run             run folder name (`r3` or the --label)
 * @property {string} command
 * @property {{ shots: number, failures: number, warnings: number, changed: number|null, axeIncomplete: number }} summary
 * @property {FailureGroup[]} failures
 * @property {ShotRecord[]} shots
 * @property {string[]} reviewSet     shot names of the review set: every page x theme at the main size
 * @property {DiffReport|null} diff
 * @property {Record<string, number>} stageMs   wall-clock time per stage (prepare, services, warmup, capture, ...)
 * @property {string[]} [notes]       lines under the findings in report.md (doc, drawio)
 * @property {string} [unit]          what the header counts instead of shots (`pages`, `files`)
 * @property {number} [count]         the number in the header with `unit`
 */

/**
 * manifest.json. Says how and where the run was made, so a later diff can refuse or warn.
 * @typedef {Object} Manifest
 * @property {number} schema
 * @property {string} run
 * @property {string} createdAt       ISO time
 * @property {string} command
 * @property {string[]} argv
 * @property {Record<string, any>} options   parsed flags
 * @property {{ dir: string, commit: string|null, dirty: boolean|null }} project
 * @property {{ version: string, commit: string|null }} engine
 * @property {{ name: string, os: string, platform: string, arch: string, release: string, node: string }} host
 * @property {{ version: string }} playwright
 * @property {{ name: string, build: string|null, version: string|null }} browser   version is null until launched
 * @property {string|null} configHash  sha256 of shots.config.mjs, null without config
 * @property {Record<string, SheetRecord>} sheets   keyed by sheet name, with the cell map
 * @property {{ name: string, file: string, simulated: boolean }[]} shots
 */
