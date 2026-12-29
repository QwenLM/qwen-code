# CI Wave 2 Quick-Wins & Per-Workspace Test Result Cache

[English](2026-12-25-ci-wave2-fast-wins.md) | [简体中文](2026-12-25-ci-wave2-fast-wins.zh-CN.md)

Status: Implemented (ready for post-PR-#22402 `ci.yml` wiring)
Date: 2026-12-25

## Problem Statement

CI runtime on Linux pull-request lanes incurs avoidable overhead across three
independent areas:

1. **Redundant native C++ compilation on Linux CI**: During dependency
   installation, `packages/audio-capture/install.js` unconditionally executes
   `node-gyp-build` to compile the `miniaudio` C++ N-API addon on every Linux CI
   runner. Headless CI jobs do not record microphone audio, and voice input
   already falls back to SoX/arecord when the native addon is absent. Only the
   release prebuild workflow (`.github/workflows/audio-capture-prebuilds.yml`)
   actually needs Linux native compilation in CI.
2. **Unnecessary `jsdom` environment startup in pure unit tests**: Within
   `packages/web-shell/client/**/*.test.{ts,tsx}`, some pure logic and i18n
   parity suites carry `// @vitest-environment jsdom` even though they neither
   render React components nor touch DOM/browser globals. Booting `jsdom` per
   test file adds measurable CPU and memory overhead on contended shared CI
   runners.
3. **Re-running unchanged workspace unit suites**: Although
   `scripts/ci-build-cache.mjs` computes per-workspace build input hashes to
   skip unchanged builds, there is no companion module that computes
   per-workspace unit-test signatures and tracks already-passed workspaces for
   safe skipping on retries, stacked commits, or unrelated edits.

## Goals and Scope Boundaries

### Goals

- Skip `node-gyp-build` in `packages/audio-capture/install.js` by default on
  Linux CI and whenever `QWEN_SKIP_AUDIO_CAPTURE_BUILD=1` is set, while
  preserving explicit opt-in via `QWEN_BUILD_AUDIO_CAPTURE=1` (wired in
  `.github/workflows/audio-capture-prebuilds.yml`).
- Audit every `packages/web-shell/client/**/*.test.{ts,tsx}` file carrying
  `@vitest-environment jsdom` and remove the pragma only from files provably
  independent of DOM/jsdom globals and UI component trees.
- Provide a dependency-free, reusable per-workspace test result cache module
  (`scripts/ci/workspace-test-cache.mjs`) with a pure `node:test` test suite
  (`scripts/ci/workspace-test-cache.test.mjs`) ready to wire into
  `.github/workflows/ci.yml` without creating merge conflicts against PR #22402.

### Non-Goals / Scope Boundaries

- Do **not** edit `.github/workflows/ci.yml` in this change (avoid merge
  conflicts with PR #22402; wiring instructions are documented below as a clean
  follow-up).
- Do **not** alter macOS or Windows local/CI `audio-capture` install behavior
  unless `QWEN_SKIP_AUDIO_CAPTURE_BUILD=1` is explicitly set.
- Do **not** remove `@vitest-environment jsdom` from any `web-shell` test file
  with direct DOM/browser/RTL usage, React rendering, or transitive UI component
  imports (`.tsx` views, CSS modules, `lucide-react`, `vaul`, etc.).

## Proposed Solution

### 1. Skip Redundant `node-gyp-build` on Linux CI (`packages/audio-capture/install.js`)

- Export `getAudioCaptureSkipReason(env, platform)` and `runInstall(options)`
  from `packages/audio-capture/install.js`, guarded by a symlink-safe direct
  entry-point check (`realpathSync`) matching `packages/core/scripts/postinstall.js`.
- Skip spawning `node-gyp-build` and exit `0` with a clear `[audio-capture]`
  stderr message when either condition holds:
  - `process.env.QWEN_SKIP_AUDIO_CAPTURE_BUILD === '1'` (explicit opt-out on any
    platform, takes precedence), OR
  - `process.env.CI === 'true' && process.platform === 'linux' && process.env.QWEN_BUILD_AUDIO_CAPTURE !== '1'`.
- Wire `QWEN_BUILD_AUDIO_CAPTURE: '1'` in `.github/workflows/audio-capture-prebuilds.yml`:
  - At `jobs.build.env` so host steps inherit it without disturbing the step-level
    `env` pin in `scripts/tests/downstream-release-runners.test.js`.
  - Via `-e QWEN_BUILD_AUDIO_CAPTURE=1` inside the Linux `docker run` command so
    containerized Linux prebuilds also carry the opt-in explicitly.
- Update `.github/workflows/.size-baseline` for `audio-capture-prebuilds.yml`
  (`8197` -> `8225`).
- Add `scripts/ci/audio-capture-install.test.mjs` (pure `node:test`) covering
  all platform/env combinations, CLI exit behavior, and workflow wiring.

### 2. Remove Unused `@vitest-environment jsdom` Pragmas in `packages/web-shell/client`

- Verified `packages/web-shell/client/test/setup.ts` compatibility under Node 22
  `environment: 'node'`:
  - `Element`, `Range`, `window`, and `ResizeObserver` are guarded with `typeof`
    checks.
  - Node 22's built-in `navigator` object is extensible, so the `clipboard` and
    `mediaDevices` property definitions succeed cleanly (534 existing test files
    in `packages/web-shell/client` already run under `environment: 'node'` with
    this setup file).
- Audited all 1,696 test files in `packages/web-shell/client` (1,162 carrying
  `@vitest-environment jsdom`: 115 `.test.ts` and 1,047 `.test.tsx`) via both
  direct DOM/RTL/JSX scanning and multi-line transitive local import analysis.
- Conservatively removed `// @vitest-environment jsdom` from **13** provably
  pure non-DOM files (`tsxDeps = 0` outside `i18n.tsx`, `css = 0`, zero direct
  or top-level DOM/jsdom globals):
  1. `packages/web-shell/client/components/event-inbox/InboxAskDrawer.css.test.ts`
  2. `packages/web-shell/client/utils/linkify.test.ts`
  3. `packages/web-shell/client/daemon/connection-diagnosis.test.ts`
  4. `packages/web-shell/client/components/workflow/session-workflow-model.test.ts`
  5. `packages/web-shell/client/components/workflow/session-workflow-model.index.test.ts`
  6. `packages/web-shell/client/components/managed/managed-local-ops-diagnostics.test.tsx`
  7. `packages/web-shell/client/settings/use-settings-model-management.test.tsx`
  8. `packages/web-shell/client/components/autofixPr/watch-fleet-messages.test.ts`
  9. `packages/web-shell/client/components/context-compression-ux-messages.test.ts`
  10. `packages/web-shell/client/components/dialogs/daemon-ops-messages.test.ts`
  11. `packages/web-shell/client/components/status-actions/pr-messages.test.ts`
  12. `packages/web-shell/client/components/status-actions/pr-bar-direct-actions.test.ts`
  13. `packages/web-shell/client/components/artifacts/readContextInstructionFile.test.ts`
- Conservatively **kept** `@vitest-environment jsdom` on all remaining 1,149
  files, including 4 non-DOM `.test.ts` files whose transitive import graphs
  load React UI `.tsx` components and CSS modules
  (`overview-model.pr-filters.test.ts`, `session-stack.test.ts`,
  `session-family-time.test.ts`, `TranscriptViewport.follow.test.ts`).

### 3. Per-Workspace Test Result Cache (`scripts/ci/workspace-test-cache.mjs`)

- Pure Node.js module reusing `hashWorkspaces` and `isTestFile` from
  `scripts/ci-build-cache.mjs`, `getWorkspacePackageJsonPaths` from
  `scripts/workspaces.js`, and `isEntryPoint` from `scripts/lib/entry-point.js`
  (zero external npm dependencies; no `corepack pnpm` subprocess required).
- Per-workspace signature inputs:
  - `buildInputHash`: from `hashWorkspaces(workspaces, files, false)` — covers
    global build inputs, workspace non-test files, and transitive workspace
    dependencies.
  - `ownTestFilesHash`: SHA-256 of workspace-owned test/spec/snapshot files
    (`isTestFile`), explicit cross-workspace test fixture inputs
    (`EXTRA_WORKSPACE_TEST_INPUTS`, covering `packages/cli`'s reads of
    `docs/users/configuration/settings.md`, `AGENTS.md`, and
    `.qwen/review-context.json`; `packages/serve`'s `audio-capture` vitest
    alias; and `packages/web-shell`'s `packages/serve` zh/zh-TW locale corpus
    and `packages/managed-agent-server` OpenAPI contract reads), and
    `EXTRA_WORKSPACE_TEST_DEPS` (currently `packages/serve` -> `packages/cli`,
    hashed from `buildInputHash` after `hashWorkspaces()` finishes so
    `packages/cli` production changes invalidate `packages/serve` tests that
    execute `dist/cli.js` or AST-walk `packages/cli/src` without introducing a
    `cli <-> serve` cycle in the build graph).
  - `vitestConfigHash`: SHA-256 of shared repo-level Vitest/sequencer/setup
    files (`SHARED_VITEST_INPUTS`, including `vitest.config.*`,
    `scripts/vitest-global-setup.js`, `scripts/vitest-qwen-home-pin.ts`,
    `scripts/ci/linux-unit-sequencer.ts`, `scripts/ci/linux-unit-weights.json`,
    and `scripts/ci/workspace-test-cache.mjs`) plus the workspace's own
    `vitest*.config.*` files.
  - Runtime context (`platform`, `arch`, `nodeVersion`, `coverage` from
    `QWEN_CI_COVERAGE === '1'`) and `CACHE_SCHEMA_VERSION = 1`.
- Worktree accuracy: reads staged blobs via `git ls-files -s -z`, overlays
  unstaged modifications/deletions (`git diff --name-only -z`) and untracked
  non-ignored files (`git ls-files --others --exclude-standard -z`) using Git's
  exact SHA-1 blob framing (`blob <len>\0<bytes>`). On a clean CI checkout this
  incurs zero disk reads and matches `--at HEAD` byte-for-byte.
- CLI modes:
  - `node scripts/ci/workspace-test-cache.mjs hash [--at <commit>] [--all] [workspace...]`
  - `node scripts/ci/workspace-test-cache.mjs filter-passed <cache-file> [--at <commit>] [--all] [--json] [workspace...]`
  - `node scripts/ci/workspace-test-cache.mjs record-passed <cache-file> [--at <commit>] [--json] <workspace...>`
- Fail-closed guarantees:
  - Missing, unreadable, corrupt, schema-mismatched, or context-mismatched cache
    files treat all workspaces as pending (never skip on doubt, never crash CI).
  - Unknown workspace names/directories fail loudly with a non-zero exit code.
  - `record-passed` merges with existing valid cache entries and writes
    atomically via temporary file + `renameSync`.

## Design Decisions and Rationale

- **Explicit `QWEN_BUILD_AUDIO_CAPTURE=1` opt-in rather than checking
  `GITHUB_WORKFLOW`**: Workflow names can be localized or renamed; an explicit
  boolean env var is self-documenting, testable locally, and immune to workflow
  renames.
- **Job-level `env` in `audio-capture-prebuilds.yml` instead of mutating
  `Build Linux prebuild`'s step `env`**: Preserves the strict equality check in
  `scripts/tests/downstream-release-runners.test.js` while still passing
  `-e QWEN_BUILD_AUDIO_CAPTURE=1` into the Linux prebuild Docker container.
- **Separate `ownTestFilesHash` from `buildInputHash`**: Editing
  `packages/core/src/foo.test.ts` invalidates `packages/core` tests without
  invalidating downstream dependent workspaces such as `packages/cli`.
- **Discover workspaces via `scripts/workspaces.js` instead of `corepack pnpm ls`**:
  Avoids slow subprocess startup and corepack network/cache dependencies, making
  the cache CLI fast (~50 ms) and runnable in dependency-free CI helper tests.
- **100% conservative `jsdom` pruning**: Only files with zero DOM references
  and zero UI `.tsx`/CSS transitive dependencies are migrated, preventing flaky
  or environment-dependent CI regressions.

## Constraints and Risks

- **Hidden cross-workspace test file reads**: If a future test reads another
  workspace's files directly via `fs.readFileSync` without declaring a package
  dependency, it must be added to `EXTRA_WORKSPACE_TEST_INPUTS` or
  `EXTRA_WORKSPACE_TEST_DEPS` (or declared as a workspace devDependency) so test
  cache invalidation stays sound.
- **Coverage runs on `main`**: `coverage` is hashed into the runtime context, so
  PR caches (`QWEN_CI_COVERAGE` unset) will never satisfy coverage-enabled `main`
  runs.
- **Audio prebuild cache fingerprint**: `.github/scripts/audio-prebuilds.mjs`
  fingerprints both `packages/audio-capture/install.js` and
  `.github/workflows/audio-capture-prebuilds.yml`, so the first release after
  this PR merges will rebuild prebuilds once to populate the new cache key.

## Follow-Up `ci.yml` Wiring (After PR #22402 Merges)

Once PR #22402 merges, wire `scripts/ci/workspace-test-cache.mjs` into
`.github/workflows/ci.yml`:

1. Register `scripts/ci/workspace-test-cache.test.mjs` and
   `scripts/ci/audio-capture-install.test.mjs` in `HELPER_TESTS_DEP_FREE` and
   `HELPER_TESTS`.
2. Restore/save a per-lane test-pass cache file (e.g.
   `.cache/workspace-test-passed.json`) keyed on runner OS, Node version, and PR
   or branch ref with restore-keys fallback to the lane prefix.
3. Before running a shard's workspace unit tests, filter to pending workspaces:
   ```bash
   mapfile -t pending < <(
     node scripts/ci/workspace-test-cache.mjs filter-passed \
       .cache/workspace-test-passed.json "${shard_workspaces[@]}"
   )
   ```
4. After each workspace's `test:ci` passes, record it:
   ```bash
   node scripts/ci/workspace-test-cache.mjs record-passed \
     .cache/workspace-test-passed.json "$workspace"
   ```

## Validation Plan

- `node --check packages/audio-capture/install.js scripts/ci/workspace-test-cache.mjs scripts/ci/workspace-test-cache.test.mjs scripts/ci/audio-capture-install.test.mjs`
- `node --test scripts/ci/audio-capture-install.test.mjs scripts/ci/workspace-test-cache.test.mjs`
- `node --test .github/scripts/check-reusable-workflow-permissions.test.mjs .github/scripts/ci/classify-platform-sensitivity.test.mjs`
- YAML validation of `.github/workflows/audio-capture-prebuilds.yml` and exact
  byte-size match against `.github/workflows/.size-baseline`.
- Smoke execution of `node scripts/ci/workspace-test-cache.mjs hash` against the
  live repository checkout.
- Full Vitest execution of the 13 updated `packages/web-shell/client` test files
  and workflow meta-tests in CI upon PR creation.

## Acceptance Criteria

- [x] `packages/audio-capture/install.js` skips `node-gyp-build` on Linux CI
      unless `QWEN_BUILD_AUDIO_CAPTURE=1` and whenever
      `QWEN_SKIP_AUDIO_CAPTURE_BUILD=1`, exiting `0` with a clear log line.
- [x] `.github/workflows/audio-capture-prebuilds.yml` sets
      `QWEN_BUILD_AUDIO_CAPTURE: '1'` and `.github/workflows/.size-baseline`
      matches its exact byte size.
- [x] Only provably pure non-DOM `packages/web-shell/client` test files (13
      files) have `@vitest-environment jsdom` removed; `setup.ts` compatibility
      with Node 22 is verified.
- [x] `scripts/ci/workspace-test-cache.mjs` implements `hash`, `filter-passed`,
      and `record-passed` reusing `hashWorkspaces` / `isTestFile`, verified by
      `scripts/ci/workspace-test-cache.test.mjs` under `node --test`.
- [x] Zero modifications to `.github/workflows/ci.yml` (no conflict with PR
      #22402).
- [x] Synchronized English and Simplified Chinese design documents committed
      together.
