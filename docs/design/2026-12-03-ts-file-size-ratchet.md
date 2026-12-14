# TypeScript production file-size ratchet

[English](2026-12-03-ts-file-size-ratchet.md) | [简体中文](2026-12-03-ts-file-size-ratchet.zh-CN.md)

## Status and scope

- Implemented. On pull requests, `Lint & Static` enforces a **diff-scoped** production guard (`node scripts/ts-file-size-ratchet.mjs --diff`) before installing dependencies; Java-only changes skip it. The repo-wide four-rule scan remains the script's default invocation for manual runs; re-automating whole-tree drift detection is the companion hygiene change's job and is not in place until it lands. `npm run check:file-sizes` runs both file size guards locally without a token.
- Date: 2026-12-03 (diff-scoped enforcement and the unified local entry added 2026-12-14)
- Scope: production `.ts` and `.tsx` sources under `packages/core/src`, `packages/cli/src`, `packages/web-shell/client`, `packages/acp-bridge/src`, `packages/sdk-typescript/src`, and `packages/channels/*/src`.
- Baseline: `origin/main` `d4c162f9e1a`.

## Problem

Several core TypeScript and TSX modules have grown past 10,000–30,000 lines (`packages/web-shell/client/App.tsx` at 31,446 lines, `packages/cli/src/acp-integration/session/Session.ts` at 21,955 lines, `packages/cli/src/acp-integration/acpAgent.ts` at 19,615 lines, `packages/acp-bridge/src/session-control-plane.ts` at 18,357 lines, `packages/core/src/config/config.ts` at 15,123 lines, `packages/cli/src/serve/routes/session.ts` at 14,487 lines). While `packages/managed-agent-server` already protects its Java stores and broker with `ClassSizeRatchetTest`, TypeScript packages had no equivalent guard: new features could quietly add hundreds of lines to existing god files or grow new files past 5,000 lines without any failing check.

## Goals and non-goals

Goals:

- Stop silent growth in existing oversized TypeScript/TSX production files (`>= 5,000` lines).
- Prevent unpinned production files from silently crossing the 5,000-line threshold.
- Keep the check fast, deterministic across operating systems, and dependency-free inside `npm run test:scripts`.

Non-goals:

- Splitting any of the 35 pinned files in this change.
- Covering `packages/harness/**` (synced from a separate harness repository while engineering work is in progress), vendored packages (`packages/cua-driver`, `packages/mobile-mcp`), tests, generated files, or pure translation/lookup data tables.

## Design

Mirror `packages/managed-agent-server`'s `ClassSizeRatchetTest` with the following artifacts:

1. `scripts/ts-file-size-ratchet.json` — the checked-in manifest recording `largeFileThreshold` (`5000`), `globalMaxLines` (`31446`), and sorted per-file ceilings for all 35 production files at or above 5,000 lines.
2. `scripts/ts-file-size-ratchet.mjs` — a zero-dependency Node module (and runnable CLI) that walks the six configured source roots, counts newline bytes (`0x0a`, matching `wc -l`), and evaluates four rules plus manifest invariants:
   - **Global ceiling**: no measured production file exceeds `globalMaxLines`.
   - **Per-file ceiling**: no pinned file exceeds its ceiling in `pins`.
   - **Large-file threshold**: every measured production file with `>= largeFileThreshold` lines must be pinned.
   - **No stale pins**: every key in `pins` must map to an existing measured production file, and pin keys must stay sorted in ascending ASCII order with positive integer ceilings `<= globalMaxLines`.
3. `scripts/tests/ts-file-size-ratchet.test.js` — unit tests proving each rule and filter exclusion against synthetic inputs, plus structural checks on the real manifest. It deliberately does **not** assert the repo-wide scan against the working tree: with no merge queue, a pin exhausted by a concurrent merge turned that assertion into a red wall on `main` and on every unrelated PR's unit shard.
4. `evaluateProductionFileDiff(manifest, records)` — a pure, diff-scoped evaluator exported from the same module, sharing the record shape (`path`, `status`, `headLines`, `added`, `deleted`) with `.github/scripts/check-test-file-size.mjs`.
5. `scripts/check-file-sizes.mjs` — the unified local entry (`npm run check:file-sizes`), running both guards to completion before aggregating their exit codes.

### Diff-scoped enforcement

Only files the change touches are judged, and only measured production files among them. A file counts as **large** once it is pinned in the manifest or already sits at/above `largeFileThreshold` (5,000 lines). Three conditions block:

