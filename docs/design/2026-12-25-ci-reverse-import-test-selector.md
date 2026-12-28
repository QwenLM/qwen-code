# Repo-Level Value-Only Reverse-Import Test Selector

[English](2026-12-25-ci-reverse-import-test-selector.md) | [简体中文](2026-12-25-ci-reverse-import-test-selector.zh-CN.md)

**Status**: Implemented (standalone selector & pure-Node test suite; CI workflow wiring deferred to a follow-up PR to avoid merge conflicts with `#22402` and `#22422–#22425`)  
**Date**: 2026-12-25  
**Baseline Commit**: `origin/main` @ `752fd735768bb`

## Problem Statement

Pull request CI in `QwenLM/qwen-code` currently runs full unit test suites across all 43 workspaces (45–55 minutes per shard on shared ECS runners) whenever a PR does not match the narrow `isolated-workspace.mjs` or `pr-test-scope.mjs` rules. Even after workspace-level scoping (`#22402`), a single edit inside `packages/cli`, `packages/serve`, `packages/web-shell`, or `packages/acp-bridge` still executes every test in the touched workspace and its downstream workspaces (1,174 CLI tests, 1,305 Serve tests, 1,700 Web Shell unit tests, 147 ACP Bridge tests — 4,555 unit test files across the 9 scoped TypeScript workspaces).

Raw `vitest --changed` is not sound in this monorepo for three concrete reasons:

1. **Cross-workspace edges**: Per-workspace `vitest --changed` does not traverse package boundaries (`packages/serve` changes affect 9 `packages/cli` tests; `packages/acp-bridge` changes affect both `packages/serve` and `packages/cli` tests; `packages/core/src/*` subpath changes affect `cli`, `serve`, `web-shell`, `acp-bridge`, `sdk-typescript`, and `settings`).
2. **Runtime asset and setup blindness**: Vitest's module graph does not catch unmapped `fs.readFileSync` / `readdirSync` fixtures (`SKILL.md`, `.json` schemas/locales, `.sql`, `.sh`) or indirect edits to `test-setup.ts` / `__mocks__/**`.
3. **Node-builtin pre-install execution**: `classify_pr` and pre-install CI steps cannot depend on `node_modules` (`typescript`, `acorn`, `vitest`, or `glob`).

## Goals and Non-Goals

### Goals

- Provide a standalone, zero-dependency Node 22 tool (`scripts/ci/select-affected-tests.mjs`) that builds a **repo-level value-only reverse-import graph** and computes the exact minimal affected unit test list per scoped TypeScript workspace.
- Strip pure type-only imports and re-exports (`import type`, `export type`, all-`type` named specifier clauses) because `tsc` in `test_build` already verifies all type contracts across every workspace.
- Enforce strict **fail-closed** guardrails (`mode: 'full-workspace'` or top-level `mode: 'full'`) whenever static reachability cannot guarantee zero false negatives.
- Expose both a programmatic API (`selectAffectedTests`, `buildImportGraph`, `parseValueImports`) and a deterministic JSON CLI (`--base`, `--files`, `--file`, or stdin JSON).

### Non-Goals

