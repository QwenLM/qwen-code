# TypeScript file-size ratchet: 50-line step baseline and weekly step-down

[English](2026-12-14-ts-file-size-ratchet-step-down.md) | [简体中文](2026-12-14-ts-file-size-ratchet-step-down.zh-CN.md)

## Status and scope

- Implemented in this change. The manifest is converted to the 50-line grid, and the weekly `Repo Hygiene Patrol` runs the deterministic step-down script from a pre-agent trusted copy and publishes its drift report.
- Date: 2026-12-14
- Baseline: cut from `origin/main` `fe19dc6635b7`; subsequently merged with `main` twice as it advanced, re-baselining the grid on each merged tree.
- Scope: `scripts/ts-file-size-ratchet.json`, the new `scripts/ratchet-step-down.mjs` and its test suite, one new step plus two `write_file` deny entries and a trusted-copy staging extension in `.github/workflows/repo-hygiene.yml`, its meta-test, and this design pair.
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

Unpinned measured files at `>= largeFileThreshold` are admitted at `stepCeiling(actual)` and reported as `newlyLarge` — **unless** that grid ceiling would exceed the current `globalMaxLines`. Such a file is reported as `overGlobal` and left **unpinned**: the gate already fails on it (rule 3), and admitting it would silently green and loosen `main`'s debt in an auto-committed PR. Weekly mode therefore never raises any pin _or_ the global ceiling. Pin keys are re-sorted in ascending ASCII order and `globalMaxLines` becomes `Math.max(largeFileThreshold, ...Object.values(nextPins))`, which keeps every invariant `evaluateRatchet` checks and lets the global ceiling fall when the tallest file shrinks.

One-time mode (`initialize: true`) applies `stepCeiling(actual)` to every existing pin unconditionally and admits over-global files, with the same stale cleanup, sorting, and global-ceiling sync. Because it may move a pin **up** onto the grid, those moves are reported separately as `roundedUp` rather than mixed into `steppedDown`; the weekly report never renders that section.

### CLI

`node scripts/ratchet-step-down.mjs [--step <n>] [--write] [--initialize] [--json] [--markdown] [--summary-file <path>] [--repo-root <path>]`

- `--step` takes a plain decimal integer literal (default `50`). Anything else — non-positive, fractional, missing, or a spelling `Number()` would coerce such as `1e3`, `0x32`, `+50`, `050` — exits `1`.
- `--write` writes `<repo-root>/scripts/ts-file-size-ratchet.json` (2-space indent, trailing newline) **only when the manifest actually changes**; a no-op run does not touch the file.
- `--repo-root` selects the tree to measure and rewrite; it defaults to the script's own parent directory. The patrol passes the workspace explicitly because it executes a staged copy living outside the workspace.
- `--json` prints `{ step, initialize, changed, wrote, previous, manifest, steppedDown, roundedUp, removedStale, newlyLarge, overGlobal, drifted }`.
- `--markdown` prints the report; `--summary-file` writes the same text to a path.
- **Drift exits `0`.** The report is advisory: the gate already fails on an overgrown file, and a weekly patrol must not go red on debt it did not create.

The Markdown report has one section per bucket — Step-downs, Removed stale pins, Newly large files, Drifted files (non-blocking) — plus the initialize-only rounded-up section and the over-global section when non-empty, each with a count and a table, so it can be pasted straight into `GITHUB_STEP_SUMMARY` or a PR body.

### Conversion and merge re-baseline

The one-time conversion (`--initialize --write`) on the baseline commit moved 15 pins down and 19 up onto the grid, reclaiming 1,026 lines of stale headroom (sum 343,576 → 342,550) and taking every pin off zero headroom.