1. A new file at or above 5,000 lines.
2. An existing, unpinned file below 5,000 lines that this change pushes to 5,000 or more.
3. An already-large file whose net growth in this change exceeds `MAX_LARGE_FILE_NET_GROWTH` (`+15` lines).

Shrinking, zero growth, and growth within `+15` are always allowed, so a pin with no headroom no longer blocks a legitimate small edit. A large file the manifest never pinned (main-side drift) is judged only on this change's own net growth — an unrelated PR is never reddened by someone else's drift. The `large-file-approved` label bypasses a blocking verdict, mirroring the test guard's `large-test-approved`.

The guard runs in three modes plus the original repo-wide default:

- `--diff` — CI PR mode. Reads `GITHUB_TOKEN`, `BASE_SHA`, `HEAD_SHA`, `GITHUB_REPOSITORY`, `PR_NUMBER`; resolves the merge base through the compare API with the same depth-1 partial-clone fallback as the test guard; fails closed when a required variable is missing or measurement throws; writes a `GITHUB_STEP_SUMMARY` table and Actions annotations.
- `--local [baseRef]` — compares the resolved merge base (`origin/main` → `main` → `HEAD~1`) with the working tree, covering committed, uncommitted and untracked changes (untracked in-scope files are judged as new). No token, no network. Every run names the resolved base; when the ladder falls through to `HEAD~1` it warns on stderr that only the last commit is judged, and an explicit `baseRef` short-circuits the ladder without that warning.
- `--staged [files...]` — without a file list, compares `HEAD` with the index and reads staged content through `git show :path`, so unstaged edits cannot mask what the pending commit contains. With a list — the `lint-staged` contract — it compares `HEAD` with the working tree for those paths instead. Measured on lint-staged 16.1.6: task rewrites reach the index only _after_ the whole chain, and unstaged edits are stashed for the duration, so during a task the working tree is what the commit will contain while the index still holds the pre-formatter content. Reading the index there would let a `prettier --write` expansion past the allowance.

Line counts stay in `wc -l` units (`countNewlines`) in every mode, matching the manifest's ceilings. Paths are anchored at `git rev-parse --show-toplevel`, so a run from a subdirectory measures the same change as one from the root. A pure rename of a large or pinned file is paired through a rename-enabled name-status pass and carries the pin lineage, so a content-identical move is zero growth and an edited move is judged against the source's size. A `-diff`-attributed or binary numstat row (`-\t-\tpath`) is measured against the base blob instead of being dropped, and an in-scope path with no numstat row at all fails closed. Summary table cells escape `|` and backticks so a crafted filename cannot forge rows in the job summary.

### CI ordering: no early exit

Both size steps in `lint_and_static` carry `continue-on-error: true` and record their `outcome`; a single `Enforce file size guards` step after every static lane (ESLint, actionlint, shellcheck/yamllint, Prettier, sensitive keywords, i18n, notices, helper tests) turns any `failure` outcome into the job's verdict. Previously the first size violation aborted the job and hid every lint finding behind it, costing 3–4 peel-the-onion review rounds. Both steps stay above `Fetch incremental lint history` because they fetch the merge base at depth 1, which would otherwise graft the commit the incremental lint scope walks from. No new top-level job is added, so the PR-stage CI budget is unchanged.

### Unified local entry

`npm run check:file-sizes` runs the production guard and the test guard sequentially, prints both reports, and exits non-zero if either failed — one invocation surfaces every oversized file. It supports `--base <ref>`, `--staged [files...]` and `--json`, and is appended to `lint-staged`'s `*.{js,jsx,ts,tsx}` chain after `prettier --write`, `oxlint --fix` and `eslint --fix`, so formatting-induced growth is caught before the commit exists. The test guard's hard buffer is `+50` net lines above 2,500 (soft advisory unchanged at 1,000 lines / `+80`).

### Exclusions

Excluded from measurement:

- Tests, specs, test helpers/fixtures/mocks, declarations, and generated sources (`*.test.ts(x)`, `*.test.*.ts(x)`, `*.spec.ts(x)`, `*.spec.*.ts(x)`, `*.type-test.ts(x)`, `*[.-]test-helper(s).ts(x)`, `*[.-]test-fixture(s).ts(x)`, `*[.-]test-mock(s).ts(x)`, `*[.-]test-utils.ts(x)`, `test-setup.ts`, `testUtils.ts`, `test-tls-cert.ts`, `*.d.ts`, `*.generated.ts(x)`).
- Non-production directories (`__tests__`, `__mocks__`, `__fixtures__`, `__snapshots__`, `__e2e__`, `fixtures`, `mocks`, `test-utils`, `testUtils`, `generated`, `locales`, `node_modules`, `dist`, plus `packages/web-shell/client/e2e/` and `packages/web-shell/client/test/`).
- Pure translation catalogs (`packages/web-shell/client/i18n*`) and the generated UTS #39 confusables lookup table (`packages/web-shell/client/utils/unicodeConfusables.ts`).