- Modifying `.github/workflows/ci.yml`, `package.json`, `pr-test-scope.mjs`, or any existing workspace file in this PR (standalone-first pattern matching Wave 2 `#22422`'s `workspace-test-cache.mjs`).
- Breaking or refactoring the 247-file runtime Strongly Connected Component (SCC) inside `packages/core/src`. Changes that enter the SCC intentionally fail closed for core-dependent workspaces.
- Replacing `test_build` typechecking, `integration-tests`, Playwright E2E, or `scripts/tests`.

## Scoped Workspaces

The default scoped TypeScript workspaces (`DEFAULT_SCOPED_WORKSPACES`) and their live unit test counts on `origin/main` (`752fd735768bb`) are:

| Workspace                 | Package Name              | Unit Test Files | Setup Files Detected                      |
| ------------------------- | ------------------------- | --------------: | ----------------------------------------- |
| `packages/cli`            | `@qwen-code/qwen-code`    |           1,174 | `packages/cli/test-setup.ts`              |
| `packages/serve`          | `@qwen-code/serve`        |           1,305 | `packages/serve/test-setup.ts`            |
| `packages/web-shell`      | `@qwen-code/web-shell`    |           1,700 | `packages/web-shell/client/test/setup.ts` |
| `packages/acp-bridge`     | `@qwen-code/acp-bridge`   |             147 | —                                         |
| `packages/acp-protocol`   | `@qwen-code/acp-protocol` |               6 | —                                         |
| `packages/sdk-typescript` | `@qwen-code/sdk`          |             141 | —                                         |
| `packages/sdk-protocol`   | `@qwen-code/sdk-protocol` |               0 | —                                         |
| `packages/settings`       | `@qwen-code/settings`     |              28 | —                                         |
| `packages/qwen-live`      | `@qwen-code/qwen-live`    |              54 | —                                         |
| **Total**                 |                           |       **4,555** |                                           |

`buildImportGraph` also indexes `packages/core` and all transitive workspace dependencies declared in root `package.json` (26 workspaces total, skipping non-scoped `*.test.*`/`*.spec.*` files and `packages/web-shell/client/e2e/**`, leaving 10,746 parsed code files) so cross-workspace imports resolve end-to-end.

## Proposed Solution and Architecture

### 1. Zero-Dependency Value-Only Lexer and Parser (`parseValueImports`)

Instead of regexes that misread comments, strings, or multiline imports, `scripts/ci/select-affected-tests.mjs` implements a lightweight JS/TS/JSX/TSX lexer (`tokenizeModule`) and token parser (`parseValueImports`) using only Node 22 built-ins:

- **Lexical hygiene**: Strips `//` and `/* ... */` comments, tracks template literal `${...}` brace nesting, and prevents JSX prose apostrophes (`<p>Don't panic</p>`) and closing tags (`</div>`) from corrupting token boundaries by terminating single/double quotes and regex literals at unescaped newlines and disallowing regex starts after `<`.
- **Captured value edges**:
  - Static imports: side-effect (`import './a.js'`), default, namespace (`* as ns`), named, multiline, mixed `{ type A, B }`, empty braces (`import {} from './a.js'`), default identifier literally named `type` (`import type from './a.js'`), named value `type` (`import { type }`, `import { type as T }`), and TypeScript `import x = require('./a.js')`.
  - Static value re-exports: `export * from '...'`, `export * as Ns from '...'`, and `export { ... } from '...'` when at least one specifier is not `type`-prefixed (or braces are empty).
  - Runtime/mock calls: dynamic `import('...')`, `require('...')`, `require.resolve('...')`, `vi.mock('...')`, `vi.doMock('...')`, `vi.unmock('...')`, `vi.doUnmock('...')`, `vi.importActual<T>('...')`, `vi.importMock<T>('...')`, `jest.mock('...')`, and `new URL('./asset.css', import.meta.url)`.
- **Stripped type-only edges**:
  - `import type Foo from '...'`, `import type { ... } from '...'`, `import type * as Ns from '...'`.
  - `import { type A, type B as C } from '...'` when every named specifier is `type`-prefixed and no default/namespace binding exists.
  - `export type * from '...'`, `export type { ... } from '...'`, and `export { type A, type B } from '...'` when every specifier is `type`-prefixed.

### 2. Repo-Level Module Resolution

Specifiers are resolved in four deterministic stages with zero `statSync` syscalls inside indexed workspaces (using the pre-walked `allFiles` set):

1. **Relative imports** (`./*`, `../*`): Strips Vite `?raw`/`?worker` query suffixes and resolves TypeScript ESM `.js`/`.jsx`/`.mjs`/`.cjs` extensions to `.ts`/`.tsx`/`.mts`/`.cts`/`.js`/`.jsx` and `index.*` files.
2. **Workspace `tsconfig.json` `paths`**: Strips JSONC comments and trailing commas to resolve `@/*`, named `@qwen-code/qwen-code-core/*` subpaths, and local aliases.
3. **Vitest `@/` fallback**: Resolves `@/*` against `<workspace>/src/*` and `<workspace>/client/*` (matching `packages/sdk-typescript/vitest.config.ts` and `packages/web-shell/vitest.config.ts`).
4. **Workspace `package.json` `exports` and `main`**: Resolves exact and wildcard (`./*`, `./conformance/*`) export targets by mapping `dist/src/*`, `dist/<pkg>/src/*`, `dist/types/*`, and `dist/*` back to live source files under `src/`, `client/`, or workspace root.

Audit on `origin/main` (`752fd735768bb`) confirmed **0 unresolved `@qwen-code/*` or `@/*` value specifiers** across all 12,789 repo JS/TS files.

### 3. `packages/core` Runtime SCC Detection

`buildImportGraph` runs iterative Tarjan's Strongly Connected Components algorithm over all non-test files under `packages/core/src/**` and `packages/core/index.ts`. On `origin/main`, this deterministically identifies the single **247-module runtime SCC** (matching the ~240-module SCC identified in the CI scope audit).

When a changed file is inside `coreRuntimeSccNodes`, is a core root barrel (`packages/core/index.ts` or `packages/core/src/index.ts`), or reverse-BFS from a core leaf enters `coreRuntimeSccNodes`, every scoped workspace that transitively depends on `packages/core` fails closed to `mode: 'full-workspace'`. Conversely, an isolated core leaf that does not enter the SCC (such as `packages/core/src/utils/input-history.ts`) selects only its actual reverse-importing tests.

### 4. Fail-Closed Safety Guardrails

To guarantee zero silent false negatives, `selectAffectedTests` fails closed under all of the following conditions:

| Trigger Condition                                                                                                                                                                             | Scope of Fallback                        | Behavior                                                                                                                         |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Empty, non-array, malformed, path-traversal (`..`, `/abs`), or invalid `status` input                                                                                                         | Global (`mode: 'full'`)                  | All scoped workspaces set to `full-workspace`                                                                                    |
| Changed file list truncated (`>= 300`, configurable via `--max-changed-files`)                                                                                                                | Global (`mode: 'full'`)                  | Matches GitHub Compare API 300-file truncation ceiling                                                                           |
| Root manifest/config/setup (`package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `tsconfig*.json`, `vitest.config.*`, `scripts/vitest-*`, `scripts/ci/linux-unit-*`, root `__mocks__/**`) | Global (`mode: 'full'`)                  | All scoped workspaces set to `full-workspace`                                                                                    |
| Workspace manifest/build config (`<ws>/package.json`, `<ws>/tsconfig*.json`, `vite*.config.*`, `web-shell` build helpers)                                                                     | Owning workspace + transitive dependents | `mode: 'full-workspace'` for affected workspace closure                                                                          |
| Workspace test runner config/setup (`vitest.config.*`, `test-setup.*`, `client/test/setup.*`, `__mocks__/**`, or any module transitively imported by a setup file)                            | Owning workspace only                    | `mode: 'full-workspace'` for that runner; other workspaces stay scoped                                                           |
| `packages/core` runtime SCC (direct or transitive) or core root barrel                                                                                                                        | Core-dependent workspaces                | `mode: 'full-workspace'` for all transitive `packages/core` consumers                                                            |
| Unmapped non-TS runtime asset (`SKILL.md`, `.json`, `.css`, `.html`, `.sh`, `.sql`, etc.) or asset in a `readdirSync`/`glob`-enumerated directory                                             | Owning workspace + dependents            | `mode: 'full-workspace'` unless statically imported with a non-generic basename or matched by a path-literal `readFileSync` scan |
| Deleted non-test source module inside an indexed workspace                                                                                                                                    | Owning workspace + dependents            | `mode: 'full-workspace'` (deleted test files are omitted rather than emitted as broken paths)                                    |
| Selected test ratio exceeds `--max-ratio` (default `0.65`)                                                                                                                                    | Per workspace                            | `mode: 'full-workspace'` to keep Vitest CLI arguments short and avoid overhead                                                   |

Direct edits to unit test files are always included directly, and edits to shared test helpers (`test-utils/**`, `fixtures/*.ts`) reverse-traverse to every test file importing them. Inert top-level docs (`docs/**`, `<ws>/README.md`) and non-TS satellite trees (`packages/sdk-java/**`, `packages/sdk-python/**`, `packages/managed-agent-server/**` outside `contracts/**`) do not trigger false fallbacks.

### 5. CLI and Library Contract

```bash
# Compare against a git base ref (git diff --name-status --no-renames <base>...<head>)
node scripts/ci/select-affected-tests.mjs --base origin/main --timings

# Explicit file list (JSON array or comma-separated)
node scripts/ci/select-affected-tests.mjs --files '["packages/cli/src/commands/review/compose-review.ts"]'

# Stdin JSON array (strings or GitHub PR file objects with status/filename/previous_filename)
echo '[{"status":"modified","filename":"packages/serve/src/hosted-hook-session.ts"}]' \
  | node scripts/ci/select-affected-tests.mjs
```

Deterministic stdout JSON schema:

```json
{
  "mode": "scoped",
  "reason": "value-only reverse-import selection",
  "workspaces": {
    "packages/cli": {
      "mode": "selected",
      "files": ["packages/cli/src/foo.test.ts"],
      "totalTests": 1174,
      "selectedCount": 1,
      "reason": "value-only reverse-import selection (1/1174)"
    }
  },
  "stats": {
    "totalTests": 4555,
    "selectedTests": 1,
    "reductionPct": 99.98
  }
}
```

When `mode === 'full-workspace'`, `files` is `[]` (signaling the caller to invoke the workspace's full `vitest run` without explicit file arguments) and `selectedCount` equals `totalTests` so `stats.reductionPct` accurately reflects real test execution savings. Passing `--timings` prints wall-clock measurements to `stderr` so `stdout` remains strictly deterministic.

## Empirical Validation and Live Benchmarks

Measured on `origin/main` (`752fd735768bb`, Node `v22.23.4`, macOS APFS) across all 9 scoped workspaces (4,555 unit test files, 26 indexed workspaces, 10,746 parsed code files, 247-module `packages/core` runtime SCC):

- **Repo-level graph build latency**: **4.09–5.34 s** cold/warm single-process wall time (zero `node_modules`, zero external processes).
- **Per-commit reverse-BFS selection latency**: **0.13–1.20 ms** once the graph is built.

| Commit          | PR / Scope                     | Changed Files | Select Time | Mode     | Selected / Total |  Reduction | Per-Workspace Breakdown                                                                  |
| --------------- | ------------------------------ | ------------: | ----------: | -------- | ---------------: | ---------: | ---------------------------------------------------------------------------------------- |
| `4fb659bc57a59` | `#22395` `fix(cli)`            |             5 |     0.98 ms | `scoped` |       49 / 4,555 | **98.92%** | `cli: 42/1174`, `serve: 7/1305`                                                          |
| `47568ec69ae49` | `#22179` `fix(cli)`            |            19 |     0.68 ms | `scoped` |      334 / 4,555 | **92.67%** | `cli: 327/1174`, `serve: 7/1305`                                                         |
| `f518407c31473` | `#22355` `fix(cli)`            |             8 |     0.51 ms | `scoped` |      308 / 4,555 | **93.24%** | `cli: 301/1174`, `serve: 7/1305`                                                         |
| `8d5d5e534d9f8` | `#22315` `fix(serve)`          |             5 |     0.13 ms | `scoped` |       39 / 4,555 | **99.14%** | `cli: 9/1174`, `serve: 30/1305`                                                          |
| `5dc08ecd4dbae` | `#22347` `fix(serve)`          |             2 |     0.29 ms | `scoped` |      245 / 4,555 | **94.62%** | `cli: 9/1174`, `serve: 236/1305`                                                         |
| `1baf3cd6ad9d2` | `#22384` `fix(serve)`          |             5 |     0.48 ms | `scoped` |      317 / 4,555 | **93.04%** | `cli: 9/1174`, `serve: 308/1305`                                                         |
| `40f243241d43a` | `#22366` `fix(serve)`          |             5 |     0.59 ms | `scoped` |      317 / 4,555 | **93.04%** | `cli: 9/1174`, `serve: 308/1305`                                                         |
| `752fd735768bb` | `#22369` `fix(web-shell)`      |             4 |     0.96 ms | `scoped` |      366 / 4,555 | **91.96%** | `web-shell: 366/1700`                                                                    |
| `df2734cf47471` | `#21848` `fix(acp-bridge)`     |             6 |     0.52 ms | `scoped` |      639 / 4,555 | **85.97%** | `cli: 21/1174`, `serve: 536/1305`, `acp-bridge: 82/147`                                  |
| `ad398b484dc02` | `#22359` `fix(cli,core)` (SCC) |             8 |     0.98 ms | `scoped` |    4,549 / 4,555 |  **0.13%** | All 8 core-dependent workspaces `FULL` (247-module SCC fail-closed); `acp-protocol: 0/6` |

Key empirical observations:

- Across all 7 real `packages/cli` and `packages/serve` commits, the selector reduces executed unit test files by **92.67%–99.14%** (`39–334` files instead of `4,555`), while accurately capturing cross-workspace consumers (`serve: 7` on CLI changes, `cli: 9` on Serve changes).
- On `df2734cf47471` (`#21848`, `acp-bridge` only — which previously fell back to full 45-minute CI due to the `web-shell -> core` poison edge), the selector reduces test execution by **85.97%** (`639 / 4,555`).
- On `98e9fa358ccf7` (`#21984`, `web-shell` + `serve`), editing `event-inbox-messages.ts` transitively reached `packages/web-shell/client/test/setup.ts` via `i18n-catalogs.eager.ts`; the selector safely failed closed `packages/web-shell` (`1,700`) while keeping `packages/cli` at `0/1,174` and selecting only the `1/1,305` affected `packages/serve` test (`-62.66%` overall).
- On `ad398b484dc02` (`#22359`, touching `packages/core/src/services/cronScheduler.ts`), the SCC guard tripped automatically and failed closed every core-dependent workspace.

## Risks, Constraints, and Limitations

1. **Dynamic computed imports (`import(variable)`)**: Dynamic imports with non-literal expressions cannot be statically resolved. Static fail-closed guards on config/setup/assets and post-merge full CI on `push: main` act as the safety backstop.
2. **Dependency on `test_build` for type soundness**: Stripping pure `import type` / `export type` edges assumes `test_build` (`tsc`) runs on every PR that uses scoped unit test selection.
3. **Subprocess-invoked CLI binaries**: Unit tests that spawn `dist/cli.js` as a child process without importing the module under test are covered by `integration-tests` and `test:standalone:runtimes`, not by reverse-import edges; wiring in `ci.yml` must keep standalone/integration lanes governed by their own classifiers.
4. **Vitest `root: 'client'` in `packages/web-shell`**: Output paths are repo-relative POSIX paths (e.g., `packages/web-shell/client/App.test.tsx`). When wiring into `run-unit-test-lanes.sh`, pass paths relative to each workspace's Vitest root (`packages/web-shell/client/` for `web-shell`, `<ws>/` for other workspaces).

## Validation Plan and Acceptance Criteria

- **Pure-Node verification** (no `node_modules` required):
  - `node --check scripts/ci/select-affected-tests.mjs`
  - `node --check scripts/ci/select-affected-tests.test.mjs`
  - `node --test scripts/ci/select-affected-tests.test.mjs` (17 tests covering value imports, `import type` stripping, mixed `{ type A, B }`, re-export chains, `vi.mock`/`vi.importActual` including object/nested generic type arguments, `@qwen-code/qwen-code-core/*` subpaths, `@/` aliases, direct test edits, shared helper edits, deleted test/source handling, root and nested `vitest.config.ts`/`tsconfig.json`/setup/transitive-setup/`__mocks__` fail-closed, unmapped `.json`/`.md` (`SKILL.md`, `QWEN.md`), cross-workspace basename non-suppression, `readdirSync` (including `contracts/`) fail-closed, content-referenced asset selection, generic-basename asset with a static importer fail-closed, `packages/core` direct/transitive SCC fail-closed, `--max-ratio` fallback, empty/malformed/truncated fail-closed, and CLI `--files`/stdin/`--base` modes).
- **Acceptance criteria**:
  - Zero external dependencies (Node 22 built-ins only).
  - Deterministic JSON output matching the documented schema.
  - Zero modifications to existing files in this standalone PR.
  - All 17 pure-Node tests pass (`17/17`, ~960 ms).

## Follow-Up Integration Roadmap

1. **Shadow mode in `ci.yml`**: Invoke `select-affected-tests.mjs` in `classify_pr` and log selected vs actual failing tests on PRs without skipping tests yet to confirm a 0% false-negative rate on live PR traffic.
2. **Active scoping in `run-unit-test-lanes.sh`**: When `mode === 'scoped'` and a workspace reports `mode === 'selected'`, pass its workspace-relative file list directly to `vitest run <files> --shard ...` (skipping the workspace entirely when `selectedCount === 0`), while continuing to run full suites on `push: main` and `merge_group`.
3. **Combine with Wave 2 `workspace-test-cache.mjs` (`#22422`)**: Skip unchanged workspaces from cache and apply reverse-import selection to mutated non-core workspaces.
