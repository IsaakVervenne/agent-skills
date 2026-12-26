// The browser pool: a few browsers with two contexts each pull shots from one queue. Several browser
// processes scale where one browser with many contexts does not.
import { launchBrowser } from './browser.mjs';

/** @typedef {import('playwright-core').Browser} Browser */

/**
 * How many browsers a run starts: at most `jobs`, and at most max(1, floor(shots / 8)), so each context gets at
 * least four shots and a small run launches one browser.
 * @param {number} shots
 * @param {number} jobs
 */
export function browserCount(shots, jobs) {
  return Math.max(1, Math.min(Math.floor(jobs) || 1, Math.floor(shots / 8)));
}

/**
 * Runs `worker` once per spec and returns the results in spec order. The worker gets the browser of its lane and
 * opens its own context, because sizes and themes differ per shot. A worker should record its own failures; an
 * error it throws stops the lane's queue and is rethrown after every lane has finished.
 * @template S, R
 * @param {S[]} specs
 * @param {(browser: Browser, spec: S, index: number) => Promise<R>} worker
 * @param {{ jobs?: number, contexts?: number, launch?: () => Promise<Browser>, onBrowser?: (b: Browser) => void }} [options]
 * @returns {Promise<R[]>}
 */
export async function runPool(specs, worker, { jobs = 4, contexts = 2, launch = launchBrowser, onBrowser } = {}) {
  if (!specs.length) return [];
  const browsers = await Promise.all(Array.from({ length: browserCount(specs.length, jobs) }, () => launch()));
  browsers.forEach((b) => onBrowser?.(b));
  /** @type {R[]} */
  const results = new Array(specs.length);
  let next = 0;
  let failed = false;
  /** @param {Browser} browser */
  const lane = async (browser) => {
    while (!failed && next < specs.length) {
      const i = next++;
      try {
        results[i] = await worker(browser, specs[i], i);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  try {
    const lanes = await Promise.allSettled(browsers.flatMap((b) => Array.from({ length: contexts }, () => lane(b))));
    const err = lanes.find((l) => l.status === 'rejected');
    if (err) throw /** @type {PromiseRejectedResult} */ (err).reason;
  } finally {
    await Promise.all(browsers.map((b) => b.close().catch(() => undefined)));
  }
  return results;
}
