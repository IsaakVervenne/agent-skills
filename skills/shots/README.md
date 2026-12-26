# shots

A command-line tool, with a skill around it, that lets a coding agent check its own visual work. The
[main README](../../README.md#shots) shows an example. [SKILL.md](SKILL.md) holds the instructions the agent reads. This
page covers installing, configuring and developing the tool.

## Install

The plugin or skill install in the [main README](../../README.md#install) copies this folder. Then, once per machine:

```sh
node <this folder>/shots.mjs setup
```

`setup` needs Node 22 or later. It installs four pinned npm packages in this folder (`playwright-core`, `axe-core`,
`pixelmatch`, `pngjs`), downloads the matching headless Chromium into Playwright's shared browser cache, and starts it.
On a bare Linux machine Chromium can lack system libraries. `setup` then prints the command that installs them, which
needs root.

There is no global `shots` command. The agent calls `node <this folder>/shots.mjs`. For your own use, an alias works.

### Optional converters

| Command | Needs | Setting for another location |
|---|---|---|
| `shots doc` | [LibreOffice](https://www.libreoffice.org), [uv](https://docs.astral.sh/uv/) | `SHOTS_SOFFICE`, `SHOTS_UV` |
| `shots doc` on a PDF | uv | `SHOTS_UV` |
| `shots drawio` | [draw.io desktop](https://github.com/jgraph/drawio-desktop), uv | `SHOTS_DRAWIO`, `SHOTS_UV` |

A missing converter ends the command with exit code 2 and a line that says what to install. The other commands do not
need any of them. On a Linux machine without a display, draw.io needs one: point `SHOTS_DRAWIO` at a small script that
runs it through `xvfb-run`.

## Configuration

`shots run` reads `shots.config.mjs` in the current folder. Copy [shots.config.example.mjs](shots.config.example.mjs) and
edit it. Each key has a comment there. The parts are:

- `prepare` and `services`: how to build and start the app. Each service gets a free port, and everything it started is
  stopped after the run.
- `sizes`, `themes`, `pages`: the matrix. Every page is shot at every size in every theme.
- `states`: situations the page does not show by itself, such as an empty list, an error or a keyboard focus. A state can
  click, type, press keys or answer a request with invented data.
- `checks`: the smallest text size allowed, and a level (`error`, `warn` or `off`) per check.
- `mask`, `diffMask`, `replace`: parts that differ from run to run.

Every page load gets a fixed clock (15 January 2026, 09:30 UTC), the UTC time zone, the `en-GB` locale and reduced
motion. Change them under `defaults`.

## Checks

| Check | Fails when |
|---|---|
| `hscroll` | the page scrolls sideways |
| `text-overflow` | text is wider than its box |
| `control-truncated` | the value, chosen option or placeholder is wider than its field |
| `fold` | a page marked `fold: true` scrolls down |
| `min-font` | text is smaller than `checks.minFont` on screen, after transforms and SVG scaling |
| `id-break` | text matched by `checks.ids` breaks over lines |
| `font-face` | a weight or style is used that the web font does not declare |
| `console` | the page logs an error, throws one, or a request fails |
| `axe:color-contrast` | text contrast is below WCAG AA, measured by axe-core |

## Output

```
.shots/r1/
  report.md       failures and changes only
  report.json     every result per shot, and the review set
  manifest.json   versions, options, and which shot is in which sheet cell
  shots/          one image per page, size, theme and state
  sheets/         contact sheets, sized to the image limit of the model (--budget)
  crops/          a 1:1 crop per finding
  aria/           the accessibility tree of each page as text
```

The manifest and report hold your host name, folder paths and the full command, including text typed with `--fill`. Do not
pass real passwords that way, and keep `.shots/` out of git.

`shots run` executes `shots.config.mjs` and the commands in it. Read that file first in a project you do not know.
`shots drawio` replaces a PNG with the same name next to the diagram.

## Development

```sh
cd skills/shots
node shots.mjs setup
npm test
```

The tests for `doc` and `drawio` are skipped when their converters are missing. The CI workflow has jobs for
Linux and Windows, and one Linux job that installs LibreOffice and draw.io.

| File | Purpose |
|---|---|
| `shots.mjs` | entry point: `setup`, and a clear message when something is not installed |
| `src/cli.mjs` | flags and commands |
| `src/config.mjs` | the config, prepare steps and services |
| `src/browser.mjs` | browser launch, fixed clock, waiting until a page is stable |
| `src/capture.mjs`, `page.mjs`, `frames.mjs`, `svg.mjs` | the commands that shoot |
| `src/measure.mjs`, `report.mjs`, `sheet.mjs`, `diff.mjs` | checks, report, contact sheets, comparison |
| `src/doc.mjs`, `doc_pdf.py`, `drawio.mjs`, `drawio_check.py` | documents and diagrams |

## Licences

The code is [MIT](LICENSE). The npm packages are installed, not included: Playwright is Apache-2.0, axe-core is MPL-2.0,
pixelmatch is ISC and pngjs is MIT. `shots doc` fetches [PyMuPDF](https://pymupdf.io) through uv on first use. PyMuPDF is
AGPL-3.0 or commercial, which matters if you build a service on top of it.
