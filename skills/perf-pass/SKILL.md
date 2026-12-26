---
name: perf-pass
description: "Make a page, command, query or API measurably faster or lighter in three hand-offs: one subagent builds the benchmark and commits a baseline, a second optimises against it, a third measures again and reviews the changes. Starts 3 subagents, one after the other, and can take hours. Run it only when the user asks for perf-pass by name."
argument-hint: "<what is slow or heavy> [goal] [no-review]"
disable-model-invocation: true
license: MIT
compatibility: "Needs git and an agent that can start subagents, such as Claude Code. The project must be able to run where the agent runs."
---

# Performance pass

The one who builds the benchmark does not optimise, and the one who claims the gain does not check it. Three subagents
with fresh contexts do the work in turn. You write their briefs, pass on the results and report.

| Phase | Role | Result |
|---|---|---|
| 1 | Measure, on a strong model | a benchmark, a committed baseline, a ranked list of what to fix |
| 2 | Optimise | one commit per fix, measured against the baseline |
| 3 | Review, on a strong model | the numbers measured again, the changes reviewed and corrected |

If one obvious cause explains the problem, such as a missing index, say so and offer to fix it directly. That costs a
fraction of this.

## 0. Settle the target

- **Target:** what is slow or heavy, and how the user noticed. Ask only when no target can be named.
- **Goal:** the user's number ("under 1 second", "half the download"). Without one: faster on the slowest realistic
  case, with no loss elsewhere.
- **Rules:** read the project's instructions about branches, tests and commits. They win over this skill.
- **Existing measurements:** look for benchmarks and earlier results. Extend them instead of building a second set.
- **Place:** a new branch from the user's current commit. Ask what to do with uncommitted changes. The phases run one after
  the other in the same checkout. Use a separate git worktree when the user keeps working in it.
- **Models:** follow the user's choice. Otherwise all three inherit the model of this session. A different model family for
  phase 2 or 3 is optional. Ask before sending code to another provider.

Tell the user in one line what will start. Then go on.

## 1. Brief for measuring

1. Measure, do not optimise. Change only the benchmark, its test data and what makes the measurement fair.
2. Build one command that repeats the measurement and can compare a run with a saved one. Measure what the goal is about:
   - time: at least 5 runs after a warm-up, with median and spread. Cold and warm apart when caching plays a part;
   - for a page: requests, bytes sent and decoded per kind, time until it is usable, on a fast and a slow network profile;
   - for an API or query: time, number of queries, response size;
   - for a command or function: time and peak memory at a small and a realistic input size.
   Keep one full run of the benchmark under about two minutes, because all three phases repeat it. When the slow code
   takes long at the realistic size, use fewer runs there and more runs at a smaller size, and say so.
3. Use invented data at the size real users have. Never real personal data, and never a production system.
4. **Save the output of the current code** for five to ten inputs, edge cases included, so phase 2 can prove that results stay
   the same.
5. Find where the time or size goes with a profiler or a request list, not by guessing.
6. Commit the benchmark and `perf/<topic>/baseline.md` (or the project's own place): how to run it, the machine, the
   numbers, and a ranked list of fixes with the evidence and the expected gain of each.
7. Report the commit, the numbers and the three largest expected gains. If the spread is larger than the gain that is
   aimed at, say so: the benchmark cannot prove it yet.

Read the baseline before phase 2. Stop and ask the user when the goal is already met, or when the profile points
somewhere else than the target.

## 2. Brief for optimising

Give the branch, the commit, the baseline and the ranked list.

1. One commit per fix, the largest expected gain first. Measure after each with the same command. Undo a fix that brings
   nothing beyond the spread.
2. Results stay the same: compare with the saved output. Any difference, such as rounding, order or precision, is
   reported and not hidden.
3. Watch the usual traps: a cache that can serve old data or grows without limit, a shared object that one user changes,
   a request that finishes late and overwrites newer data, work that only moves to another moment, loss of quality.
4. Do not change the benchmark or the saved output to make a result look better. When one of them is wrong, stop and report.
5. Add a test for each cache or changed interface. Run the project's tests and lint.
6. Stop when the goal is met, or when the next fix costs more complexity than it gains.
7. Commit `perf/<topic>/results.md`: before and after per scenario, the gain per fix, what became worse, and the risks.

## 3. Brief for reviewing

Skip this phase only with `no-review`, and then say in the report that the numbers were not checked independently. The
brief says that the reviewer did not write the code.

1. Check that the benchmark and the saved output are unchanged since phase 1: `git diff <baseline commit> -- <paths>`.
2. Measure the baseline commit and the current commit again, alternating between them on the same machine, with nothing
   else running. Your numbers replace those in `results.md` where they differ.
3. Review every change for the traps of phase 2, for inputs that the benchmark does not cover, and for callers that
   depend on the old behaviour.
4. Fix small defects in separate commits, run the tests again, and update `results.md`. Leave out a fix whose risk is
   larger than its gain.
5. Report: confirmed gains, corrected numbers, defects found, what was not checked.

## 4. Report to the user

Do not merge, push or deploy unless the user asked for that. Answer in the user's language:

- whether the goal was met, with the reviewer's numbers before and after, and the spread;
- the changes that made the difference, one line each with commit;
- what the reviewer corrected, what became slower or larger, and the risks that remain;
- what was not verified, such as production settings, other machines or real data;
- the branch, and the next step you recommend.

When all three phases ran on one model family, say so. When a phase stops halfway, commit nothing that is broken. Report the
state, and continue with a new subagent and the same brief plus what is done.
