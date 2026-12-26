// The project config: loading and checking shots.config.mjs, the cached `prepare` steps, and the
// services with free named ports, readiness polling and process-group teardown.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, rmSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseSize } from './browser.mjs';
import { EXIT, ShotsError } from './types.mjs';

/** @typedef {import('./types.mjs').Size} Size */
/** @typedef {import('./types.mjs').Action} Action */
/** @typedef {import('./types.mjs').ReadySpec} ReadySpec */

export const CONFIG_FILE = 'shots.config.mjs';
export const CONFIG_VERSION = 1;

/**
 * @typedef {Object} PageSpec
 * @property {string} name
 * @property {string | ((vars: Record<string, string>) => string | Promise<string>)} path   a function runs after
 *   prepare and services, for paths that hold ids from seeded data
 * @property {ReadySpec|null} ready
 * @property {boolean} fold
 * @property {boolean} full
 * @property {Size[]|null} sizes      null: every config size
 */

/**
 * @typedef {Object} RouteSpec
 * @property {any} [json]
 * @property {string} [file]   relative to the config file
 * @property {number} [status]
 * @property {string} [body]
 * @property {string} [contentType]
 */

/**
 * @typedef {Object} StateSpec
 * @property {string} name
 * @property {string} page
 * @property {Action[]} actions
 * @property {Record<string, RouteSpec>} route
 * @property {Record<string, string>} localStorage
 * @property {Record<string, any>|null} emulateMedia
 * @property {ReadySpec|null} ready     waited for after the actions
 * @property {Size[]|null} sizes
 * @property {string[]|null} themes
 */

/**
 * @typedef {Object} ServiceSpec
 * @property {string} name
 * @property {string} cmd
 * @property {string} cwd
 * @property {string[]} ports
 * @property {number|null} node
 * @property {Record<string, string>} env
 * @property {string|null} ready      URL polled until it answers below 500
 * @property {number} readyTimeout    ms
 */

/**
 * @typedef {Object} PrepareStep
 * @property {string} cwd
 * @property {string} cmd
 * @property {string[]} cacheOn
 * @property {string|null} creates     rerun when this path is missing, even if cacheOn did not change
 * @property {number|null} node
 * @property {Record<string, string>} env
 */

/**
 * @typedef {Object} Config
 * @property {string} file
 * @property {string} dir               folder of the config file
 * @property {string} hash              sha256 of the config file
 * @property {PrepareStep[]} prepare
 * @property {ServiceSpec[]} services
 * @property {string|null} baseUrl
 * @property {Size[]} sizes
 * @property {Size} mainSize
 * @property {Record<string, { colorScheme?: 'light'|'dark', localStorage?: Record<string, string> }>} themes
 * @property {PageSpec[]} pages
 * @property {StateSpec[]} states
 * @property {Record<string, any>} checks
 * @property {string[]} mask
 * @property {string[]} diffMask
 * @property {Record<string, string>} replace
 * @property {Partial<import('./browser.mjs').ContextDefaults>} defaults   clock, time, timezoneId, locale
 * @property {{ beforeShot?: (page: import('playwright-core').Page, shot: Record<string, any>) => Promise<void> }} hooks
 */

/**
 * @param {unknown} v
 * @param {string} what
 * @returns {Size[]|null}
 */
function sizes(v, what) {
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v) || !v.length) throw new ShotsError(`${what}: sizes must be a non-empty list like ['1500x1000@2']`);
  return v.map((s) => parseSize(s));
}

/** @param {unknown} v */
const list = (v) => (v === undefined || v === null ? [] : [v].flat().map(String));

/**
 * Keyed state fields run in a fixed order: fill, click, press, hover (hover last, so the pointer stays). `actions`
 * gives an explicit order and runs after them.
 * @param {Record<string, any>} s
 * @returns {Action[]}
 */
function stateActions(s) {
  /** @type {Action[]} */
  const out = [];
  for (const [sel, text] of Object.entries(s.fill ?? {})) out.push({ fill: sel, text: String(text) });
  for (const sel of list(s.click)) out.push({ click: sel });
  for (const key of list(s.press)) out.push({ press: key });
  for (const sel of list(s.hover)) out.push({ hover: sel });
  for (const a of s.actions ?? []) out.push(a);
  return out;
}

