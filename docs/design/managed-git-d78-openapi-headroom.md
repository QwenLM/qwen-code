# D78: Managed Git OpenAPI Headroom & 80-Column Layout Guard

[English](managed-git-d78-openapi-headroom.md) | [简体中文](managed-git-d78-openapi-headroom.zh-CN.md)

## Status

Implemented (ready for CI and Java contract suite verification).

## Background & Problem

`packages/managed-agent-server/contracts/src/main/resources/openapi/managed-agent-public-api.openapi.json` must stay strictly below **1 MiB (`1,048,576` UTF-8 bytes; max `1,048,575` bytes)** because the scheduled open-PR contract uniqueness check (`scripts/check-contract-open-prs.js`) reads PR head documents through GitHub's Contents API, which omits inline content above 1 MiB, and `ManagedAgentApiContractTest.openApiDocumentFitsGitHubInlineContentLimit` enforces `length < 1_048_576`.

At `main@bcaf798656d3` (`info.version: 1.199.0`), the contract stands at **`1,036,601` bytes** — leaving only **`11,974` bytes** of headroom below `1,048,575` bytes:

1. **`WebShellWorkspaceGitMutateRequest` still duplicates its 10-way flat `oneOf` matrix** (5 operation groups × 2 locators: `sessionId` vs `workspaceId + cwdRelative`), repeating `requestId`, `target`, `expectedHead`, locator constraints, and every operation payload twice. Meanwhile, the neighboring `WebShellWorkspaceGitReadRequest` in the same document already uses Draft 2020-12 `allOf` + `unevaluatedProperties: false`.
2. **No automated regression guard protects the 80-column compaction**: Prettier preserves existing line breaks in JSON objects, so an editor or hand edit that expands short `<=80`-column objects still passes `prettier --check` while silently burning headroom.

## Goals & Non-Goals

### Goals

- Factor `WebShellWorkspaceGitMutateRequest` using `allOf` + `unevaluatedProperties: false` with validation semantics equivalent on the server's Draft 2020-12 validator (see Known Limitations for the one library that disagrees), reclaiming **~9+ KiB** of headroom (target below `~1,027 KiB`, headroom `~21+ KiB`).
- Advance `info.version` from `1.199.0` to `1.199.1` and regenerate `packages/web-shell/client/components/managed/generated/managed-agent-api.ts`, verifying full type compatibility across all Web Shell consumers.
- Add a deterministic 80-column lossless compaction + Prettier regression guard script and unit tests, wired into `scripts/lint.js` without modifying `.github/workflows/*.yml` or breaking existing workflow meta-tests.

### Non-Goals

- Adding new routes, operations, or runtime behavior (D75 remote sync remains a separate change).
- Refactoring other OpenAPI schemas beyond `WebShellWorkspaceGitMutateRequest`.
- Introducing a hard byte-size ratchet below `1,048,575` bytes.

## Design

### 1. `WebShellWorkspaceGitMutateRequest` Factorization

`WebShellWorkspaceGitMutateRequest` is factored to match `WebShellWorkspaceGitReadRequest`'s Draft 2020-12 pattern:

- **Top-level schema**:
  - `"type": "object"`
  - `"unevaluatedProperties": false`
  - `"required": ["requestId", "target", "expectedHead"]`
  - `"properties"`: identical `requestId`, `target`, and `expectedHead` schemas (patterns unchanged verbatim).
- **`allOf[0]` (locator `oneOf`)**:
  - Branch 0: `required: ["sessionId"]`, exact `sessionId` pattern.
  - Branch 1: `required: ["workspaceId", "cwdRelative"]`, exact `workspaceId` pattern and `cwdRelative` length/description.
