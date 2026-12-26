# Agent skills

Skills for [Claude Code](https://code.claude.com/docs/en/skills) and other coding agents that read the
[Agent Skills](https://agentskills.io) format. A skill is a folder with instructions, and sometimes a tool, that the
agent loads when a task calls for it. Each folder in [`skills/`](skills) works on its own, so install only what you want.

| Skill | What you get |
|---|---|
| [`shots`](#shots) | Your agent checks its own visual work: a fixed set of screenshots, layout checks and a short report |
| [`step-through`](#step-through) | An HTML page that walks through a worked example with the arrow keys |
| [`project-status`](#project-status) | A one-minute overview of a project: done, left, and what waits for you |
| [`scope-audit`](#scope-audit) | A second opinion on whether the work still fits the goal, and a shorter route |
| [`panel-review`](#panel-review) | Independent reviews of a plan, document or design, merged into one list. **Starts 2 subagents or more** |
| [`research-swarm`](#research-swarm) | Research over a codebase or a pile of documents, with checked claims. **Starts 4 subagents or more** |
| [`perf-pass`](#perf-pass) | Measure, optimise and check performance in three hand-offs. **Starts 3 subagents** |

The last three use several times the tokens of a normal task. They start only when you type their name, such as
`/panel-review`. Claude cannot start them by itself.

## Install

In Claude Code, one command per skill:

```
/plugin install shots --marketplace IsaakVervenne/agent-skills
/plugin install step-through --marketplace IsaakVervenne/agent-skills
```

The other skills install the same way, with their own name. If a skill does not show up right away, run `/reload-plugins`
or start a new session.

On a version before 2.1.275, add the marketplace first with `/plugin marketplace add IsaakVervenne/agent-skills`, then
run `/plugin install shots@isaakvervenne`. Outside a session, put `claude` in front instead of the slash:
`claude plugin marketplace add ...` and `claude plugin install ...`.

`shots` also needs Node 22 or later and one download of a headless browser. The agent runs that setup the first time and
tells you so. `project-status` and `scope-audit` can read issues and pull requests when the
[GitHub CLI](https://cli.github.com) is installed, and work from git alone without it. The other skills need nothing extra.

**By hand, or for another agent:** copy one folder from `skills/` into the folder where your agent looks for skills.

| Agent | For you | For one project |
|---|---|---|
| Claude Code | `~/.claude/skills/` | `.claude/skills/` |
| Codex ([docs](https://learn.chatgpt.com/docs/build-skills)) | `~/.agents/skills/` | `.agents/skills/` |
| Gemini CLI ([docs](https://geminicli.com/docs/cli/skills/)) | `~/.gemini/skills/` or `~/.agents/skills/` | `.gemini/skills/` or `.agents/skills/` |

These skills were made for Claude Code and tried there. The Codex and Gemini CLI rows come from their documentation, and
nobody has tried this repository there yet. The rule that the three expensive skills start only by name is a setting of Claude Code. Another agent may
ignore it.

## shots

A screenshot shows an agent one state of one page. It does not show that the phone layout scrolls sideways, or that a
menu cuts off its text in the dark theme. `shots` takes the same pages at the same sizes and themes every time, measures
those things, and writes a report of a few lines.

Ask, for example: *"Use shots to check the booking page on phone and desktop."*

The example in [`examples/shots`](examples/shots) is an invented harbour website with four planted mistakes. One command
makes 12 screenshots and this report (shortened to one line per mistake, and to the first shot of each):

```
# shots r1: 12 shots, 7 failures, 0 warnings

- error min-font p.muted.note 10px: text at 10px, below the 12px minimum [light-1280x800-board, ...]
- error axe:color-contrast p 3.45:1: contrast 3.45:1 (#5d717b on #0f1a20), needs 4.5:1 [dark-1280x800-board, ...]
- error control-truncated select +153px: select shows "North 12, up to 24 m, shore power", 153px wider than its room [light-1280x800-booking, ...]
- error hscroll (page) +246px: page scrolls sideways: 636px wide in a 390px viewport; first element past the edge: #berths [light-390x844-board, ...]
```

It also makes contact sheets, so the agent can look at many screenshots in one image. This is one of them:

![Two phone screenshots side by side in the dark theme, labelled A1 board and B1 booking. The table on the board runs off the screen and the berth menu cuts off its text.](docs/images/shots-sheet.png)

After a fix, `shots run --baseline r1` compares every page with the first run and adds the changes to the report. The tool also takes frames of HTML animations, SVG files,
office documents and draw.io diagrams. The last two need LibreOffice or draw.io on your machine.
[Settings, checks and development](skills/shots/README.md).

**When something else fits better.** [Playwright MCP](https://github.com/microsoft/playwright-mcp) and
[playwright-cli](https://github.com/microsoft/playwright-cli) let an agent click through a page, which `shots` does only
in a scripted way. [Playwright Test](https://playwright.dev/docs/test-snapshots) compares screenshots with a committed
baseline, with a fixed clock, masks and several browsers. Use it for regression tests in CI.
[shot-scraper](https://shot-scraper.datasette.io) is simpler for pictures in documentation. `shots` is built on Playwright
and adds the layout checks, the contact sheets and the short report. The pages of these tools that were
read for this comparison, in December 2026, describe none of those three.

**Limits.** Chromium only. A clean report means that the checks passed, and somebody still has to look. Fonts differ per
system, so compare runs from the same machine.

## step-through

An explanation of an algorithm is easier to follow when you control the pace. This skill makes one HTML file in which each
step has a drawing, the numbers filled in and a short text. You move with the arrow keys. The file opens from disk and
needs no internet.

Ask, for example: *"Make a step-through of Dijkstra's algorithm on a small map."*

![Step 10 of 17 of a page about Dijkstra's shortest path: a map of six villages, a table with distances, and the text "The first route found was not the shortest one".](docs/images/step-through.png)

[`examples/step-through/dijkstra_steps.html`](examples/step-through/dijkstra_steps.html) is this page, and [`SKILL.md`](skills/step-through/SKILL.md) holds the instructions behind it. Download it and open
it in a browser. At the first and last step, a button changes the length of one road, and every step is computed again.

The skill tells the agent to compute each number separately first, and to let the page compute what it shows. That
prevents a common mistake in generated explanations: a number that does not follow from the step before.

**When something else fits better.** For how a codebase fits together, see
[walkthrough](https://github.com/alexanderop/walkthrough), which makes clickable diagrams. For lecture slides with
animations, see [Make Slides](https://weihaoqu.github.io/learnAIDoc/wiki/make-slides-interactive-teaching/). This
comparison rests on their descriptions, not on a test.

## project-status

Ask *"Where does this project stand?"* and get an answer of at most 25 lines: what is done, something to look at, what is
left, and the questions that only you can answer, each with a recommendation. The skill reads git, GitHub and the project's
own documents, and changes nothing. It checks a status file against the merged work, because such a file is often behind.

Claude Code can answer this question without a skill too. The skill adds a fixed form, the separation between merged and
verified work, and the habit of naming what it could not check.

[Instructions for the agent](skills/project-status/SKILL.md)

## scope-audit

Ask *"Why is this taking so long?"* or *"Are we overdoing this?"*. The skill writes the goal as one test that somebody can
observe, follows the shortest path through the code to see what works, and compares that with where the changes went. You get
a verdict, a list of what to keep, simplify, postpone or drop, and the shortest route to a first useful version.

In a trial on an invented project, it found that a status file called a feature done although no page used it, and that 94%
of the added code served no goal of the first version.

It is an opinion based on commits and documents. It does not know how many hours you worked, and it says so.

[Instructions for the agent](skills/scope-audit/SKILL.md)

## panel-review

Type `/panel-review plan.md`. Two reviewers get the same brief and do not see each other's work. One checks every claim
against its source. The other assumes that the plan failed and looks for the cause. Claude then opens each place they name,
and every blocker appears in the answer, also a rejected one.

For bugs in a code change, use `/code-review`, which is built into Claude Code and costs less. This skill is meant for
plans, documents, designs and diagrams. By default all reviewers are Claude models, so they can share blind spots, and the
answer says so. With your permission, a reviewer from another provider can take one of the places. Many similar skills
exist, such as [review-council](https://www.skills.sh/wiseiodev/skills/review-council), which revises the document as well.

[Instructions for the agent](skills/panel-review/SKILL.md)

## research-swarm

Type `/research-swarm` and a question. Three subagents each take a separate part of the material and write a report with a
source for every claim. A fourth opens the most important sources again, tries to disprove the claims, and writes an
overview that includes the corrections. The reports stay in a folder, so you can follow the evidence later.

In a trial on the source code of a public command-line tool, the checker corrected seven claims of the two workers. One
correction was a risk that both had missed.

For a question about the web alone, use `/deep-research`, which is built into Claude Code. This skill is meant for a large
codebase, a folder of documents, or a mix of those with the web.

[Instructions for the agent](skills/research-swarm/SKILL.md)

## perf-pass

Type `/perf-pass` and what is slow. One subagent builds a repeatable benchmark and commits the numbers before any change. A
second optimises against them, one commit per fix. A third measures both versions again and reviews the changes. The work
ends on a branch. Nothing is merged or pushed without your request.

This split is useful when the cause is unclear, or when you need numbers that hold up. For one obvious cause, the skill says so
and offers to fix it directly. The benchmark runs on your machine, so it says nothing certain about production.

[Instructions for the agent](skills/perf-pass/SKILL.md)

## How this was made

I made these skills for my own work, and they were rewritten for this repository. The code and texts were made with AI coding
agents, mainly Claude Code. I decided what they should do and reviewed the result.

The tests of `shots` pass on Linux. Windows is not verified yet: an earlier version failed 6 of 73 tests there, and the
fixes have not run on Windows. The [CI workflow](.github/workflows/ci.yml) has a Windows job for this. macOS is not tested.

A skill is a text that steers a model, so its result differs from run to run, and no automatic test covers that. Each
skill was tried once or twice on a small invented or public project.

Bugs and ideas are welcome as issues: see [CONTRIBUTING.md](CONTRIBUTING.md). Security problems:
[SECURITY.md](SECURITY.md).

## Licence

[MIT](LICENSE), Isaak Vervenne. The npm packages that `shots` installs have their own licences, listed in
[its README](skills/shots/README.md#licences).
