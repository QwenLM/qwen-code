# TypeScript production file-size ratchet

[English](2026-12-03-ts-file-size-ratchet.md) | [简体中文](2026-12-03-ts-file-size-ratchet.zh-CN.md)

## Status and scope

- Implemented. Full TypeScript CI runs the check in `Lint & Static` after checkout and Node setup, before installing dependencies. Java-only changes skip this check. The script test suite also enforces the ratchet in local, release, and nightly runs.
- Date: 2026-12-03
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

Mirror `packages/managed-agent-server`'s `ClassSizeRatchetTest` with three artifacts:

1. `scripts/ts-file-size-ratchet.json` — the checked-in manifest recording `largeFileThreshold` (`5000`), `globalMaxLines` (`31446`), and sorted per-file ceilings for all 35 production files at or above 5,000 lines.
2. `scripts/ts-file-size-ratchet.mjs` — a zero-dependency Node module (and runnable CLI) that walks the six configured source roots, counts newline bytes (`0x0a`, matching `wc -l`), and evaluates four rules plus manifest invariants:
   - **Global ceiling**: no measured production file exceeds `globalMaxLines`.
   - **Per-file ceiling**: no pinned file exceeds its ceiling in `pins`.
   - **Large-file threshold**: every measured production file with `>= largeFileThreshold` lines must be pinned.
   - **No stale pins**: every key in `pins` must map to an existing measured production file, and pin keys must stay sorted in ascending ASCII order with positive integer ceilings `<= globalMaxLines`.
3. `scripts/tests/ts-file-size-ratchet.test.js` — unit tests proving each rule and filter exclusion against synthetic inputs, plus a live repository test enforcing the manifest against the working tree.

### Exclusions

Excluded from measurement:

- Tests, specs, test helpers/fixtures/mocks, declarations, and generated sources (`*.test.ts(x)`, `*.test.*.ts(x)`, `*.spec.ts(x)`, `*.spec.*.ts(x)`, `*.type-test.ts(x)`, `*[.-]test-helper(s).ts(x)`, `*[.-]test-fixture(s).ts(x)`, `*[.-]test-mock(s).ts(x)`, `*[.-]test-utils.ts(x)`, `test-setup.ts`, `testUtils.ts`, `test-tls-cert.ts`, `*.d.ts`, `*.generated.ts(x)`).
- Non-production directories (`__tests__`, `__mocks__`, `__fixtures__`, `__snapshots__`, `__e2e__`, `fixtures`, `mocks`, `test-utils`, `testUtils`, `generated`, `locales`, `node_modules`, `dist`, plus `packages/web-shell/client/e2e/` and `packages/web-shell/client/test/`).
- Pure translation catalogs (`packages/web-shell/client/i18n*`) and the generated UTS #39 confusables lookup table (`packages/web-shell/client/utils/unicodeConfusables.ts`).

### Ratchet discipline

Ceilings only ever go **down**. When a pinned file shrinks, lower its ceiling in `scripts/ts-file-size-ratchet.json` (and lower `globalMaxLines` when the largest file shrinks). When a pinned file is deleted or renamed, remove its entry. If an urgent fix genuinely cannot avoid growing a pinned file, updating its pin makes the growth an explicit one-line diff for code review instead of silent drift.

## Constraints and risks

- **Merge-queue contention on high-churn files**: pinning active god files (`App.tsx`, `Session.ts`, `acpAgent.ts`, `config.ts`, `routes/session.ts`) at zero headroom means PRs that add net lines to those files must extract helper logic into sibling modules or explicitly justify a ceiling change in review. This friction is intentional; the threshold is set at `5,000` lines (35 files out of 3,925 measured production files, <1%) so ordinary modules remain unaffected.
- **No auto-tightening**: like `ClassSizeRatchetTest`, pins are lowered explicitly in reviewed commits rather than rewritten automatically.

## Verification and acceptance criteria

- In full TypeScript CI, an over-limit production file fails `Lint & Static` before dependencies are installed.
- `npx vitest run --config ./scripts/tests/vitest.config.ts scripts/tests/ts-file-size-ratchet.test.js` passes all unit tests (all four rules + filter boundaries + manifest invariants) and the live repository gate.
- `node scripts/ts-file-size-ratchet.mjs` exits `0` on the clean tree and prints the measured file count (`3,925`) and pinned count (`35`).
- `npm run lint:ci` and Prettier checks pass with zero warnings.

## Follow-up

- Lower per-file ceilings and `globalMaxLines` as `App.tsx`, `Session.ts`, `acpAgent.ts`, `config.ts`, and `serve/routes/session.ts` are decomposed.
- Lower `largeFileThreshold` incrementally (e.g., `5000 -> 3000 -> 2000`) once the current >=5,000-line cluster shrinks.

Related design: [Managed Agent class-size ratchet](2026-11-04-managed-agent-class-size-ratchet.md).
