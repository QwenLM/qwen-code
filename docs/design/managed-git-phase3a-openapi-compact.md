# Managed Git Phase 3A: Lossless OpenAPI Contract Compaction

[English](managed-git-phase3a-openapi-compact.md) | [简体中文](managed-git-phase3a-openapi-compact.zh-CN.md)

## Status

Implemented locally on `feat/managed-git-phase3a-openapi-compact`, now merged with `main` at `afa651fc86161dc25623b3f15c1ae5e01f625430`; static Node/JSON/Prettier/AJV/Redocly/`openapi-typescript` checks completed against that base, and the Java contract, surface-admission and Web Shell generated-API suites pass locally and in CI.

## Context and Problem

`ManagedAgentApiContractTest.openApiDocumentFitsGitHubInlineContentLimit` enforces that `packages/managed-agent-server/contracts/src/main/resources/openapi/managed-agent-public-api.openapi.json` stays strictly below 1 MiB (`< 1,048,576` bytes, maximum valid size `1,048,575` bytes). The ceiling exists so the document stays readable through the GitHub Contents API without requesting a raw media type: above 1 MiB the default representation stops returning the body inline (the object media type answers an empty `content` with `encoding: none`). `scripts/check-contract-open-prs.js` requests the raw media type explicitly, so it is not truncated at either size; the Java test, not that script, is the hard gate.

At `main` `afa651fc86161dc25623b3f15c1ae5e01f625430` (`info.version` `1.198.0`), the document is `1,027,561` bytes — leaving only `21,014` bytes below the `1,048,575`-byte ceiling (`21,015` bytes strictly below 1 MiB). Upcoming Phase 3B/3C/3D/3E Managed Git remote synchronization (`fetch`, `ffUpdate`, authenticated `fetch`, controlled `push`) and the follow-up `switchBranch` rework (the operation already exists in `WebShellWorkspaceGitMutateRequest`) need reliable headroom without relaxing any contract semantics.

### Structural Audit of Workspace Git Request Schemas

Inspecting the Workspace Git schemas at `1.198.0` highlights the layout gap between `WebShellWorkspaceGitMutateRequest` and `WebShellWorkspaceGitReadRequest`:

- `WebShellWorkspaceGitMutateRequest` is the largest of the 450 component schemas: 527 lines in the file, and `14,854` bytes when the schema is serialized on its own with two-space indentation. It expands 5 mutation groups across 2 locators (`sessionId` vs `{workspaceId, cwdRelative}`) into 10 flattened `oneOf` branches, repeating `requestId`, `target`, `expectedHead`, locator patterns, and the `cwdRelative` description across branches.
- Adjacent `WebShellWorkspaceGitInspectRequest` (4 `oneOf` branches; only `preview`/`refs` splits by locator) and `WebShellWorkspaceGitCloneResponse` (2 `oneOf` branches) carry some duplication.
- `WebShellWorkspaceGitReadRequest` (84 lines) already uses JSON Schema Draft 2020-12 `allOf` + `unevaluatedProperties: false` to factor locator selection orthogonally from operation selection.

## Goals and Scope Boundaries

- **Goal**: Reclaim at least 8–12 KiB of headroom below `1,048,575` bytes with zero semantic change to request/response validation, preserving all 228 paths, 253 operations, 450 schemas, descriptions, and references.
- **Invariants**:
  1. **Validation semantic equivalence**: Identical accepted/rejected payload sets across OpenAPI 3.1 / JSON Schema Draft 2020-12 (`com.networknt.schema`, AJV Draft 2020-12, and Redocly), with no relaxed patterns, bounds, or `additionalProperties`/`unevaluatedProperties` checks.
  2. **Web Shell generated TypeScript stability**: Prefer lossless compaction that keeps `packages/web-shell/client/components/managed/generated/managed-agent-api.ts` byte-for-byte identical when structural schema rewrites would alter generated TypeScript output.
  3. **Strict contract versioning and integrity**: Advance `info.version` from `1.198.0` to `1.198.1`, keep zero duplicate JSON keys, preserve all 228 paths, and keep size strictly `< 1,048,576` bytes.
  4. **Zero surface/parity drift**: Do not add, remove, or rename any HTTP path or method; keep `SurfaceRegistry` and `verification/src/test/resources/capability-parity/managed-surface.txt` unchanged.
