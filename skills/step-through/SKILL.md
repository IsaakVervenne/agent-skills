---
name: step-through
description: "Make an interactive step-through page: one HTML file that walks through a worked example with the arrow keys, with a drawing and an explanation per step. For an algorithm, calculation, proof, protocol or process. Use when the user asks to see something step by step, to animate an algorithm, or for an interactive explanation of a worked example."
license: MIT
---

# Step-through pages

A worked example is easiest to follow one idea at a time, with a drawing that changes and text that says what changed and
why. This skill makes such a page: a single HTML file that opens from disk, without a server or a library.

Start from [template.html](template.html) in this skill's folder. It holds the engine (keys, buttons, timeline, themes)
and a small binary search as example. Write the page, and answer, in the user's language.

## Workflow

1. **Find the source.** Use the slides, paper, code or notes the user points at. If there is only a topic, choose a small
   example that shows the point people usually get wrong, and say that the example is yours.
2. **Compute every number separately first**, with a short script in Python or whatever is installed: formulas,
   intermediate values, rounding. If the source is wrong, tell the user what differs and use the right value.
3. **Plan the steps before writing code.**
   - The first step sets the scene: what is given, the notation, the colours. The last step checks the result, with a sum,
     an invariant or the reason why this is the answer.
   - One idea per step, usually 10 to 25 steps. Split a dense phase into separate steps the first two times. Later rounds
     can combine them.
   - Group the steps into chapters for the timeline (`group`): Start, Round 1, ..., End.
   - Where the source leaves something open, such as a parameter or an outcome, add choice buttons that rebuild the steps.
     Do not fill in a value silently.
4. **Copy `template.html` to the output path and replace only the CONTENT part**: `CONFIG`, `LABELS`, `build()`,
   `renderMain()`, `renderSide()`, `onChoice()`. Set `<title>` and `<html lang>`. Leave the ENGINE parts alone.
   - `build()` simulates the example and pushes one object per step with a snapshot of the state (`structuredClone`).
     Compute every number that is shown from that state. A number typed by hand is wrong as soon as a choice changes.
   - Each step has `group`, `title`, `text` (HTML) and optionally `phase: [...]` with names from `CONFIG.phases`, plus
     what the renderers need: state, highlighted path, new node, changed cells.
   - Mark the element that a step is about with a `data-focus` attribute. On a phone the page scrolls it into view.
5. **Check the page**, as described below. Then give the user the path, and mention the arrow keys.

## Text per step

- Short sentences, two to four short paragraphs. Longer means two steps.
- Say what happens, why, and the numbers filled in: `mid = ⌊(0 + 11) / 2⌋ = 5`, not only "compute mid".
- Name what changed in this step. The drawing highlights the same thing in violet (`--sel`).
- Point out the trap or the insight: "same mean, but fewer visits, so a larger bonus".
- Use the terms and the decimal sign of the source. Write formulas in Unicode (√, ≤, Σ, `<sub>`), not LaTeX. The helper
  `minus()` puts a real minus sign in numbers.

## Drawing per kind of topic

`renderMain(step, box)` redraws one SVG or HTML table per step. Fix all coordinates up front, so nothing jumps between
steps.

| Topic | Drawing | Highlight per step |
|---|---|---|
| Search trees: minimax, alpha-beta, branch and bound | a fixed position per node, dashed outlines for nodes not visited yet | the path, the new node, value badges |
| Graphs: shortest path, max flow, spanning tree, routing | nodes at fixed coordinates, weights on the edges | visited set, current edge, distance per node |
| Messages: logical clocks, two-phase commit, consensus, RPC | one lane per process, time to the right, arrows that appear one by one | the new message, clock values |
| Tables: dynamic programming, simplex, confusion matrix | an HTML `<table>` | pivot row and column, the cell being computed (`td.on`) |
| Arrays: sorting, searching, convolution, attention | boxes in a row with pointers | compared or swapped elements, the window |
| Derivations: chain rule, gradient step, proof, probability | one line per transformation, with the numbers next to it | the term that changed |
| Processes: a protocol, a decision, a case analysis | flow chart or swimlanes | the current box, with the facts in the side panel |

`renderSide(step)` returns the table or formula that the step uses, with the active row highlighted and a `.formula` block
with the numbers filled in.

Colours are defined in the template for light and dark: `--a1` and `--a2` for two actors, `--sel` for this step, `--good` and
`--bad` for outcomes, `--neutral` for not reached or dropped. Fill shapes with `tint(color, pct)`, which works in both
themes. Put every colour you use in `CONFIG.legend`. Keep SVG text at 17 units or more in a viewBox about 860 wide:
phones show the drawing 640 px wide.

## Check before you hand it over

- Every number on the page matches your separate computation, for every choice button.
- Look at the first step, a middle one, the busiest one and the last one, in light and dark, at desktop and phone width.
  `#s=7` after the address opens step 7. Use the `shots` skill or another browser tool when one is available:
  `shots page 'page.html#s=7' --theme light,dark --size 1200x900@1,390x844@2 --full`.
- Look for labels that overlap, text that leaves the drawing, a picture that does not match its text, and a choice button
  that leaves an old number behind.
- Without a browser tool, at least run the page's `build()` in Node and compare its states. Tell the user that you have not
  seen the page.

## Output

One self-contained file with its CSS and JavaScript inline, named after the topic, such as `dijkstra_steps.html`. Put it
next to the source or where the user asks. In a git repository, follow that project's own rules for committing.
