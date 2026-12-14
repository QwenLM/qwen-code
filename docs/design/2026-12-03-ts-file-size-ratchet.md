# TypeScript production file-size guard

[English](2026-12-03-ts-file-size-ratchet.md) | [简体中文](2026-12-03-ts-file-size-ratchet.zh-CN.md)

## Status and scope

- Implemented (updated 2026-12-14 to diff-scoped mode without a static pin manifest). Full TypeScript CI runs the check in `Lint & Static` after checkout and Node setup, before installing dependencies. Java-only changes skip this check.
- Date: 2026-12-03 (revised 2026-12-14)
- Scope: production `.ts` and `.tsx` sources under `packages/core/src`, `packages/cli/src`, `packages/web-shell/client`, `packages/acp-bridge/src`, `packages/sdk-protocol/src`, `packages/sdk-typescript/src`, `packages/serve/src`, `packages/settings/src`, and `packages/channels/*/src`.

## Problem

Several core TypeScript and TSX modules have grown past 10,000–30,000 lines (`App.tsx`, `Session.ts`, `acpAgent.ts`, `session-control-plane.ts`, `config.ts`, `routes/session.ts`). New features could silently append hundreds of lines to existing god files or create oversized files without any automated check.

The initial 2026-12-03 implementation used a repo-wide static JSON pin file (`scripts/ts-file-size-ratchet.json`) scanning every production file on every PR. In practice, that caused three recurring friction modes:

1. **Cross-PR blast radius**: a stale or mis-adjusted pin on `main` (e.g., an entry lowered two lines past a file's actual size) broke `Lint & Static` on every unrelated PR that merged `main`.
2. **Formatting false positives**: zero-headroom physical line counts failed PRs when Prettier wrapped two lines (+4 lines) with zero logic added.
3. **Manifest contention**: concurrent PRs touching large files collided on the single JSON file.

## Goals and non-goals

Goals:

- Prevent PRs from adding large net growth to existing oversized TypeScript/TSX production files (`> 5,000` lines) or introducing new oversized files.
- Scope CI enforcement strictly to files modified or added by the current PR/push so unrelated PRs are never blocked by pre-existing large files on `main`.
- Allow small bugfixes and Prettier formatting wraps in existing large files without forcing artificial line-golfing.
- Align mechanics with the existing diff-scoped test file-size guard (`.github/scripts/check-test-file-size.mjs`) and stay zero-dependency before `npm ci`.

Non-goals:

- Splitting any existing oversized production files in this change.
- Covering `packages/harness/**`, vendored packages (`packages/cua-driver`, `packages/mobile-mcp`), tests, generated files, or pure translation/lookup data tables.

## Design

Replace the static manifest with a diff-scoped guard in `scripts/ts-file-size-ratchet.mjs` (removing `scripts/ts-file-size-ratchet.json`):

1. **Diff-scoped measurement**:
   - In CI (`pull_request`, `merge_group`, `push`), `ci.yml` passes `BASE_SHA`, `HEAD_SHA`, `PR_NUMBER`, and `GITHUB_TOKEN`. The script resolves the merge base locally first (`git merge-base`), falling back to the GitHub compare API and a blobless depth-1 fetch only if the merge base is absent in a shallow checkout.
   - Only non-deleted, in-scope production `.ts`/`.tsx` files in the diff are evaluated. Untouched files on `main` are never checked.
   - CI events requiring a base SHA (`pull_request`, `merge_group`, `push`) fail closed if `BASE_SHA` is missing; initial branch pushes with an all-zero `BASE_SHA` and `workflow_dispatch` runs skip cleanly.
   - Locally with no `BASE_SHA`, the CLI inspects uncommitted working-tree diffs and untracked production files against `HEAD` (or `--base <ref>`). Running with `--report` prints a read-only inventory of existing large files (`> 2,000` lines) and exits `0`.
2. **Tiered rules** (matching `check-test-file-size.mjs`):
   - **Green** (`<= 2,000` lines, or edits within the growth budgets below): silent pass.
   - **Yellow (advisory, non-blocking)**: `> 2,000` lines when newly added or growing by `>= +80` net lines — emits `::warning` annotations and a job summary table suggesting extraction into `<stem>-<topic>.ts(x)`.
   - **Red (blocking)**: `> 5,000` lines when newly added or growing by `> +30` net lines — emits `::error` annotations, writes the job summary table, and exits `1`.
   - **Maintainer bypass**: when a PR carries the `large-file-approved` label (checked via GitHub REST API only when a red finding occurs), blocking findings are downgraded to warnings and the check exits `0`.

### Exclusions

Excluded from measurement:

- Tests, specs, test helpers/fixtures/mocks, declarations, and generated sources (`*.test.ts(x)`, `*.test.*.ts(x)`, `*.spec.ts(x)`, `*.spec.*.ts(x)`, `*.type-test.ts(x)`, `*[.-]test-helper(s).ts(x)`, `*[.-]test-fixture(s).ts(x)`, `*[.-]test-mock(s).ts(x)`, `*[.-]test-utils.ts(x)`, `test-setup.ts`, `testUtils.ts`, `test-tls-cert.ts`, `*.d.ts`, `*.generated.ts(x)`).
- Non-production directories (`__tests__`, `__mocks__`, `__fixtures__`, `__snapshots__`, `__e2e__`, `fixtures`, `mocks`, `test-utils`, `testUtils`, `generated`, `locales`, `node_modules`, `dist`, plus `packages/web-shell/client/e2e/` and `packages/web-shell/client/test/`).
- Pure translation catalogs (`packages/web-shell/client/i18n*`) and the generated UTS #39 confusables lookup table (`packages/web-shell/client/utils/unicodeConfusables.ts`).

## Constraints and risks

- **Incremental drift via small PRs**: allowing up to `+30` net lines per PR on existing `> 5,000`-line files trades strict zero-headroom enforcement for eliminating formatting false positives and cross-PR breakage. Use `node scripts/ts-file-size-ratchet.mjs --report` periodically to track long-term decomposition progress.
- **Shallow-clone safety**: `Check TypeScript file sizes` runs after `Fetch incremental lint history`, so local `git merge-base` succeeds without mutating shallow boundaries on PR runs; any fallback partial fetch cleans up `remote.origin.partialclonefilter` in `finally`.

## Verification and acceptance criteria

- In full TypeScript CI, a PR touching only unrelated files passes regardless of pre-existing large files on `main`.
- Adding `<= +30` net lines (e.g., Prettier wraps or a small bugfix) to an existing `> 5,000`-line file passes; adding `> +30` net lines or a new `> 5,000`-line file fails `Lint & Static` unless `large-file-approved` is applied.
- `npx vitest run --config ./scripts/tests/vitest.config.ts scripts/tests/ts-file-size-ratchet.test.js scripts/tests/ci-platform-lanes.test.js` passes.
- `node scripts/ts-file-size-ratchet.mjs --report` exits `0` and reports the current large-file inventory.

## Follow-up

- Lower `HARD_LIMIT_LINES` (`5000 -> 3000`) once the existing `> 5,000`-line cluster shrinks.
- Optionally track `--report` output in a scheduled non-blocking hygiene job.

Related design: [Managed Agent class-size ratchet](2026-11-04-managed-agent-class-size-ratchet.md).
