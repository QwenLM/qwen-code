# Implementation Plan: Hierarchical Workspace Instructions for Hosted Sessions

- **Design:** [English](../design/2026-12-23-hosted-hierarchical-instructions.md) | [简体中文](../design/2026-12-23-hosted-hierarchical-instructions.zh-CN.md)
- **Date:** 2026-12-23

## Scope

Implement upward hierarchical Workspace `QWEN.md` / `AGENTS.md` support for
Hosted Sessions while keeping the Hosted Harness, `managed-instructions/1`
protocol, and `workspaceInstructionsRef` contract unchanged.

## Steps

### 1. TypeScript Workspace File Worker (`packages/serve`)

- Edit `packages/serve/src/managed-workspace-files.ts`:
  - Keep `operation: 'instructions'` without `recursive: true` byte-identical
    to today.
  - Add `recursive: true` + optional `after` cursor support:
    - Bounded deterministic BFS walk from Workspace root (depth 32, 20,000
      entries, 8 s deadline, 64 candidates), skipping `.git`, `node_modules`,
      `.qwen-child-workspaces`, and `.qwen-managed-*`, without following
      symlinked directories.
    - Ancestor-scoped realpath deduplication (shallowest directory first,
      canonical file before symlink within the same directory) so root/ancestor
      symlink aliases preserve their broader scope and sibling symlinks stay
      independent without duplicating along any ancestor chain.
    - Page candidates after `after` within the 56 KiB reply budget, returning
      `{ protocolVersion: 1, files, next?, truncated }`.
- Expand `packages/serve/src/managed-workspace-files.test.ts` to cover
  recursive walk, skip lists, symlink handling, paging, truncation limits, and
  legacy non-recursive preservation.

### 2. Schema Migration (`packages/managed-agent-server/persistence`)

- Add `persistence/src/main/resources/db/managed-schema/V11__compat_workspace_instruction_files.sql`
  adding nullable `instructions_files MEDIUMTEXT` to `ma_workspace`.
- Update schema version assertions in `ManagedSchemaConfigurationTest`,
  `ManagedLocalH2MigrationTest`, and `ManagedSchemaMySqlIT`.

### 3. Instruction Validation, Selection, and Fair Truncation (`contracts`)

- Update `InstructionTexts.java`:
  - Add `MAX_FILES = 64`, `MAX_TOTAL_BYTES = 512 * 1024`, and `InstructionSet`.
  - Allow normalized workspace-relative paths ending in `QWEN.md` or
    `AGENTS.md` (excluding `.git`, `node_modules`, `.qwen-child-workspaces`,
    `.qwen-managed-*`).
  - Provide `normalizeStrict` (operator/materialization), `normalizeImported`
    (lenient per-file skip on refused content), canonical
    `toStorageJson(revision, set)` / `fromStorageJson(raw, expectedRevision)`
    via explicit wire maps (ignoring stale revisions written by older builds),
    and `assembleForDirectory` with CLI file-name-major root-to-CWD order and
    monotonic code-point-safe binary-search fair truncation to 64 KiB.

### 4. Storage, Paged Import, Materialization, and Session Pinning (`persistence` & `server`)

- Update `WorkspaceFileStore.instructionFiles` to return
  `InstructionTexts.InstructionSet` via paged `recursive: true` requests
  (bounded by 12 calls, 30 s total, 512 KiB collected text, graceful fallback
  for older workers without `next`).
- Update `ManagedInstructionStore`:
  - Extend `WorkspaceInstructions` with `@JsonInclude(NON_NULL)` `files` and
    `filesTruncated` (preserving a 3-arg compatibility constructor).
  - Read/write `instructions_files` atomically alongside `instructions_text`
    (root assembly for `IMPORTED`, `NULL` for `API`).
  - Add `workspaceTextForSession(tenant, workspaceId, logicalDirectory)` with
    fast path for `.` or null `files`.
- Update `JdbcManagedSessionInstructions.resolve` to read `cwd_relative`, map
  Session worktree paths via `ma_session_worktree.plan_json`
  (`repositoryRelative` + suffix after `worktreeRoot`), and preserve parent
  inheritance for child Sessions.
- Update `ExternalWorkspaceMaterializationStore`,
  `ExternalStorageRegistrationController`, and `InstructionOperatorController`
  to accept nested `instructionFiles`, order-insensitive idempotency digest,
  and 640 KiB closed request body limit for workspace sync/materialization
  (keeping 160 KiB for `/default-user-instructions`).

### 5. OpenAPI, Docs, and Verification

- Update `managed-agent-public-api.openapi.json` (note that
  `generate-managed-agent-api.mjs` exports only `WebShell`-tagged operations
  and `getSessionHookCatalog`, so no generated Web Shell file changes).
- Update `packages/managed-agent-server/README.md` Workspace instructions docs.
- Add unit, API contract, and MySQL IT coverage:
  - `InstructionTextsTest` (new), `ManagedInstructionStoreTest` &
    `ManagedInstructionStoreMySqlIT`, `JdbcManagedSessionInstructionsTest` &
    `JdbcManagedSessionInstructionsMySqlIT`, `WorkspaceFileStoreTest`,
    `ExternalWorkspaceMaterializationTest`, `ManagedAgentApiContractTest`,
    `ManagedSchemaConfigurationTest`, `ManagedLocalH2MigrationTest`,
    `ManagedSchemaMySqlIT`, `ModuleArchitectureTest`, `ClassSizeRatchetTest`.
- Run TS tests (`managed-workspace-files.test.ts`), root `npm run build && npm run typecheck`,
  `npm run test:scripts:unit`, Java Checkstyle (both executions), SpotBugs,
  focused Surefire tests, and real MySQL 8.4 ITs.
