# TypeScript file-size ratchet: 50-line step baseline and weekly step-down

[English](2026-12-14-ts-file-size-ratchet-step-down.md) | [简体中文](2026-12-14-ts-file-size-ratchet-step-down.zh-CN.md)

## Status and scope

- Implemented in this change. The manifest is converted to the 50-line grid once, and the weekly `Repo Hygiene Patrol` runs the deterministic step-down script and publishes its drift report.
- Date: 2026-12-14
- Baseline: `origin/main` `fe19dc6635b7`.
- Scope: `scripts/ts-file-size-ratchet.json`, the new `scripts/ratchet-step-down.mjs` and its test suite, one new step in `.github/workflows/repo-hygiene.yml` plus its meta-test, and this design pair.
- The gate itself (`scripts/ts-file-size-ratchet.mjs`), its rules, and its test suite are **unchanged**. This change only moves the numbers the gate reads and adds a reviewed automation that maintains them.

## Problem

The ratchet introduced by [2026-12-03-ts-file-size-ratchet](2026-12-03-ts-file-size-ratchet.md) pins exact line counts. Measured on the baseline commit:

- 35 pinned files, 4,373 measured production files.
- 7 pins sit at **zero headroom** (`ceiling == actual`), e.g. `packages/cli/src/ui/AppContainer.tsx` at 5,900 and `packages/channels/base/src/ChannelBase.ts` at 8,599.
- 21 of 35 pins (60%) have headroom `<= 10` lines.

Ceilings are lowered by hand in whichever business PR happens to shrink a file. With no merge queue and dozens of parallel branches, that produces three recurring failures:

1. **Merge conflicts on one manifest line.** Two branches that both touch `App.tsx` both edit the same pin; the second one to merge conflicts on a file unrelated to its purpose.
2. **Inverted pins computed on a stale branch.** A branch measures its own tree, writes a pin, and merges after another branch grew the same file. The pin is then below the real line count and `main` goes red for every subsequent PR (observed: `#19948` → `#20424`).
3. **Firefighting PRs.** Each inversion needs its own one-line repair PR, which itself races the next branch.

The friction is not the ratchet's intent — stopping silent growth is — but the _granularity_: a 3-line shrink forces a manifest edit, and a 1-line growth past an exact pin breaks `main`.

## Goals and non-goals

Goals:

- Give every pin a bounded, predictable amount of headroom so ordinary churn produces no manifest edit at all.
- Move tightening out of business PRs into one deterministic, reviewed, weekly automation.
- Report files that outgrew their ceiling without making the report itself a blocking failure.
- Stay strictly orthogonal to the parallel PR-diff-scoped gate work: zero shared files, either merge order lands green.

Non-goals:

- Splitting any pinned file. The 35 god files stay as they are; this change only re-baselines their ceilings.
- Changing the four ratchet rules, the measurement filters, `largeFileThreshold` (`5000`), or the gate script.
- Auto-raising a ceiling to absorb growth. Drift stays visible as split debt.
- Adding a workflow job, a model call, or a new dependency.

## Design

### Step ceiling

```js
export const DEFAULT_STEP = 50;
export function stepCeiling(lines, step = DEFAULT_STEP) {
  return Math.ceil((lines + 1) / step) * step;
}
```

The `+ 1` makes the result **strictly greater** than `lines`, so headroom is always in `1..step` and never `0`. A file sitting exactly on a grid line still gets one whole step: `5900 -> 5950`, `8599 -> 8600`, `19443 -> 19450`, `31226 -> 31250`.

### Update algorithm

`computeRatchetUpdate(manifest, sizes, { step = DEFAULT_STEP, initialize = false })` is a pure function over the manifest and the measured sizes. It reuses the gate's own `loadDefaultManifest` and `measureProductionFiles`, so the two tools can never disagree about what is measured.

Weekly mode (`initialize: false`, the default) walks every existing pin:

| Condition                       | Action                         | Report bucket                                      |
| ------------------------------- | ------------------------------ | -------------------------------------------------- |
| File no longer measured         | drop the pin                   | `removedStale`                                     |
| `actual > ceiling`              | **keep the old ceiling**       | `drifted` (`{ file, actual, ceiling, excess }`)    |
| `stepCeiling(actual) < ceiling` | lower to `stepCeiling(actual)` | `steppedDown` (`{ file, actual, previous, next }`) |
| otherwise                       | keep the ceiling               | —                                                  |

The `candidate < ceiling` comparison is the hysteresis: a shrink smaller than one step changes nothing, so a file oscillating by a few lines never churns the manifest. Once ceilings are on the grid, every tightening moves by whole steps.