- **Out of scope**: Adding Phase 3B/3C/3D/3E endpoints or operations, modifying Java server code, changing `scripts/check-contract-open-prs.js` to Git Blobs API, or splitting the OpenAPI document.

## Option Comparison and Decision

Four compaction strategies were measured empirically against `main`'s `1.198.0` (`1,027,561` bytes) using repository Prettier `3.6.1`, `openapi-typescript` `7.13.0` (`packages/web-shell/scripts/generate-managed-agent-api.mjs`), `@redocly/openapi-core` `1.34.20`, and AJV Draft 2020-12 (`ajv` `8.20.0` + `ajv-formats` `3.0.1`). Options 1, 3 and 4 re-emit the whole document from the parsed tree under one fold predicate and then run Prettier, so their sizes depend only on the tree and the predicate: Option 1 folds only objects whose values are all scalars, Option 3 also allows scalar arrays as values, and Option 4 folds any node whose single-line form fits 80 columns. Option 2 was measured differently — the factored schema is spliced into the baseline text and Prettier runs over the result — because factoring changes the tree rather than its spacing.

| Option                                                                                      |  Resulting Size |    Reclaimed | Headroom (`<= 1,048,575` B) | Parsed AST & Token Stream (excl. `info.version`)                                              | `managed-agent-api.ts` Impact                                                                                                    | Decision                         |
| ------------------------------------------------------------------------------------------- | --------------: | -----------: | --------------------------: | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| Baseline (`1.198.0`)                                                                        |     1,027,561 B |          0 B |                    21,014 B | Baseline                                                                                      | Baseline (`472,074` B)                                                                                                           | —                                |
| 1. Strict D27 (scalar-only objects `<= 80` cols + Prettier)                                 |     1,023,791 B |      3,770 B |                    24,784 B | Identical                                                                                     | Byte-for-byte identical                                                                                                          | Rejected (below 8–12 KiB target) |
| 2. Factor `WebShellWorkspaceGitMutateRequest` with `allOf` + `unevaluatedProperties: false` |     1,016,420 B |     11,141 B |                    32,155 B | Structurally altered (Draft 2020-12 equivalent on the AJV vectors, 0 new Redocly diagnostics) | **Changed** (10-arm flat union becomes `(locator) & { common } & (opUnion)`, requiring regeneration + `packages/web-shell` edit) | Deferred to Phase 3C             |
| 3. Leaf-only extended D27 (scalar + scalar-array objects `<= 80` cols + Prettier)           |     1,011,201 B |     16,360 B |                    37,374 B | Identical                                                                                     | Byte-for-byte identical                                                                                                          | Viable, superseded by Option 4   |
| **4. Exhaustive 80-column lossless layout folding + Prettier (Selected)**                   | **1,006,393 B** | **21,168 B** |                **42,182 B** | **Identical across all 96,609 raw JSON tokens**                                               | **Byte-for-byte identical (`472,074` B)**                                                                                        | **Selected**                     |

### Rationale for Selecting Option 4

1. **Empirical `openapi-typescript` impact of Option 2**: Running `openapi-typescript` `7.13.0` with `webShellContract()` proves that factoring `WebShellWorkspaceGitMutateRequest` into `allOf` + `unevaluatedProperties: false` changes the generated `WebShellWorkspaceGitMutateRequest` type in `packages/web-shell/client/components/managed/generated/managed-agent-api.ts` from a 10-branch union to an intersection-of-unions (`({ sessionId: string } | { workspaceId: string; cwdRelative: string }) & { requestId: string; target: string; expectedHead: string } & (...)`, matching `WebShellWorkspaceGitReadRequest`). Because `packages/web-shell/client/components/managed/managed-agent-api.test.ts` asserts exact string equality with `renderManagedAgentApi()`, Option 2 requires regenerating and committing `managed-agent-api.ts` in `packages/web-shell/`.
2. **Higher headroom with strictly stronger guarantees**: Option 4 generalizes D27 ([managed-openapi-layout.md](managed-openapi-layout.md)) from scalar-only leaf objects to any JSON object or array whose single-line rendering (including indentation, property key prefix, and trailing comma) fits within 80 columns, followed by repository Prettier formatting (`.prettierrc.json`, `printWidth: 80`). It reclaims **`21,168` bytes (`20.67` KiB)** — 1.90× the `allOf` rewrite alone (`11,141` B) and well above the 8–12 KiB target — while preserving every description, `$ref`, schema combinator, parsed value, raw JSON token, and generated TypeScript byte.
3. **Prettier stability**: Repository Prettier preserves single-line JSON objects and arrays that fit within 80 columns. Both `prettier --check` and `prettier --experimental-cli --check` pass on the compacted document without re-expanding folded entries.