- **`allOf[1]` (operation `oneOf`, 5 mutually exclusive groups)**:
  - `stage` / `unstage`: `operation`, `previewId`, `files` (preserving `minItems: 1`, `maxItems: 256`, item `additionalProperties: false`, `path` code-point bounds/description, and `version` pattern).
  - `commit`: `operation`, `previewId`, `identity` (`$ref` to `WebShellWorkspaceGitIdentity`), `message` (preserving code-point bounds/description).
  - `createBranch` / `switchBranch`: `operation`, `refsVersion`, `name` (exact branch regex).
  - `removeRemote`: `operation`, `refsVersion`, `name` (exact remote regex).
  - `addRemote` / `setRemote`: `operation`, `refsVersion`, `name` (exact remote regex), `url` (exact GitHub HTTPS regex).

#### Draft 2020-12 Semantic Equivalence

- **Shared fields**: `requestId`, `target`, and `expectedHead` were unconditionally required with identical definitions across all 10 prior branches and do not collide with any locator or operation property name.
- **Locator exclusivity**: supplying both `sessionId` and `workspaceId + cwdRelative` satisfies both `allOf[0].oneOf` branches and fails `oneOf`. Supplying `sessionId` with only `workspaceId` or only `cwdRelative` satisfies only branch 0; under Draft 2020-12, failed `oneOf` branches drop their annotations, so the stray field remains unevaluated and is rejected by top-level `unevaluatedProperties: false`.
- **Operation exclusivity & cross-operation field rejection**: the 5 `operation` enums are pairwise disjoint, so at most one branch in `allOf[1].oneOf` succeeds. Any field belonging to another operation or any unknown property remains unevaluated and is rejected by top-level `unevaluatedProperties: false`.
- **Server-side introspection**: `OpenApiContract.java` uses `com.networknt.schema` with `Dialects.getDraft202012()` (already exercising `allOf` + `unevaluatedProperties: false` on `WebShellWorkspaceGitReadRequest`), and `OpenApiContract.collectProperties` recursively traverses `properties`, `allOf`, `oneOf`, and `$ref`.

#### Measured Space Recovery

| Metric                               | Before (`1.199.0`) | After (`1.199.1`) |          Delta |
| ------------------------------------ | -----------------: | ----------------: | -------------: |
| UTF-8 bytes                          |        `1,036,601` |       `1,026,946` | **`-9,655 B`** |
| Headroom to `1,048,575` ceiling      |           `11,974` |          `21,629` | **`+9,655 B`** |
| OpenAPI paths / operations / schemas |  `239 / 265 / 480` | `239 / 265 / 480` |            `0` |

### 2. Generated TypeScript & Web Shell Consumer Compatibility