/**
 * Loads shots.config.mjs (or --config) and returns it normalised. Exit 2 on a missing file, a wrong
 * `shotsVersion` or a malformed entry.
 * @param {string} cwd
 * @param {Record<string, any>} flags
 * @returns {Promise<Config>}
 */
export async function loadConfig(cwd, flags = {}) {
  const file = resolve(cwd, flags.config ?? CONFIG_FILE);
  if (!existsSync(file)) throw new ShotsError(`no config at ${file}; add ${CONFIG_FILE} or pass --config <file>`);
  const source = await readFile(file);
  /** @type {any} */
  let mod;
  try {
    // The hash in the URL makes a second load in the same process see an edited file.
    mod = await import(`${pathToFileURL(file).href}?h=${createHash('sha256').update(source).digest('hex').slice(0, 12)}`);
  } catch (err) {
    throw new ShotsError(`cannot load ${file}: ${/** @type {Error} */ (err).message}`);
  }
  if (mod.shotsVersion !== CONFIG_VERSION) {
    throw new ShotsError(`${file} has shotsVersion ${mod.shotsVersion ?? '(none)'}; this engine reads version ${CONFIG_VERSION}`);
  }
  const c = mod.default;
  if (!c || typeof c !== 'object') throw new ShotsError(`${file} has no default export object`);
  const dir = dirname(file);


  const allSizes = sizes(c.sizes ?? ['1500x1000@2'], 'config');
  const mainSize = c.mainSize ? parseSize(c.mainSize) : allSizes[0];
  const themes = c.themes && Object.keys(c.themes).length ? c.themes : { default: {} };

  const pages = Object.entries(c.pages ?? {}).map(([name, p]) => {
    const o = typeof p === 'string' || typeof p === 'function' ? { path: p } : p;
    if (!o?.path) throw new ShotsError(`page "${name}" has no path`);
    return /** @type {PageSpec} */ ({
      name,
      path: o.path,
      ready: o.ready ?? c.ready ?? null,
      fold: !!o.fold,
      full: !!o.full,
      sizes: sizes(o.sizes, `page ${name}`),
    });
  });
  if (!pages.length) throw new ShotsError(`${file} names no pages`);
  const pageNames = new Set(pages.map((p) => p.name));

  const states = Object.entries(c.states ?? {}).map(([name, s]) => {
    if (!pageNames.has(s?.page)) throw new ShotsError(`state "${name}" names unknown page "${s?.page}"`);
    return /** @type {StateSpec} */ ({
      name,
      page: s.page,
      actions: stateActions(s),
      route: s.route ?? {},
      localStorage: s.localStorage ?? {},
      emulateMedia: s.emulateMedia ?? null,
      ready: s.ready ?? null,
      sizes: sizes(s.sizes ?? c.stateSizes, `state ${name}`),
      themes: s.themes ?? null,
    });
  });

  const services = (c.services ?? []).map((/** @type {any} */ s, /** @type {number} */ i) => {
    if (!s?.cmd) throw new ShotsError(`service ${s?.name ?? i} has no cmd`);
    return /** @type {ServiceSpec} */ ({
      name: String(s.name ?? `service${i + 1}`),
      cmd: String(s.cmd),
      cwd: resolve(cwd, s.cwd ?? '.'),
      ports: list(s.ports),
      node: s.node ?? null,
      env: s.env ?? {},
      ready: s.ready ?? null,
      readyTimeout: s.readyTimeout ?? 120_000,
    });
  });

  const prepare = (c.prepare ?? []).map((/** @type {any} */ p) => /** @type {PrepareStep} */ ({
    cwd: resolve(cwd, p.cwd ?? '.'),
    cmd: String(p.cmd),
    cacheOn: list(p.cacheOn),
    creates: p.creates ?? null,
    node: p.node ?? null,
    env: p.env ?? {},
  }));

  return {
    file,
    dir,
    hash: createHash('sha256').update(source).digest('hex'),
    prepare,
    services,
    baseUrl: c.baseUrl ?? null,
    sizes: allSizes,
    mainSize,
    themes,
    pages,
    states,
    checks: c.checks ?? {},
    mask: list(c.mask),
    diffMask: list(c.diffMask),
    replace: c.replace ?? {},
    defaults: c.defaults ?? {},
    hooks: c.hooks ?? {},
  };
}