### Preserved Layout Rule

Any JSON object or array in `managed-agent-public-api.openapi.json` whose single-line form (including indentation, key prefix, and trailing comma) fits within 80 columns is kept on one line, then formatted with repository Prettier. Larger structures remain expanded. No automated check enforces both directions at once: Prettier does expand a line that exceeds 80 columns (and re-inlines a short array), but it preserves an expanded short object exactly as written. Re-expanding short objects is therefore what silently leaks headroom, and only the 1 MiB gate would catch it. Future edits should keep short leaves folded; adding a fold checker is listed under follow-up work.

## Risks, Trade-offs, and Constraints

- **Diff breadth vs. merge conflicts**: Folding runs across `paths` (`-2,282` B), the top-level `security` array (`-38` B), and `components` (`-18,848` B), reducing the file from `25,417` lines to `23,843` lines by `wc -l` (`-1,574` lines; `split("\n").length` reports one more on each side because of the trailing newline). Concurrent PRs modifying the contract may encounter whitespace merge conflicts; because the rule is mechanical and lossless, re-applying the 80-column fold plus Prettier after merging resolves them deterministically. This slice itself had to be re-folded after `main` advanced to `1.198.0`.
- **Pre-existing Redocly diagnostics**: Under `@redocly/openapi-core` `1.34.20` with the `minimal` preset, the baseline already reports the three OpenAPI 3.0 style `nullable` diagnostics (`UserMessage.turnId`, `RuntimeDrainReceipt.executionMode`, `RuntimeDrainReceipt.stopScope`). The absolute error/warning split depends on how the rule set is loaded, so this slice only claims the reproducible part: `1.198.1` yields the **identical diagnostic set** as `1.198.0`, with nothing added or removed. Because Phase 3A is strictly zero-semantic-change, those pre-existing entries are intentionally left untouched.
- **Long-term 1 MiB ceiling**: `42,182` bytes of headroom comfortably covers Phase 3B–3E and near-term contract work, but does not remove the 1 MiB ceiling itself.

## Verification Plan and Current Evidence

### Completed Local Static Verification (Node / JSON / Prettier / AJV / Redocly)

All local static checks ran against `origin/main` `afa651fc86161dc25623b3f15c1ae5e01f625430` (`1.198.0`) and the merged, compacted contract (`1.198.1`):

