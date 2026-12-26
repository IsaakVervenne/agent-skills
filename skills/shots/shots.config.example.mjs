// The page matrix that `shots run` shoots. Copy this file to your project root as shots.config.mjs, edit it, and add
// `.shots/` to .gitignore: run folders, prepare stamps and the {data} folder live there.
// Everything specific to your app belongs in this file.
//
// Placeholders in strings: {port.<name>} is a free port per run, {data} a folder that survives between runs, {tmp} a
// fresh folder per run (in the run folder, deleted when the run ends), {root} the project root.

export const shotsVersion = 1;

export default {
  // Steps before the services start. Each reruns only when a `cacheOn` file changed or `creates` is missing.
  prepare: [
    { cmd: 'npm ci --no-audit --no-fund', cacheOn: 'package-lock.json', creates: 'node_modules' },
    // Demo data with every state the pages can show. Fixed ids and times keep diffs clean.
    // { cmd: 'node scripts/seed-demo.mjs {data}', cacheOn: ['scripts/seed-demo.mjs'], creates: '{data}/seed.json' },
  ],

  // Started before the shots and stopped after them, child processes included. `ready` is polled until it answers.
  // Commands run in bash, and in cmd.exe on Windows. `node: 24` picks another Node: SHOTS_NODE24_BIN, else
  // ~/.local/node24/bin, else the one on PATH.
  services: [
    {
      name: 'web',
      cmd: 'npm run dev -- --port {port.web} --strictPort',
      ports: ['web'],
      env: {},
      ready: 'http://localhost:{port.web}/',
    },
  ],
  baseUrl: 'http://localhost:{port.web}',
  // Plain HTML files need no service. Drop `services` and use the folder of this file:
  // baseUrl: new URL('.', import.meta.url).href,

  // WxH@dpr in CSS pixels. mainSize is the size of the review set (one shot per page and theme).
  sizes: ['1440x900@2', '390x844@2'],
  mainSize: '1440x900@2',
  // Sizes for states, when they need fewer than the pages.
  // stateSizes: ['1440x900@2'],

  // One entry per theme. colorScheme sets prefers-color-scheme; localStorage is set before the page loads.
  themes: {
    light: { colorScheme: 'light' },
    dark: { colorScheme: 'dark' },
  },

  // Waited for after the load event, before every shot. A selector, or { fn: '<JS expression>' }.
  // ready: '[data-loaded]',

  // name: path, or { path, ready, fold, full, sizes }. fold: true fails when the page scrolls vertically.
  // A path can be a function of the placeholders, for ids that only exist in seeded data.
  pages: {
    home: '/',
    // settings: { path: '/settings', fold: true },
  },

  // States the demo data does not show by itself: errors, empty lists, keyboard focus, long names.
  // Each takes fill, click, press, hover, actions, route, localStorage, emulateMedia, ready, sizes, themes.
  // A state with `route` is marked simulated in the manifest and on the sheets.
  states: {
    // 'home-empty': { page: 'home', route: { '**/api/items': { json: [] } } },
    // 'home-focus': { page: 'home', press: ['Tab', 'Tab'] },
    // 'home-long': { page: 'home', route: { '**/api/items': { file: 'shots/fixtures/long-names.json' } } },
  },

  checks: {
    // Smallest text size in CSS pixels, after transforms and SVG scaling.
    minFont: 12,
    // Elements whose text may not break over lines.
    // ids: 'td.order-number, code',
    // Console errors and failed requests to ignore, by a part of the message or URL. This replaces the level.
    // console: { allow: ['favicon.ico'] },
    // Level per check: 'error', 'warn' or 'off'. The checks are hscroll, text-overflow, control-truncated, fold,
    // min-font, id-break, font-face, console, axe:color-contrast.
    // 'min-font': 'warn',
  },

  // Hidden in every shot (live clocks, random avatars), and left out of diffs only.
  mask: [],
  diffMask: [],
  // Text that differs per run, as regex: replacement.
  replace: {},
  // Browser defaults: clock 'fixed' or 'running', time, timezoneId, locale.
  defaults: { locale: 'en-GB', timezoneId: 'UTC' },

  // hooks: { async beforeShot(page, shot) { /* clicks or waits only this app needs */ } },
};