/**
 * Fills `{port.web}`, `{data}`, `{tmp}` and `{root}`. Unknown placeholders stay as they are, so JSON or shell braces
 * in a command survive.
 * @param {string} text
 * @param {Record<string, string>} vars
 */
export function fill(text, vars) {
  return String(text).replace(/\{([a-z][\w.-]*)\}/gi, (m, key) => (key in vars ? vars[key] : m));
}

/**
 * @param {Record<string, string>} env
 * @param {Record<string, string>} vars
 */
const fillEnv = (env, vars) => Object.fromEntries(Object.entries(env).map(([k, v]) => [k, fill(v, vars)]));

/** @type {Map<number, string>} */
const nodeDirs = new Map();

/**
 * PATH for a step or service marked `node: <major>`: SHOTS_NODE<major>_BIN (say SHOTS_NODE24_BIN), else
 * ~/.local/node<major>/bin when it exists, else PATH as is. The version is checked once, so a
 * wrong Node fails with a clear message instead of an odd npm error.
 * @param {number|null} major
 * @returns {string}
 */
function pathFor(major) {
  const base = process.env.PATH ?? '';
  if (!major) return base;
  let dir = nodeDirs.get(major);
  if (dir === undefined) {
    const candidate = process.env[`SHOTS_NODE${major}_BIN`] || join(homedir(), '.local', `node${major}`, 'bin');
    dir = existsSync(join(candidate, process.platform === 'win32' ? 'node.exe' : 'node')) ? candidate : '';
    const path = dir ? `${dir}${delimiter}${base}` : base;
    let version = '';
    try {
      version = execFileSync('node', ['--version'], { env: { ...process.env, PATH: path }, encoding: 'utf8' }).trim();
    } catch {}
    if (!version.startsWith(`v${major}.`)) {
      throw new ShotsError(`needs Node ${major}, found ${version || 'no node'} on PATH; install it or set SHOTS_NODE${major}_BIN`);
    }
    nodeDirs.set(major, dir);
  }
  return dir ? `${dir}${delimiter}${base}` : base;
}

/**
 * Where a run keeps state between runs: {data} and the prepare stamps live under .shots/, which the project
 * git-ignores. {tmp} is not here: it belongs to one run and lives in that run's folder.
 * @param {string} cwd
 * @param {string} out   the --out folder
 */
export function stateDirs(cwd, out = '.shots') {
  const root = resolve(cwd, out);
  return { data: join(root, 'data'), cache: join(root, 'cache') };
}

/**
 * Runs one shell command with output to a log file. Resolves to the exit code.
 * @param {string} cmd
 * @param {{ cwd: string, env: NodeJS.ProcessEnv, log: string, detached?: boolean }} o
 */
function shell(cmd, o) {
  const fd = openSync(o.log, 'a');
  // `shell: true` on Windows is cmd.exe with the command passed verbatim; as an argument, quotes in it would break.
  const child = spawn(cmd, {
    shell: process.platform === 'win32' ? true : 'bash',
    cwd: o.cwd,
    env: o.env,
    stdio: ['ignore', fd, fd],
    detached: o.detached ?? false,
    windowsHide: true,
  });
  closeSync(fd);
  return child;
}

/**
 * @param {string} file
 * @param {number} [lines]
 */
async function tail(file, lines = 15) {
  try {
    return (await readFile(file, 'utf8')).trimEnd().split('\n').slice(-lines).join('\n');
  } catch {
    return '';
  }
}

/**
 * Runs the prepare steps. Each step is skipped when the hash of its cacheOn files, its command and its Node
 * are the same as last time and its `creates` path exists. Exit 3 when a step fails.
 * @param {Config} config
 * @param {{ cwd: string, out: string, logDir: string, tmp: string, log: (m: string) => void }} ctx
 * @returns {Promise<{ ran: number, skipped: number }>}
 */