1. **Strict JSON & duplicate-key check**: Custom recursive-descent parser confirmed valid JSON and 0 duplicate object keys in both `1.198.0` and `1.198.1`.
2. **Size & headroom**: `1,027,561` B → `1,006,393` B; net reclaimed `21,168` B (`20.67` KiB); strictly `< 1,048,576` B (`42,182` B below the `1,048,575` B ceiling).
3. **Contract version gate**: `node scripts/check-contract-version.js` passed (`1.198.1` advances past `1.198.0`).
4. **AST & raw token identity**: Restoring `info.version` to `1.198.0` in memory yielded exact deep AST equality and exact raw token-stream equality across all `96,609` JSON tokens (only token diff: `"1.198.0"` → `"1.198.1"`).
5. **Path, operation, schema & surface parity**: All `228` paths, `253` HTTP operations, `450` schemas, and all `253` public/webshell entries in `packages/managed-agent-server/verification/src/test/resources/capability-parity/managed-surface.txt` matched with 0 drift.
6. **Repository formatting**: Both `prettier --check` and `prettier --experimental-cli --check` (Prettier `3.6.1` with `.prettierrc.json`) passed on the contract document and design docs.
7. **Web Shell generated TypeScript check**: Running `openapi-typescript` `7.13.0` through the `webShellContract()` filter from `packages/web-shell/scripts/generate-managed-agent-api.mjs` produced output byte-for-byte identical to committed `packages/web-shell/client/components/managed/generated/managed-agent-api.ts` (`472,074` B), including the `filePreviewSupported` field that `main` added to `WebShellWorkspaceContext`.
8. **Redocly OpenAPI 3.1 lint**: `@redocly/openapi-core` `1.34.20` with the `minimal` preset produced the identical diagnostic set as baseline, including the same three pre-existing `nullable` diagnostics at `UserMessage.turnId`, `RuntimeDrainReceipt.executionMode`, and `RuntimeDrainReceipt.stopScope`; no diagnostic was added or removed. The absolute error/warning split is rule-loading dependent and is therefore not asserted.
9. **AJV Draft 2020-12 semantic matrix**: `68/68` valid and invalid vectors covering all 8 `WebShellWorkspaceGitMutateRequest` operations (`stage`, `unstage`, `commit`, `createBranch`, `switchBranch`, `removeRemote`, `addRemote`, `setRemote`) across both locators (`sessionId` and `{workspaceId, cwdRelative}`), boundary cases (1024 code points, maxItems=257 rejection, invalid branch/remote/URL patterns, missing/conflicting locators, cross-operation field leakage, unknown fields), plus `Read`/`Inspect`/`Clone` requests matched identically across `1.198.0` and `1.198.1`.

### Pending Verification (Not Run Locally in This Slice)

### Java Contract Suites (Run Locally in an Isolated Maven Repository)

The shared local Maven repository held a stale `qwencode-sdk` artifact that predates `LoadHarnessSession.withSameWorkspaceWorktreeDelegation`, so the suite was run against a copy-on-write clone of that repository with the current SDK installed into it; the shared repository was not modified.

- `ManagedAgentApiContractTest`: 36 tests, 0 failures, 0 errors (includes `openApiDocumentFitsGitHubInlineContentLimit`).
- `SurfaceAdmissionAcceptanceTest`: 720 tests, 0 failures, 0 errors.
- `SurfaceRegistryGateTest`: 6 tests, 0 failures, 0 errors.
- `packages/web-shell/client/components/managed/managed-agent-api.test.ts`: 2 tests passed under workspace `vitest`.
- Repository `Lint & Static` and `Build unit-test tree` passed on the PR head in CI.

### Not Yet Covered

- `ManagedSurfaceCaptureTest` was not re-run locally in this slice; `managed-surface.txt` is byte-identical to `main`, so the capture would compare equal by construction, and CI's managed tier owns the authoritative run.

## Acceptance Criteria

- `managed-agent-public-api.openapi.json` is strictly `< 1,048,576` bytes with at least 8–12 KiB reclaimed (achieved: `21,168` bytes reclaimed, final size `1,006,393` bytes).
- `info.version` advances cleanly from `1.198.0` to `1.198.1` with zero duplicate JSON keys and zero AST/token changes outside `info.version`.
- All 228 paths, 253 operations, `managed-surface.txt`, and `packages/web-shell/client/components/managed/generated/managed-agent-api.ts` remain unchanged.
- The Java contract and surface-admission suites and the Web Shell generated-API test pass (verified locally and in CI).

## Follow-up Work

- **Phase 3C (`ffUpdate`)**: When `WebShellWorkspaceGitMutateRequest` is functionally modified and `managed-agent-api.ts` is regenerated in the same PR, consider migrating `WebShellWorkspaceGitMutateRequest` to the Draft 2020-12 `allOf` + `unevaluatedProperties: false` layout (already validated in memory here against AJV Draft 2020-12 and Redocly) to reclaim an additional `9,565` bytes on top of Option 4 (down to `996,828` bytes) and prevent future mutate operations from duplicating across locators.
- **Long-term 1 MiB ceiling**: Track migrating `scripts/check-contract-open-prs.js` to the Git Blobs API or splitting Public/WebShell contracts as a separate infrastructure slice if total contract size again approaches 1 MiB.
- **Fold guard**: No CI check enforces the 80-column fold, so headroom can silently leak back through expanded short objects. A small checker that re-applies the fold and compares bytes would turn that into a failing check; it is deliberately out of scope here because this slice must remain zero-semantic-change.
