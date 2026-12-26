---
name: shots
description: "Take screenshots and measurements of web pages, SVGs, HTML animations, office documents and draw.io diagrams with one command: a fixed matrix of pages, sizes and themes, a short failure report (sideways scroll, truncated controls, small text, contrast, console errors), contact sheets and a diff against an earlier run. Use before claiming that a visual change works, for UI reviews, and to check slides or diagrams."
license: MIT
compatibility: "Needs Node 22 or later and a one-time browser download. `doc` also needs LibreOffice and uv, `drawio` needs draw.io desktop and uv."
---

# shots: screenshots and measurements

`shots` shoots the same pages the same way every run, measures what a screenshot hides, writes a short text report and
keeps image tokens low.

## Run it

`shots` below stands for:

```sh
node "${CLAUDE_SKILL_DIR}/shots.mjs"
```

When that path still reads `CLAUDE_SKILL_DIR`, use the folder that holds this SKILL.md instead. The first time, and after
an update, run `shots setup`. It installs the pinned npm packages next to the script, downloads the headless Chromium
build they need (about 270 MB on disk, into Playwright's shared cache) and starts it once. Tell the user before that download.

Run every command from the project root. `shots run` needs a `shots.config.mjs` there. When there is none, copy
[shots.config.example.mjs](shots.config.example.mjs), fill in the project's start command, pages and themes, and add
`.shots/` to `.gitignore`. Without a config, `shots page` still shoots single pages.

## Commands

```sh
shots run --label r1                          # the matrix from shots.config.mjs
shots run --label r2 --baseline r1            # round 2: the same matrix, compared with round 1
shots run --only home --theme dark --size 390x844@2       # a slice, for a fix-and-look loop
shots page docs/demo.html --click '#open' --press Tab     # one or more pages without a config
shots frames anim.html --at 0,250ms,1s,2s     # animation frames at fixed times (or --fps 4 --duration 3s)
shots svg 'docs/**/*.svg'                     # SVGs the way Markdown shows them (an <img>)
shots doc slides/deck.pptx                    # .pptx .docx .odp .odt .xlsx .pdf: a PNG per page, text checks
shots drawio figs/*.drawio --min-px 14        # a PNG next to each .drawio, diagram checks
shots diff <run-a> <run-b>                    # compare two run folders
shots sheet .shots/r1 --budget gemini         # new contact sheets for an existing run
```

`shots <command> --help` lists every flag.

## Look at the result, fewest tokens first

1. The last stdout line: `shots: 12 shots, 7 failures, report .shots/r1/report.md`. Exit 0 is clean, 1 a failed check,
   2 wrong usage or config, 3 a service that did not start.
2. `report.md`: only failures and changes, one line per defect with the shots it occurs in.
3. The review set (`reviewSet` in `report.json`): every page and theme at the main size. Open each one.
4. `sheets/`: layout across sizes and states. `manifest.json` maps a cell label such as `B2` to its shot. Never judge
   text size or contrast on a sheet, because its cells are scaled down.
5. The images in `crops/` and the shots that the report, the diff or a sheet cell points at.

With `--baseline`, start at `sheets/changed-*.png`, the diff crops and `aria-diff.md` (changed names and roles).

A clean report means that the measured checks passed. It says nothing about whether the page looks right, so step 3
stays necessary. In your answer, say which pages, sizes and themes you looked at and what you left out.

For `doc` and `drawio` the report names text past the page edge, text below `--min-pt` (9) or `--min-px` (12), and
overlaps. Overlaps are warnings, guessed from boxes. `--chars typographic` also flags dashes, arrows and no-break spaces.
Open the sheet once, and a page only where the report points. Text inside pictures on a slide is not read.

## Limits

- By default axe checks text contrast only. `--axe all` runs its other rules too. Automated checks find a part of all
  accessibility problems.
- Chromium only. Report Firefox and Safari as not verified.
- A run in another environment has other fonts, so compare runs made on the same machine.
- `shots run` executes the project's `shots.config.mjs`. In a project the user does not trust, read that file first.
- `shots drawio` replaces an existing PNG with the same name. When git does not track that PNG, ask first.
- Never put a real password in `--fill`: the whole command is saved in `manifest.json`.
- A missing converter for `doc` or `drawio` ends with exit 2 and names what to install. Pass that on to the user. Do not
  install it unasked.
- Clicks, waits and mocks for one app go in that project's `shots.config.mjs`. Do not change the engine for them.