export async function prepare(config, ctx) {
  const dirs = stateDirs(ctx.cwd, ctx.out);
  await mkdir(dirs.cache, { recursive: true });
  await mkdir(dirs.data, { recursive: true });
  const vars = { data: dirs.data, root: ctx.cwd, tmp: ctx.tmp };
  let ran = 0;
  let skipped = 0;
  for (const [i, step] of config.prepare.entries()) {
    const cmd = fill(step.cmd, vars);
    // {tmp} is another path in every run, so the hashes keep the placeholder: else a step that uses it never skips.
    const id = `${step.cwd}\n${fill(step.cmd, { ...vars, tmp: '{tmp}' })}`;
    const h = createHash('sha256').update(`${id}\n${step.node ?? ''}\n`);
    for (const f of step.cacheOn) {
      const path = resolve(step.cwd, fill(f, vars));
      h.update(existsSync(path) ? readFileSync(path) : 'missing');
    }
    const key = h.digest('hex');
    const stamp = join(dirs.cache, `prepare-${createHash('sha256').update(id).digest('hex').slice(0, 16)}`);
    const creates = step.creates ? resolve(step.cwd, fill(step.creates, vars)) : null;
    const same = step.cacheOn.length > 0 && (await readFile(stamp, 'utf8').catch(() => '')) === key;
    if (same && (!creates || existsSync(creates))) {
      skipped++;
      continue;
    }
    const log = join(ctx.logDir, `prepare-${i + 1}.log`);
    const env = { ...process.env, ...fillEnv(step.env, vars), PATH: pathFor(step.node) };
    const start = Date.now();
    ctx.log(`prepare ${i + 1}: ${cmd}`);
    const code = await new Promise((done) => {
      const child = shell(cmd, { cwd: step.cwd, env, log });
      child.on('exit', (c, sig) => done(c ?? (sig ? 128 : 1)));
      child.on('error', () => done(127));
    });
    if (code !== 0) {
      throw new ShotsError(`prepare step ${i + 1} (${cmd}) failed with exit ${code}; log ${log}:\n${await tail(log)}`, EXIT.SERVICE);
    }
    ctx.log(`prepare ${i + 1}: done in ${((Date.now() - start) / 1000).toFixed(1)} s`);
    if (step.cacheOn.length) await writeFile(stamp, key);
    ran++;
  }
  return { ran, skipped };
}

/**
 * Picks free ports by binding port 0 for every name at once, so two names never get the same port.
 * @param {string[]} names
 * @returns {Promise<Record<string, number>>}
 */
async function freePorts(names) {
  const servers = await Promise.all(
    names.map(
      () =>
        /** @type {Promise<import('node:net').Server>} */ (
          new Promise((ok, fail) => {
            const s = createServer();
            s.once('error', fail);
            s.listen(0, '127.0.0.1', () => ok(s));
          })
        ),
    ),
  );
  const ports = Object.fromEntries(names.map((n, i) => [n, /** @type {import('node:net').AddressInfo} */ (servers[i].address()).port]));
  await Promise.all(servers.map((s) => new Promise((ok) => s.close(ok))));
  return ports;
}

/**
 * Kills a process group: `kill -<pgid>` on Linux, `taskkill /T /F` on Windows, so `npm run dev` leaves no
 * Vite behind.
 * @param {number} pid
 * @param {NodeJS.Signals} signal
 */
function killGroup(pid, signal) {
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-pid, signal);
  } catch {}
}