### Ratchet discipline

Ceilings only ever go **down**. When a pinned file shrinks, lower its ceiling in `scripts/ts-file-size-ratchet.json` (and lower `globalMaxLines` when the largest file shrinks). When a pinned file is deleted or renamed, remove its entry. If an urgent fix genuinely cannot avoid growing a pinned file, updating its pin makes the growth an explicit one-line diff for code review instead of silent drift.

## Constraints and risks

- **Concurrent merges with no merge queue**: a repo-wide scan reads the manifest at CI time and the tree at CI time, but the two are reconciled only at merge time. With dozens of parallel PRs, one merge exhausts a zero-headroom pin and every other open PR touching that file reddens for a reason outside its own diff — and `main` itself reddens between the merge and the follow-up that lowers the ceiling. Diff-scoping removes that coupling: a PR is judged on its own net growth, and the `+15` allowance absorbs ordinary edits to pinned god files (`App.tsx`, `Session.ts`, `acpAgent.ts`, `config.ts`, `routes/session.ts`). Substantial growth still requires extracting helper logic into sibling modules or an explicit, reviewed ceiling change. The threshold stays at `5,000` lines (<1% of measured production files), so ordinary modules remain unaffected.
- **Repo-wide drift is on-demand until the companion lands**: this change leaves no automated whole-tree enforcement — the PR lane judges only the diff, and the unit suite asserts the manifest's own invariants (pins sorted, positive ceilings, every pin a live measured path, `globalMaxLines` above the largest pin) rather than the tree. `node scripts/ts-file-size-ratchet.mjs` remains the on-demand full scan; the companion hygiene change re-automates drift detection and tightening. Until it merges, accumulated overrun on a zero-headroom file is a maintainer-run scan, not a CI verdict.
- **No auto-tightening in this change**: like `ClassSizeRatchetTest`, pins are lowered explicitly in reviewed commits rather than rewritten automatically.

## Verification and acceptance criteria

- On a pull request, a blocking production or test file size finding fails `Lint & Static` through `Enforce file size guards`, after every other static lane has reported.
- `npm run test:scripts:unit -- scripts/tests/ts-file-size-ratchet.test.js scripts/tests/check-file-sizes.test.js` passes: the four repo-wide rules and filter boundaries against synthetic inputs, the diff-scoped rules (`+15` allowed / `+16` blocked, threshold crossing, new large file, unrelated drift not reddened), and real temporary-git-repository runs of `--local`, `--staged` and `--diff` including the `large-file-approved` bypass.
- `node --test .github/scripts/check-test-file-size.test.mjs` passes, including the `+50` / `+51` boundary, the token-free local modes, and the executed enforcement-step body.
- `npm run check:file-sizes` exits `0` on a clean branch and reports both guards' findings in one pass when both are over their limits.
- `node scripts/ts-file-size-ratchet.mjs` still exits `0` on a clean tree and prints the measured production file count and pinned count.
- `.github/scripts/check-workflow-size.sh`, `npm run lint:ci` and Prettier checks pass with zero warnings.

## Follow-up

- Lower per-file ceilings and `globalMaxLines` as `App.tsx`, `Session.ts`, `acpAgent.ts`, `config.ts`, and `serve/routes/session.ts` are decomposed.
- Lower `largeFileThreshold` incrementally (e.g., `5000 -> 3000 -> 2000`) once the current >=5,000-line cluster shrinks.
- A companion change rounds the pin baseline to 50-line steps and teaches the hygiene workflow to tighten it automatically. It touches only the manifest, the step-down script and `repo-hygiene.yml`, so the two changes share no file and can land in either order; this one keeps every existing export (`SOURCE_ROOTS`, `toPosixPath`, `isMeasuredProductionFile`, `countNewlines`, `measureProductionFiles`, `evaluateRatchet`, `loadDefaultManifest`) unchanged for it to reuse.

Related design: [Managed Agent class-size ratchet](2026-11-04-managed-agent-class-size-ratchet.md).