Unpinned measured files at `>= largeFileThreshold` are added at `stepCeiling(actual)` and reported as `newlyLarge`, so a new god file cannot escape the pin list. Pin keys are re-sorted in ascending ASCII order and `globalMaxLines` becomes `Math.max(largeFileThreshold, ...Object.values(nextPins))`, which keeps every invariant `evaluateRatchet` checks and lets the global ceiling fall when the tallest file shrinks.

One-time mode (`initialize: true`) applies `stepCeiling(actual)` to every existing pin unconditionally, with the same stale cleanup, threshold admission, sorting, and global-ceiling sync. Because it may move a pin **up** onto the grid, those moves are reported separately as `roundedUp` rather than mixed into `steppedDown`; the weekly report never renders that section.

### CLI

`node scripts/ratchet-step-down.mjs [--step <n>] [--write] [--initialize] [--json] [--markdown] [--summary-file <path>]`

- `--step` takes a plain decimal integer literal (default `50`). Anything else — non-positive, fractional, missing, or a spelling `Number()` would coerce such as `1e3`, `0x32`, `+50`, `050` — exits `1`.
- `--write` writes `scripts/ts-file-size-ratchet.json` (2-space indent, trailing newline) **only when the manifest actually changes**; a no-op run does not touch the file.
- `--json` prints `{ step, initialize, changed, wrote, previous, manifest, steppedDown, roundedUp, removedStale, newlyLarge, drifted }`.
- `--markdown` prints the report; `--summary-file` writes the same text to a path.
- **Drift exits `0`.** The report is advisory: the gate already fails on an overgrown file, and a weekly patrol must not go red on debt it did not create.

The Markdown report has one section per bucket — Step-downs, Removed stale pins, Newly large files, Drifted files (non-blocking) — plus the initialize-only rounded-up section, each with a count and a table, so it can be pasted straight into `GITHUB_STEP_SUMMARY` or a PR body.

### One-time conversion

`node scripts/ratchet-step-down.mjs --initialize --write` on the baseline commit:

| Metric                | Before   | After            |
| --------------------- | -------- | ---------------- |
| Pins at zero headroom | 7        | 0                |
| Headroom range        | `0..824` | `1..50`          |
| Sum of all ceilings   | 343,576  | 342,550 (−1,026) |
| `globalMaxLines`      | 31,354   | 31,250           |

15 pins stepped down and 19 were rounded up onto the grid; 0 stale, 0 newly large, 0 drifted. The largest tightenings are `WebShellSidebar.tsx` `12124 -> 11350` (−774), `ArtifactPanel.tsx` `5751 -> 5550` (−201), and `App.tsx` `31354 -> 31250` (−104) — pins that had been left behind by earlier splits. Rounding is therefore net **tightening**, not a loosening: the grid adds at most 50 lines of slack per file while reclaiming 1,026 lines of accumulated stale headroom.

After the conversion a weekly-mode run reports `0 stepped down, 0 stale removed, 0 newly large, 0 drifted` and writes nothing.

### Weekly automation

One new step, `Step down file-size ratchet`, inside the existing `fix` job of `.github/workflows/repo-hygiene.yml`, placed **after** the salvage step and **before** `Gate on agent outcome`:

1. If the working tree is dirty, exit `0` immediately — a dirty tree is the gate's failure to report and salvage, and this step must not pre-empt that bookkeeping.
2. Check out the hygiene branch when the agent produced one, so the measurement reflects what will actually be pushed.
3. Run `node scripts/ratchet-step-down.mjs --write --summary-file "${WORKDIR}/ratchet-step-down.md"` and append the report to `GITHUB_STEP_SUMMARY`. This happens on every patrol, including quiet weeks.
4. If the manifest is unchanged, exit `0`.
5. Otherwise disable hooks, set the bot commit identity, create the branch from `origin/main` when the agent produced none, and commit **only** `scripts/ts-file-size-ratchet.json`.
6. Write `pr-title.txt` / `pr-body.md` when absent, and append the report to the body.

Placing it before the gate is what makes a no-findings week work: the gate then sees a branch with commits and both PR files, reports `result=fixes`, and the existing sandboxed verification and publish steps run unchanged. No downstream condition, permission, or job was modified. The commit is 1 production file and at most 72 diff lines (35 pins plus the global ceiling, each counted as one removal and one addition), inside the gate's `MAX_FILES_PER_FIX='3'` / `MAX_LINES_PER_FIX='100'` caps.

The step is a plain Node script: no model call, no token cost, no new job, and no change to the job's `contents: 'read'` permission or to the PAT-bearing push path. The workflow grows from 44,388 to 46,867 bytes, within the 4,096-byte growth allowance over its 44,285-byte `.size-baseline` entry, so no baseline bump is needed.