/** @param {number} pid */
function groupAlive(pid) {
  try {
    process.kill(process.platform === 'win32' ? pid : -pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** @param {number} ms */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Starts the services in order, each in its own process group, and waits for its ready URL. A service that exits
 * or stays unready ends the run with exit 3 and the tail of its log. The returned stop() kills every group; it also
 * runs on SIGINT, SIGTERM and SIGHUP, because a timeout around `shots` signals only the engine's own group. A signal
 * skips the caller's cleanup, so it deletes ctx.tmp here too.
 * @param {Config} config
 * @param {{ cwd: string, out: string, logDir: string, tmp: string, log: (m: string) => void }} ctx
 * @returns {Promise<{ ports: Record<string, number>, baseUrl: string, vars: Record<string, string>, stop(): Promise<void> }>}
 */
export async function startServices(config, ctx) {
  const dirs = stateDirs(ctx.cwd, ctx.out);
  const names = [...new Set(config.services.flatMap((s) => s.ports))];
  const ports = await freePorts(names);
  /** @type {Record<string, string>} */
  const vars = { data: dirs.data, root: ctx.cwd, tmp: ctx.tmp };
  for (const [n, p] of Object.entries(ports)) vars[`port.${n}`] = String(p);

  /** @type {{ name: string, pid: number }[]} */
  const running = [];
  const killAll = () => running.forEach((r) => killGroup(r.pid, 'SIGKILL'));
  const onSignal = () => {
    killAll();
    try {
      rmSync(ctx.tmp, { recursive: true, force: true, maxRetries: 3 });
    } catch {}
    process.exit(130);
  };
  for (const sig of /** @type {NodeJS.Signals[]} */ (['SIGINT', 'SIGTERM', 'SIGHUP'])) process.once(sig, onSignal);
  process.once('exit', killAll);

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    for (const r of [...running].reverse()) killGroup(r.pid, 'SIGTERM');
    const until = Date.now() + 5000;
    while (running.some((r) => groupAlive(r.pid)) && Date.now() < until) await sleep(100);
    killAll();
    for (const sig of /** @type {NodeJS.Signals[]} */ (['SIGINT', 'SIGTERM', 'SIGHUP'])) process.off(sig, onSignal);
    process.off('exit', killAll);
  };

  try {
    for (const s of config.services) {
      const cmd = fill(s.cmd, vars);
      const log = join(ctx.logDir, `service-${s.name}.log`);
      const env = { ...process.env, ...fillEnv(s.env, vars), PATH: pathFor(s.node) };
      const child = shell(cmd, { cwd: s.cwd, env, log, detached: process.platform !== 'win32' });
      if (!child.pid) throw new ShotsError(`service ${s.name} did not start: ${cmd}`, EXIT.SERVICE);
      running.push({ name: s.name, pid: child.pid });
      /** @type {number|null} */
      let exited = null;
      child.on('exit', (c) => (exited = c ?? 1));
      const ready = s.ready ? fill(s.ready, vars) : null;
      const start = Date.now();
      ctx.log(`service ${s.name}: ${cmd}`);
      while (ready) {
        if (exited !== null) {
          throw new ShotsError(`service ${s.name} exited with ${exited} before ${ready} answered; log ${log}:\n${await tail(log)}`, EXIT.SERVICE);
        }
        if (Date.now() - start > s.readyTimeout) {
          throw new ShotsError(`service ${s.name}: ${ready} not ready after ${s.readyTimeout / 1000} s; log ${log}:\n${await tail(log)}`, EXIT.SERVICE);
        }
        try {
          const res = await fetch(ready, { signal: AbortSignal.timeout(2000), redirect: 'manual' });
          if (res.status < 500) break;
        } catch {}
        await sleep(200);
      }
      ctx.log(`service ${s.name}: ready in ${((Date.now() - start) / 1000).toFixed(1)} s`);
    }
  } catch (err) {
    await stop();
    throw err;
  }
  const baseUrl = fill(config.baseUrl ?? '', vars);
  if (!baseUrl) {
    await stop();
    throw new ShotsError('config has services but no baseUrl');
  }
  return { ports, baseUrl, vars, stop };
}

/**
 * Resolves a page path. A function gets {data}, {root} and the ports, for paths with ids of seeded data.
 * @param {PageSpec} page
 * @param {Record<string, string>} vars
 */
export async function pagePath(page, vars) {
  const p = typeof page.path === 'function' ? await page.path(vars) : page.path;
  if (typeof p !== 'string' || !p) throw new ShotsError(`page "${page.name}": path function returned ${JSON.stringify(p)}`);
  return fill(p, vars);
}

/**
 * Resolves a route's `file` against the config folder.
 * @param {Config} config
 * @param {string} file
 */
export function configPath(config, file) {
  return isAbsolute(file) ? file : join(config.dir, file);
}