`main` advanced while this PR was open and hand-edited the same manifest three times (#20337, #20428, #20477). Each merge re-runs the conversion on the **merged** tree, with one rule for files `main` itself is red on:

- If `main`'s pin covers `main`'s own line count (a reviewed raise or a stale-high pin), the merged tree's measurement is gridded: `stepCeiling(merged actual)`.
- If `main`'s pin is **below** `main`'s own line count (`main` is self-red), the pin is inherited **verbatim, off-grid**, so this PR neither absorbs nor deepens that debt. Today that is `packages/web-shell/client/App.tsx` (`main` pin 31,354 vs `main` actual 31,376).

Net effect against current `main` (35 pins):

| Metric                | `main`   | This PR             |
| --------------------- | -------- | ------------------- |
| Pins at zero headroom | 7        | 0                   |
| Headroom range        | −22..873 | 1..50 (non-drifted) |
| Sum of all ceilings   | 343,501  | 342,654 (−847)      |
| `globalMaxLines`      | 31,354   | 31,354 (inherited)  |

11 pins lower, 22 grid-rounded up, 2 unchanged; the single drifted pin is the inherited `App.tsx` debt. Rounding is net **tightening**: the grid adds at most 50 lines of slack per file while reclaiming 847 lines of accumulated stale headroom.

After the re-baseline a weekly-mode run reports `0 stepped down, 0 stale removed, 0 newly large` and writes nothing; the only report entry is the inherited drift.

### Weekly automation

One new step, `Step down file-size ratchet`, inside the existing `fix` job of `.github/workflows/repo-hygiene.yml`, placed **after** the salvage step and **before** `Gate on agent outcome`:

1. If the working tree is dirty, exit `0` immediately — a dirty tree is the gate's failure to report and salvage, and this step must not pre-empt that bookkeeping.
2. Disable hooks and set the bot commit identity, then base the branch: check out the agent's branch when it produced one, otherwise `git switch -c <branch> origin/main`. Basing **before** measuring keeps a `workflow_dispatch` from a non-default ref out of the ceilings.
3. Execute the **pre-agent staged copy** (`${RUNNER_TEMP}/trusted-ratchet/ratchet-step-down.mjs`, staged by the existing `Stage trusted gates` step together with the gate module it imports) with `--repo-root "${GITHUB_WORKSPACE}" --write --summary-file …`, and append the report to `GITHUB_STEP_SUMMARY`. This happens on every patrol, including quiet weeks.
4. If the manifest is unchanged, exit `0`.
5. Otherwise commit **only** `scripts/ts-file-size-ratchet.json`.
6. Backfill `pr-title.txt` / `pr-body.md` **only when this commit is the branch's only commit** (`git rev-list --count origin/main..HEAD == 1`). On a stacked week the agent owns the metadata; inventing ratchet-only text would mislabel its production fixes and mask a contract-violating agent run from the gate. Append the report to an existing body.

Two independent defenses close the host-execution path: the step never runs the workspace copy (which the fix agent can rewrite, since `scripts/*.mjs` was outside its deny list), and `write_file(scripts/ratchet-step-down.mjs)` / `write_file(scripts/ts-file-size-ratchet.mjs)` are now denied outright. Without them, a prompt-injected agent could commit a backdoored script and have it execute on the bare runner before the gate caps and the network-less sandboxed verification, reaching the PAT-bearing push via `GITHUB_PATH`.

Placing the step before the gate is what makes a no-findings week work: the gate then sees a branch with commits and both PR files, reports `result=fixes`, and the existing sandboxed verification and publish steps run unchanged. No downstream condition, permission, or job was modified. The commit is 1 production file and at most 72 diff lines (35 pins plus the global ceiling, each counted as one removal and one addition), inside the gate's `MAX_FILES_PER_FIX='3'` / `MAX_LINES_PER_FIX='100'` caps.

The step is a plain Node script: no model call, no token cost, no new job, and no change to the job's `contents: 'read'` permission or to the PAT-bearing push path. It inherits the `fix` job's existing preconditions unchanged: a successful scan, no open hygiene PR, and a github-hosted runner. A week whose scan is blocked therefore still skips tightening, and `dry_run` still verifies without pushing or opening a PR — the step commits locally and writes the summary either way.

## Constraints and risks

- **Bounded slack is a real trade-off.** Each file may grow up to 50 lines past its last grid alignment before the gate objects, where an exact pin objected at 1 line. This is deliberate: the alternative is the conflict and inversion storm described above. The 5,000-line threshold is unchanged, so every file at or above it still must carry a pin unless it is over-global debt.
- **Drift is never absorbed.** A file that outgrew its pin keeps the old ceiling, so the gate stays red until someone splits it or explicitly raises the pin in a reviewed commit. The weekly report names the file and the excess; it does not silence the failure.
- **Over-global debt is never absorbed either.** An unpinned file whose grid ceiling would exceed `globalMaxLines` is reported and left unpinned in weekly mode; only `--initialize` admits it. This keeps the "weekly never raises" contract true for the global ceiling as well as for pins.
- **Inherited `main` red is inherited, not fixed.** When `main`'s own pin is below its own line count, the merge keeps `main`'s exact value off-grid. This PR's gate run then shows exactly `main`'s violations and nothing else; fixing them is `main`'s business, not this automation's.
- **`--initialize` is one-time per baseline.** It is the only mode that raises a ceiling, and it raises it to the grid value of the _current_ size, never above `stepCeiling(actual)`. Re-running it after a merge is the documented re-baseline; the weekly step never passes it.
- **Weekly cadence.** Tightening lands at most once a week, so a pin can lag a real shrink by up to seven days. That lag is harmless: a stale-high pin only loosens the gate temporarily, and the next patrol reclaims it.
- **Residual inversion window.** The patrol measures its own branch, so a pin it lowers can still be overtaken by growth that lands on `main` before the patrol PR merges. This materialized during review (four files grew on `main`); the merge re-baseline resolved the three reviewed raises onto the grid and inherited the fourth as `main`'s own red. The patrol PR must pass the unchanged ratchet gate on its own merge result before it can land, so an inverted pin fails that PR instead of `main`. The window is narrowed, not closed.
- **Verification scope.** The workflow step is verified by replaying its exact body — and the real gate body after it — against throwaway git repositories, including a committed-backdoor replay, a dispatch-from-non-default-ref replay, and stacked-week replays. A live weekly patrol run remains the final end-to-end confirmation after merge.

## Verification and acceptance criteria

All commands run in the change's worktree on Node 22 (`.nvmrc`):

- `node scripts/ts-file-size-ratchet.mjs` — on the merged tree the only violations are the two inherited `App.tsx` messages, byte-identical to `main`'s own; every other pin passes. On a tree where `main` is green the gate exits `0`.
- `npm run test:scripts:unit -- scripts/tests/ts-file-size-ratchet.test.js` — the **unmodified** suite passes 9/9, so this change can land before the parallel PR 1 without reddening `main`.
- `npm run test:scripts:unit -- scripts/tests/ratchet-step-down.test.js` — 34/34: `stepCeiling` boundaries and the `1..step` headroom property, every weekly-mode branch (no churn below one step, one-step and multi-step tightening, drift not raised, over-global left unpinned, stale removal, threshold admission, global-ceiling sync, ASCII sorting, custom step, idempotence), initialize mode, Markdown rendering, CLI end-to-end in temporary repositories (`--json`, `--write` write/no-write by mtime, `--repo-root` staged-copy execution, `--initialize --write`, `--markdown`, `--summary-file`, drift exit `0`, argument rejection), and the live manifest (no stale pins, non-drifted ceilings on the grid, no violation beyond inherited drift, weekly mode raises neither pins nor the global ceiling).
- `npm run test:scripts:unit -- scripts/tests/qwen-repo-hygiene-workflow.test.js` — 43/43, including nine replays of the step body plus the real gate body: ratchet-only week reaches `result=fixes` through the gate; quiet week bases on `origin/main` with no commit and `result=no-fixes`; dirty tree left to the gate; drift exits `0`; stacked week keeps the agent's title/body and reaches `result=fixes`; a **committed backdoor** in both workspace scripts never executes (staged copy used, no `GITHUB_PATH` poisoning); dispatch from a non-default ref measures `origin/main`; a stacked week whose agent omitted metadata gets no invented PR files and the gate fails it; an over-cap agent commit is dropped while the ratchet commit survives.
- `node scripts/ratchet-step-down.mjs --json` / `--markdown` — `changed: false` on the re-baselined tree; the only bucket entry is the inherited drift.
- `bash .github/scripts/check-workflow-size.sh` and `node .github/scripts/check-ci-budget.mjs` — both exit `0`.
- `actionlint .github/workflows/repo-hygiene.yml` — exits `0`.
- Prettier and ESLint pass on every changed file.

Acceptance criteria:

1. No non-drifted pin has zero headroom; every non-drifted ceiling is a positive multiple of 50 within `1..50` lines of its file. Drifted pins track inherited debt verbatim.
2. The unmodified gate suite passes unmodified; the gate's only violations on the merged tree are `main`'s own.
3. A weekly-mode run over the re-baselined tree is a no-op and does not rewrite the file.
4. Weekly mode raises neither a pin nor `globalMaxLines`; drift and over-global debt never fail the patrol.
5. The patrol executes only pre-agent trusted code on the host; the two ratchet scripts are deny-listed for the agent; job count, permissions, model budget, and push path are unchanged.
6. Zero file intersection with the parallel PR-diff-scoped gate change; either merge order is green.

## Follow-up

- Watch the first scheduled patrol after merge and confirm the step summary renders and a ratchet-only week opens a clean PR.
- Keep lowering `largeFileThreshold` (`5000 -> 3000 -> 2000`) as the pinned cluster shrinks; the step-down script needs no change for that.
- Split the drifted files the weekly report names, starting with `main`'s own `App.tsx` debt.
- After the parallel PR 1 lands, fold the duplicated `isMainModule` guard into a shared export from the gate module (deliberately not done here to keep zero file intersection).

Related design: [TypeScript production file-size ratchet](2026-12-03-ts-file-size-ratchet.md).
