// Fixture tests for the checks: each check has a page that fails it and one that passes. Starts a browser.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { launchBrowser, newShotContext, settle } from '../src/browser.mjs';
import { CHECKS, measure, resolveLevels, watchPage } from '../src/measure.mjs';

const FIXTURES = join(import.meta.dirname, 'fixtures', 'checks');
/** fold and ids are on for every page, so the passing pages also prove those checks stay quiet elsewhere. */
const OPTIONS = { fold: true, ids: '.id', minFont: 12, console: { allow: ['known noise'] } };

/** @type {import('playwright-core').Browser} */
let browser;
/** @type {import('playwright-core').BrowserContext} */
let context;
before(async () => {
  browser = await launchBrowser();
  context = await newShotContext(browser, { size: { width: 800, height: 600, dpr: 1 } });
});
after(async () => {
  await context?.close();
  await browser?.close();
});

/**
 * @param {string} file
 * @param {import('../src/measure.mjs').CheckOptions} [options]
 * @param {(page: import('playwright-core').Page) => Promise<void>} [inspect]
 */
async function run(file, options = OPTIONS, inspect) {
  const page = await context.newPage();
  const watch = watchPage(page, options);
  try {
    await page.goto(pathToFileURL(join(FIXTURES, file)).href);
    await settle(page, null);
    const m = await measure(page, { ...options, watch });
    if (inspect) await inspect(page);
    return m;
  } finally {
    watch.dispose();
    await page.close();
  }
}

const fileOf = (/** @type {string} */ check) => check.replace(':', '-');

for (const check of Object.keys(CHECKS)) {
  test(`${check}: failing fixture is flagged`, async (t) => {
    const m = await run(`${fileOf(check)}.fail.html`);
    const hits = m.results.filter((r) => r.check === check);
    t.diagnostic(hits.map((r) => `${r.selector ?? '(page)'} ${r.value}: ${r.message}`).join('\n'));
    assert.ok(hits.length > 0, `no ${check} result; got ${JSON.stringify(m.results)}`);
    for (const r of hits) assert.equal(r.level, 'error');
    for (const r of hits.filter((h) => h.selector)) assert.ok(r.box && m.boxes[r.selector], `no box for ${r.selector}`);
  });
  test(`${check}: passing fixture has no results at all`, async () => {
    const m = await run(`${fileOf(check)}.pass.html`);
    assert.deepEqual(m.results, []);
  });
}

test('text-overflow names every box', async () => {
  const m = await run('text-overflow.fail.html');
  const sels = m.results.filter((r) => r.check === 'text-overflow').map((r) => r.selector);
  assert.deepEqual(sels.sort(), ['div.clipped', 'div.ellipsis-unclipped', 'div.nowrap']);
});

test('control-truncated catches placeholder, value, select text and button; scrollWidth misses some', async (t) => {
  /** @type {Record<string, { scrollWidth: number, clientWidth: number }>} */
  let scroll = {};
  const m = await run('control-truncated.fail.html', OPTIONS, async (page) => {
    scroll = await page.evaluate(() =>
      Object.fromEntries(
        ['#ph', '#val', '#sel', '#sel-flat', '#sel-edge', '#btn'].map((s) => {
          const el = /** @type {HTMLElement} */ (document.querySelector(s));
          return [s, { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }];
        }),
      ),
    );
  });
  const flagged = m.results.filter((r) => r.check === 'control-truncated').map((r) => r.selector);
  assert.deepEqual(flagged.sort(), ['#btn', '#ph', '#sel', '#sel-edge', '#sel-flat', '#val']);
  const missed = Object.entries(scroll).filter(([, v]) => v.scrollWidth <= v.clientWidth).map(([s]) => s);
  t.diagnostic(`scrollWidth > clientWidth would miss: ${missed.join(', ') || 'none'}; raw ${JSON.stringify(scroll)}`);
});

test('min-font measures transform and viewBox scale', async () => {
  const m = await run('min-font.fail.html');
  const got = Object.fromEntries(m.results.filter((r) => r.check === 'min-font').map((r) => [r.selector, r.value]));
  assert.deepEqual(got, { 'p.small': '10px', 'p.scaled': '8px', text: '8px' });
  assert.equal(m.metrics.minFontPx, 8);
});

test('font-face flags the missing bold and italic faces', async () => {
  const m = await run('font-face.fail.html');
  const got = m.results.filter((r) => r.check === 'font-face').map((r) => r.value);
  assert.deepEqual(got.sort(), ['"Fixture Sans" 400 italic', '"Fixture Sans" 700']);
});

test('console reports console.error, page errors and failed requests, minus the allow-list', async () => {
  const m = await run('console.fail.html');
  const got = m.results.filter((r) => r.check === 'console').map((r) => String(r.value));
  assert.ok(got.some((v) => v.startsWith('console: render failed')), got.join('\n'));
  assert.ok(got.some((v) => v.startsWith('pageerror: late boom')), got.join('\n'));
  assert.ok(got.some((v) => v.startsWith('request:') && v.includes('missing-image.png')), got.join('\n'));
});

test('levels: warn and off from the config', async () => {
  const warn = await run('hscroll.fail.html', { ...OPTIONS, levels: { hscroll: 'warn' }, axe: 'off' });
  assert.equal(warn.results.find((r) => r.check === 'hscroll')?.level, 'warn');
  assert.equal(warn.axe, null);
  const off = await run('console.fail.html', { ...OPTIONS, levels: { console: 'off' } });
  assert.equal(off.results.filter((r) => r.check === 'console').length, 0);
  assert.throws(() => resolveLevels({ 'text-overflw': 'warn' }), /unknown check/);
});

test('axe: contrast counts incomplete; all runs more rules', async () => {
  const c = await run('axe-color-contrast.fail.html');
  assert.equal(c.axe?.mode, 'contrast');
  assert.equal(c.axe?.violations, 1);
  assert.match(String(c.results.find((r) => r.check === 'axe:color-contrast')?.value), /^2\.\d+:1$/);
  const all = await run('console.fail.html', { ...OPTIONS, axe: 'all' });
  assert.equal(all.axe?.mode, 'all');
  assert.equal(typeof all.axe?.incomplete, 'number');
});

test('axe runs on a page whose CSP blocks inline scripts', async () => {
  const page = await context.newPage();
  try {
    await page.route('http://csp.test/', (route) =>
      route.fulfill({
        path: join(FIXTURES, 'axe-color-contrast.fail.html'),
        headers: { 'content-type': 'text/html', 'content-security-policy': "script-src 'self'" },
      }),
    );
    await page.goto('http://csp.test/');
    const m = await measure(page, OPTIONS);
    assert.equal(m.axe?.violations, 1);
  } finally {
    await page.close();
  }
});

test('a bad ids selector is a config error', async () => {
  await assert.rejects(run('id-break.pass.html', { ...OPTIONS, ids: 'td[' }), /not a valid selector/);
});