Regenerating `packages/web-shell/client/components/managed/generated/managed-agent-api.ts` via `packages/web-shell/scripts/generate-managed-agent-api.mjs` changes only `components["schemas"]["WebShellWorkspaceGitMutateRequest"]` (from a 120-line 10-member flat union to a 48-line intersection of the common guard fields, the 2-way locator union, and the 5-way operation union, matching `WebShellWorkspaceGitReadRequest`'s generated structure).

Consumer audit across `packages/web-shell`:

- No hand-written source file or test in `packages/web-shell` directly indexes `components["schemas"]["WebShellWorkspaceGitMutateRequest"]` or `operations["webShellWorkspaceGitMutate"]`; only `generated/managed-agent-api.ts` defines them and `managed-agent-api.test.ts` asserts generator parity.
- All `workspaces/git/mutate` runtime call sites (`client/components/managed/git/index/CommitChanges.tsx`, `client/components/managed/git/refs/BranchesRemotes.tsx`, `managed-workspace-git.ts`, `java-managed-agent-client.ts`, `ManagedWorkspaceGitDialog.tsx`, `use-managed-git-dialog.tsx`, `java-managed-agent-provider.ts`, `managed-agent-provider.ts`, plus their tests) use the hand-written `Exclude<ControlRequest, Preview>` type (`Locator & (Guard & Change)`).
- Programmatic TypeScript strict-mode verification confirms **bidirectional assignability** across `OldMutate ↔ NewMutate ↔ WebShell Exclude<ControlRequest, Preview>` as well as exhaustive `switch (req.operation)` type narrowing with zero diagnostics.

### 3. Deterministic 80-Column Layout Regression Guard

#### Compaction Rule & Baseline Reconciliation

Empirical inspection of `main@bcaf798656d3` (`1.199.0`) shows that after `#23510`, the contract already sits at a **0-byte fixed point** under recursive 80-column compaction + Prettier (`1,036,601` bytes, including `3,608` single-line scalar objects and `506` single-line nested short objects such as `{ "schema": { "type": "string" } }` and `{ "type": "string", "enum": [...] }`). Re-expanding those `506` nested objects under the earlier scalar-only rule in `docs/design/managed-openapi-layout.md` would inflate the file by `+17,216 B` to `1,053,817 B` (breaking the 1 MiB ceiling).

Accordingly, `scripts/check-contract-layout.js` codifies the live repository fixed point:

1. `formatCompactOpenApiJson(value, { printWidth = 80, tabWidth = 2 })` (zero external dependencies) recursively renders any JSON object or array onto a single line whenever `indent + keyPrefix + singleLine + trailingComma <= printWidth`, keeping empty containers as `{}` / `[]` and expanding wider containers across lines.
2. `formatContractDocument(rawText, options)` pipes the compacted text through repository `prettier.format(..., { parser: 'json' })`. The column budget is the guard's own constant, not whatever Prettier resolves for the path: a `.prettierrc` dropped next to the contract (or anywhere above it) that changes `printWidth`/`tabWidth` is reported as an error instead of being followed, because following it would hand back the headroom this guard exists to protect.
3. `checkContractLayout(filePath)` compares the file's exact UTF-8 bytes against the canonical output and reports byte delta and the first differing line on drift. Because `JSON.parse` deduplicates repeated keys, duplicate keys also fail comparison.

The comparison is over the document's _canonical_ form, not only its layout: the text is re-serialised from the parsed value, so integer-like keys enumerate first, `\uXXXX` escapes are re-encoded, and numeric literals are normalised. A file whose only difference is key order is therefore rejected with an unchanged byte count, and the message names that cause.

#### Gate Wiring & Unit Tests

- **Wired into `scripts/lint.js` (`lanes.prettier`)**:
  - Why `scripts/lint.js` instead of `scripts/check-contract-version.js`:
    - `check-contract-version.js` runs in CI _before_ `Install dependencies` (no `prettier`), skips `push` events, and is exercised by `scripts/tests/check-contract-version.test.js` and `scripts/tests/sdk-java-workflow.test.js` using uncompacted synthetic JSON fixtures.
    - `scripts/lint.js --prettier` always runs after Prettier is provisioned, covers both PR incremental diffs touching `CONTRACT_DOCUMENT` and full scans on `main`, requires **no `.github/workflows/*.yml` edits**, preserves `lint.js` import purity, and leaves `runPrettier()` verbatim so all existing `lint.test.js` and `lint-scope.test.js` assertions remain green.
  - Scope discipline: in incremental mode, the guard runs only when `CONTRACT_DOCUMENT` is in `scope.prettier`; in full mode, it runs only when `CONTRACT_DOCUMENT` exists in `process.cwd()` (so synthetic temp repos in `lint-scope.test.js` are unaffected).
- **Tests**:
  - `scripts/tests/check-contract-layout.test.mjs` (`node:test` + `node:assert/strict`) validates 80-column boundary rendering, 0-byte fixed point on the real contract, negative liveness against Prettier-accepted expanded objects (both synthetic and a mutated copy of the real contract), invalid JSON / duplicate keys, import purity of both `check-contract-layout.js` and `lint.js`, and end-to-end `scripts/lint.js --prettier` enforcement in incremental and full modes.
  - `scripts/tests/check-contract-layout.test.js` is a thin Vitest bridge (`/^check-contract-/` matches `select-scripts-tests.mjs` CI-meta rules) so `npm run test:scripts` automatically executes the `node:test` suite in CI without touching workflow files.

### Known Limitations (Accepted)

- Replacing the tracked contract file with a symlink drops it out of the incremental `prettier` scope, so the PR lane skips the guard. The full run after merge and the Java contract gate both follow the symlink and fail, so the bypass cannot survive merge; closing it would mean copying the contract path into the dependency-free gate entry.
- The width test counts UTF-16 code units while Prettier measures display width. Decomposed Unicode in a description can therefore be rejected although Prettier accepts it, and East Asian wide text can stay un-compacted. The live contract is ASCII plus em dashes.
- `JSON.parse` enumerates integer-like keys first, so an object mixing `"200"` with `"default"` is rejected with an equal byte count; the failure message names that cause.
- A BOM, and nesting deep enough to overflow the stack, are reported rather than formatted. Neither is reachable at the live document's depth.
- AJV 8.20.0 accepts the `12` `Object.prototype` names (`constructor`, `toString`, … `__proto__`) as extra top-level properties where the previous per-branch `additionalProperties: false` rejected them: its `unevaluatedProperties` reads the prototype chain. The server's validator rejects them in both forms and the server compares key sets exactly, so no request becomes acceptable; `main`'s `WebShellWorkspaceGitReadRequest`, which already uses this composition, behaves the same way under AJV today. Closing it would mean a `propertyNames` workaround that makes this schema stricter than its sibling to compensate for one library.

## Acceptance Criteria & Verification Boundary

### Verified Locally (Lightweight Node Only)

- Strict recursive JSON duplicate-key scan: `9,728` objects, `0` duplicate keys.
- `node scripts/check-contract-version.js` (`1.199.0` → `1.199.1`): pass.
- Path & surface invariance: `239` paths / `265` operations identical to `HEAD`, `managed-surface.txt` unchanged (`0` drift), all other `479` schemas deep-equal to `HEAD`.
- Equivalence matrix, `129` cases (`25` valid across all 8 operations × 2 locators plus boundary maxima, `92` invalid covering dual/partial locators, missing required fields, cross-operation field mixing, unknown properties, regex and code-point limits, and `12` `Object.prototype` names): measured on the server's own validator — `networknt` 2.0.0, Draft 2020-12, loaded from `classpath:` and parsed with the production `FAIL_ON_READING_DUP_TREE_KEY` — the two forms produce **0** disagreements. AJV 8.20.0 disagrees on exactly the `12` prototype names (it accepts them, the server rejects them), because its `unevaluatedProperties` consults the prototype chain.
- `@redocly/openapi-core`: `248` diagnostics before and after (`0` new diagnostics).
- TypeScript strict programmatic check: `0` diagnostics; `OldMutate ↔ NewMutate ↔ WebShell ControlRequest` bidirectionally assignable.
- `node scripts/check-contract-layout.js` (`1,026,946` bytes, `0`-byte diff) and `node --test scripts/tests/check-contract-layout.test.mjs` (`11/11` pass).
- Prettier default and `--experimental-cli` dual-mode `--check`: `0` warnings across all modified/added files.
- Dep-free CI meta-tests (`select-scripts-tests.test.mjs`, `classify-profile.test.mjs`, `pr-test-scope.test.mjs`): `59/59` pass, and `--ci-meta-for-files` selects `scripts/tests/check-contract-layout.test.js`.

### Deferred to CI / Post-Window Verification (Not Run Locally)

Local execution deliberately avoided Java/Maven, Vitest, `npm run build`, Docker, and VMs due to concurrent host runs:

- Java contract & verification suites (`ManagedAgentApiContractTest` — `gitCommandSchemasRequireUnambiguousLocatorsAndPreconditions` pins the _inspect_ double-locator rejection and, for mutate, only the missing-`refsVersion` and branch-name rules, so mutate's locator exclusivity and cross-operation extras rest on the matrix above rather than on that suite; `openApiDocumentFitsGitHubInlineContentLimit`; plus `ManagedSurfaceCaptureTest` and the `networknt` Draft 2020-12 runtime checks).
- Vitest runs of `scripts/tests/check-contract-layout.test.js`, `scripts/tests/lint.test.js`, `scripts/tests/lint-scope.test.js`, `scripts/tests/check-contract-version.test.js`, and `packages/web-shell/client/components/managed/managed-agent-api.test.ts`.
- Full repository `npm run build`, `npm run typecheck`, and `npm run lint`.