It inherits the `fix` job's existing preconditions unchanged: a successful scan, no open hygiene PR, and a github-hosted runner. A week whose scan is blocked therefore still skips tightening, and `dry_run` still verifies without pushing or opening a PR — the step commits locally and writes the summary either way.

## Constraints and risks

- **Bounded slack is a real trade-off.** Each file may grow up to 50 lines past its last grid alignment before the gate objects, where an exact pin objected at 1 line. This is deliberate: the alternative is the conflict and inversion storm described above. The global ceiling and the 5,000-line threshold are unchanged, so every file at or above the threshold still must carry a pin.
- **Drift is never absorbed.** A file that outgrew its pin keeps the old ceiling, so the gate stays red until someone splits it or explicitly raises the pin in a reviewed commit. The weekly report names the file and the excess; it does not silence the failure.
- **`--initialize` is one-time.** It is the only mode that raises a ceiling, and it raises it to the grid value of the _current_ size, never above `stepCeiling(actual)`. Running it again later would re-baseline drift, so the weekly step never passes it.
- **Weekly cadence.** Tightening lands at most once a week, so a pin can lag a real shrink by up to seven days. That lag is harmless: a stale-high pin only loosens the gate temporarily, and the next patrol reclaims it.
- **Residual inversion window.** The patrol measures its own branch, so a pin it lowers can still be overtaken by growth that lands on `main` before the patrol PR merges. The grid absorbs ordinary churn, and the patrol PR must pass the unchanged ratchet gate on its own merge result before it can land — so an inverted pin fails that PR instead of `main`. The window is narrowed, not closed.
- **Verification scope.** The workflow step is verified by replaying its exact body against a throwaway git repository carrying both ratchet scripts, not by a live weekly patrol run. The first scheduled run after merge is the remaining end-to-end confirmation.

## Verification and acceptance criteria

All commands run in the change's worktree on Node 22 (`.nvmrc`):

- `node scripts/ts-file-size-ratchet.mjs` — exits `0`: `4373 production files measured, 35 pinned (threshold=5000, globalMaxLines=31250)`. The **unmodified** gate accepts the converted manifest.
- `npm run test:scripts:unit -- scripts/tests/ts-file-size-ratchet.test.js` — the **unmodified** suite passes 9/9, so this change can land before the parallel PR 1 without reddening `main`.
- `npm run test:scripts:unit -- scripts/tests/ratchet-step-down.test.js` — 30/30: `stepCeiling` boundaries and the `1..step` headroom property, every weekly-mode branch (no churn below one step, one-step and multi-step tightening, drift not raised, stale removal, threshold admission, global-ceiling sync, ASCII sorting, custom step, idempotence), initialize mode, Markdown rendering, CLI end-to-end in temporary repositories (`--json`, `--write` write/no-write by mtime, `--initialize --write` accepted by the untouched gate, `--markdown`, `--summary-file`, drift exit `0`, argument rejection), and the live manifest (no stale pins, every ceiling on the grid, gate green, weekly mode never raises a pin).
- `npm run test:scripts:unit -- scripts/tests/qwen-repo-hygiene-workflow.test.js` — 39/39, including five new replays of the step body: ratchet-only week creates the branch and both PR files, tight week creates nothing, dirty tree is left to the gate, drift exits `0` without raising the ceiling, and an existing agent branch keeps its title and body while the ratchet commit stacks on top.
- `node scripts/ratchet-step-down.mjs --json` / `--markdown` — `changed: false`, all buckets empty on the converted tree.
- `bash .github/scripts/check-workflow-size.sh` and `node .github/scripts/check-ci-budget.mjs` — both exit `0`.
- `actionlint .github/workflows/repo-hygiene.yml` — exits `0`.
- Prettier and ESLint pass on every changed file.

Acceptance criteria:

1. No pin has zero headroom; every ceiling is a positive multiple of 50 and every pinned file stays within `1..50` lines of its ceiling at conversion time.
2. The unmodified gate and its unmodified test suite pass on the converted manifest.
3. A weekly-mode run over the converted tree is a no-op and does not rewrite the file.
4. Drift never raises a ceiling and never fails the patrol.
5. The patrol's job count, permissions, model budget, and push path are unchanged.
6. Zero file intersection with the parallel PR-diff-scoped gate change; either merge order is green.

## Follow-up

- Watch the first scheduled patrol after merge and confirm the step summary renders and a ratchet-only week opens a clean PR.
- Keep lowering `largeFileThreshold` (`5000 -> 3000 -> 2000`) as the pinned cluster shrinks; the step-down script needs no change for that.
- Split the drifted files the weekly report names, starting with the largest excess.

Related design: [TypeScript production file-size ratchet](2026-12-03-ts-file-size-ratchet.md).
