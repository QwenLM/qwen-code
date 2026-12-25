# Hierarchical Workspace instructions for Hosted Sessions

[English](2026-12-23-hosted-hierarchical-instructions.md) | [简体中文](2026-12-23-hosted-hierarchical-instructions.zh-CN.md)

- **Date:** 2026-12-23
- **Status:** Proposed
- **Extends:** [Hosted instructions from the Managed store](2026-12-10-hosted-managed-instructions.md), replacing its non-goal "instructions per working directory, hierarchical discovery" and its "one Workspace record, read at the root" decision
- **Related:** [Managed Workspace binding contract](2026-09-25-managed-workspace-binding-contract.md), [External Hosted Workspace](2026-10-25-external-hosted-workspace.md)

## 1. Problem statement

The local CLI and `qwen serve` load every `QWEN.md` and `AGENTS.md` from the
working directory up to the project root. A Session that works in
`packages/payments` therefore sees both the repository rules and the
payments rules.

A Hosted Session sees only the Workspace root. Its Workspace layer comes from
one record in `ma_workspace` (`instructions_revision`, `instructions_source`,
`instructions_text`). The one-time import reads only `QWEN.md` and
`AGENTS.md` at the Workspace root, and `JdbcManagedSessionInstructions.pin`
publishes that text whatever the Session's `cwd_relative`. A monorepo that
keeps module rules next to the module loses them in Managed Agent, and the
same repository behaves differently in the CLI and in a Hosted Session.

Three constraints shape the change:

- The import worker returns at most 64 KiB of stdout per call and runs for at
  most 15 s (`WorkspaceFileProcess`). The current `instructions` operation
  fits two root files into a 56 KiB reply. A whole-tree reply does not fit.
- `InstructionTexts.assemble` truncates only the tail. With more layers, the
  most specific files, which come last, would be cut first.
- The goals of the base design still hold: the Session's text is known before
  the first model request, it never changes inside the Session, and no turn
  path makes a Runtime round trip for it.

## 2. Goals and non-goals

Goals:

- A Hosted Session receives every `QWEN.md` and `AGENTS.md` on the path from
  the Workspace root to its logical working directory, in the CLI's order.
- One Workspace record, one revision, one source. `expectedRevision`, the
  operator lost-reply retry and the one-time import keep their current
  semantics.
- `LOCAL`, `SSH_LOCAL` and `EXTERNAL` Workspaces all support nested files.
- The Hosted Harness, the `managed-instructions/1` capability and the
  `workspaceInstructionsRef` contract do not change.
- A Workspace with only root files that fit within the 64 KiB context limit
  produces byte-identical text to today (when root files exceed the 56 KiB
  single-page worker cap or 64 KiB limit, paging and pin-time fair truncation
  preserve more of each file instead of truncating at the worker or dropping
  the tail).

Non-goals:

- Following live edits of repository files, as in the base design.
- Re-pinning when a Session changes its working directory.
- `@import`, `.qwen/rules`, `.qwen/QWEN.local.md`, and the `context.fileName`
  override.
- `.gitignore`-aware scanning.
- Web Shell UI and uploading a user's local files.

## 3. Proposed solution

### 3.1 Semantics and order

Each instruction file is identified by its normalized path relative to the
Workspace root, for example `QWEN.md` or `packages/payments/QWEN.md`. The
basename is `QWEN.md` or `AGENTS.md`.

For a Session whose logical working directory is `d`, the selected files are
those whose parent directory is `.` or an ancestor of `d`, including `d`
itself. The walk never goes above the Workspace root. The order matches the
CLI (`getMemoryFilePathsInternalForEachDir` loops over file names first, then
over directories from the root down):

1. every selected `QWEN.md`, from the root down to `d`;
2. every selected `AGENTS.md`, from the root down to `d`.

Example Workspace:

```text
QWEN.md
AGENTS.md
packages/payments/QWEN.md
packages/payments/refunds/AGENTS.md
packages/web/QWEN.md
```

A Session in `packages/payments/refunds` pins `QWEN.md`,
`packages/payments/QWEN.md`, `AGENTS.md` and
`packages/payments/refunds/AGENTS.md`, in that order. A Session in `.` pins
`QWEN.md` and `AGENTS.md`, exactly as today. `packages/web/QWEN.md` applies
only to Sessions in `packages/web` or below.

Each file keeps the current section shape. The label is its relative path,
so root files keep their current labels:

```text
--- Context from: packages/payments/QWEN.md ---
...
--- End of Context from: packages/payments/QWEN.md ---
```

### 3.2 Storage

Add one nullable column to `ma_workspace` through a new compatible incremental
migration, `V11__compat_workspace_instruction_files.sql`:

| Column               | Meaning                                                                                                                |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `instructions_files` | `MEDIUMTEXT` JSON `{"revision":1,"files":[{"name":"<path>","text":"..."}],"truncated":false}`; set only for `IMPORTED` |

Rules:

- The migration adds only the nullable column (no new `CHECK` constraint on
  existing columns), so it satisfies the `compat_` contract and older builds
  continue to start and read `instructions_text` without migrating.
- `ManagedInstructionStore` enforces that `instructions_files` is written only
  for `IMPORTED` records (tagged with the row's `instructions_revision`) and
  cleared to `NULL` on `API` writes. Rows written by an older build with
  `instructions_files = NULL`, or updated by an older build to a newer
  `instructions_revision` without updating `instructions_files` (rolling
  upgrade or rollback), fail the revision check and fall back cleanly to
  `instructions_text`.
- `files` is sorted by `name`, holds unique paths, at most 64 entries, each
  `text` at most 64 KiB of UTF-8 without NUL, and at most 512 KiB in total.
- `truncated` records that the import hit a scan or size limit (§3.3).
- For `IMPORTED` records, `instructions_text` stores the assembly for `d = .`.
  The public `text` field and the fast path for root Sessions keep working
  unchanged.
- For `API` records, `instructions_files` is `NULL`, and `instructions_text`
  applies to every working directory, as today.

Every write still replaces the whole record in one conditional `UPDATE` on
`instructions_revision`. `writeWorkspace` keeps its single-row compare and
set, and the lost-reply retry compares the stored record including
`instructions_files`.

### 3.3 Import from `LOCAL` and `SSH_LOCAL`

The worker's `instructions` operation gains two optional request fields:

```json
{
  "protocolVersion": 1,
  "operation": "instructions",
  "recursive": true,
  "after": "packages/a/QWEN.md"
}
```

Without `recursive`, the operation behaves exactly as today. With it, the
worker:

1. **Walks** the Workspace root with `fs.opendir`, in sorted order, without
   following symlinked directories. It skips `.git`, `node_modules`,
   `.qwen-child-workspaces`, and every name starting with `.qwen-managed-`,
   which includes Session worktrees. Limits: depth 32, 20,000 scanned
   entries, an 8 s deadline, and 64 candidates. Hitting a limit sets
   `truncated: true`.
2. **Reads** each candidate with the current `readInstructionFile` rules: the
   real path stays inside the root and does not pass through private segments
   (`.git`, `.qwen-child-workspaces`, `.qwen-managed-*`), only regular files,
   non-blocking open, at most 64 KiB with the current truncation note. Physical
   deduplication is ancestor-scoped (shallowest directory first, canonical file
   before symlink within the same directory): a candidate is skipped only if
   the same physical file was already emitted in the same directory or an
   ancestor directory. That preserves broader root/ancestor symlink scopes (for
   example `QWEN.md -> pkg/QWEN.md`) and independent sibling symlinks while
   avoiding duplicate injection along any Session's ancestor chain.
3. **Pages** the reply. It returns candidates after `after`, in path order,
   until the reply would exceed the current 56 KiB budget, and sets `next` to
   the last returned path when more remain. A file that alone does not fit an
   empty reply is cut with the current note.

Reply:

```json
{
  "protocolVersion": 1,
  "files": [{ "name": "packages/a/QWEN.md", "text": "..." }],
  "next": "packages/a/QWEN.md",
  "truncated": false
}
```

`WorkspaceFileStore.instructionFiles` holds the read permit for the whole
import and calls the operation until `next` is absent. It stops early, and
records `truncated: true`, after 12 calls, 30 s in total, or 512 KiB of
collected text. The base design's failure rules stay: a transient failure
records nothing and the next admission retries, and storage without file
access records an empty import once. A file whose text the store refuses, for
example one containing NUL, is skipped and logged instead of discarding the
whole import.

### 3.4 `EXTERNAL` materialization and operator sync

`instructionFiles` keeps its `{name, text}` shape in
`workspace:materialize-external` and in
`POST /internal/managed-workspaces/v1/workspaces/{workspaceId}/instructions`.
`name` now accepts a relative path:

- It must be the normal form under `WorkspaceRelativePath.normalize`, with
  basename `QWEN.md` or `AGENTS.md`.
- No segment may be `.git`, `node_modules`, `.qwen-child-workspaces`, or
  start with `.qwen-managed-`.
- Paths are unique, in any order. The server sorts them before it stores or
  digests them, so the materialization idempotency digest ignores order. New
  receipts hash the canonical file catalog JSON; on replay, a root-only request
  also accepts the pre-V11 assembled-text digest so durable pre-upgrade
  root-only receipts keep replaying while any nested or content drift still
  fails with `idempotency_conflict`.
- The §3.2 count and size limits apply, and a request over them is refused
  with `instructions_too_large`. The closed body limit grows from 160 KiB to
  640 KiB on `workspace:materialize-external` and operator workspace sync
  (while `/default-user-instructions` stays at 160 KiB).
- An empty list still records `''` with no files.

Existing callers that send `QWEN.md` and `AGENTS.md` stay valid. The base
design's rule that refused a wrong order is dropped, because order no longer
carries meaning.

### 3.5 API

No route is added or removed.

- `GET` on the public and operator Workspace instructions routes adds `files`
  (`[{name, text}]`) and `filesTruncated` for `IMPORTED` records with stored
  files. `text` remains the assembly for `.`.
- `POST` with `text` sets source `API` and clears `instructions_files`. It
  overrides every directory, as today.
- `POST` with `importFromWorkspace: true` runs the recursive import of §3.3.
- The OpenAPI contract and `WorkspaceInstructions` response model are updated
  in the same change.

### 3.6 Session pinning

`JdbcManagedSessionInstructions.resolve` reads `cwd_relative` with the
Session row and derives the logical working directory:

- A Session without a worktree uses `cwd_relative`.
- A Session with a Session worktree has `cwd_relative` under
  `.qwen-managed-worktrees/<id>`. The worktree mirrors the repository top, so
  the logical directory is the worktree plan's `repositoryRelative` joined
  with the remainder after `worktreeRoot`.
- A child Session still copies its parent's texts, whatever its own
  `cwd_relative`.

`ManagedInstructionStore.workspaceTextForSession` takes the logical
directory. For `d = .`, or a record without files, it returns
`instructions_text`, so root Sessions do not read the JSON. Otherwise it
selects files as in §3.1 and assembles them with fair truncation:

- When the selection exceeds 64 KiB, every file is capped at one shared
  length, found by binary search, and cut with the current note only when the
  truncated result is strictly shorter in UTF-8 bytes than the original file.
  That keeps total bytes monotonic in the cap, so shorter files near the cap
  stay whole and no layer loses all of its text to another.
- If the section labels alone do not fit, assembly falls back to the current
  tail truncation.

This fair truncation moves from the worker to `InstructionTexts`, so imports
and operator syncs follow one rule. Publication, first-pin-wins and the
64 KiB resource limit are unchanged.

### 3.7 Harness and diagnostics

Nothing changes. The Harness still receives one `workspaceInstructionsRef`
of at most 64 KiB, and context usage still reports one `Workspace
instructions` entry.

### 3.8 Compatibility and version skew

- `V11__compat_workspace_instruction_files.sql` is a `compat_` incremental
  migration: existing H2 and MySQL catalogs upgrade in place without resetting,
  and older builds that recognize `compat_` can still run against a V11 catalog
  while reading root `instructions_text`.
- The local worker ships with the server.
- An `SSH_LOCAL` node running an older worker ignores `recursive` and
  `after`. It returns root files under the same `name` field with no `next`,
  so the import degrades to today's root-only result.
- A newer worker behind an older server receives no `recursive` and behaves
  as today.

## 4. Design decisions and rationale

| Decision                                                                     | Rejected alternative                                    | Why                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------- | ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One record holds the Workspace's whole file set under one revision.          | One record per directory, imported lazily per ancestor. | Keeps `expectedRevision`, operator sync and the one-time import unchanged. `EXTERNAL` operators already hold the whole repository. Pinning is a database read. A revision never mixes old and new files. |
| A JSON column on `ma_workspace`.                                             | A child table of files.                                 | Writes stay one conditional single-row `UPDATE`. A child table needs delete-and-insert under a lock and orphan handling. The file count is bounded, so path selection in Java needs no index.            |
| A paged `instructions` operation with a `recursive` flag.                    | Raise the 64 KiB worker cap, or add new operations.     | The cap protects every file operation. A flag lets an older worker answer with root files; an unknown operation would fail every import against an older `SSH_LOCAL` node.                               |
| Keep `name` and let it carry a relative path.                                | Add a `path` field.                                     | Older workers and existing operator payloads stay valid with no shape change.                                                                                                                            |
| File-name-major order: all `QWEN.md`, then all `AGENTS.md`, each root first. | Directory-major order.                                  | Matches the CLI, so one repository yields the same order everywhere.                                                                                                                                     |
| Fair truncation at pin time.                                                 | Keep tail truncation.                                   | Tail truncation drops the most specific files first.                                                                                                                                                     |
| Stop at the Workspace root.                                                  | Stop at the Git root, as the CLI does.                  | The Workspace root is the tenant boundary. Files above it are not Workspace content.                                                                                                                     |
| Pin at Session creation; a cwd change keeps the pinned text.                 | Re-pin on cwd change.                                   | A stable system instruction keeps the provider prefix cache, and re-pinning would need new Harness protocol and recovery rules.                                                                          |
| Stop with `truncated: true` at the limits.                                   | Fail the import.                                        | A large monorepo still gets most of its rules, the limit is visible through `filesTruncated`, and operators can sync or set text.                                                                        |

## 5. Constraints, risks and mitigations

- **Import latency.** The first admission on `LOCAL` or `SSH_LOCAL` usually
  makes one worker call, as today. The worst case is bounded at 30 s instead
  of 15 s. Later admissions read the database only.
- **Large repositories.** Limits can truncate an import. `filesTruncated`
  reports it. The API `text` and operator sync remain the escape hatches.
- **Unwanted files.** Instruction files in vendored or generated directories,
  other than `node_modules`, are imported. They apply only to Sessions
  working in those directories.
- **Visibility.** Workspace readers can read every stored file through `GET`,
  as they can read `text` today.
- **Staleness.** Editing a nested file has no effect until re-import or sync,
  as for root files today. A Session that changes its working directory keeps
  its pinned text.
- **Symlinks.** Physical deduplication runs along the ancestor chain from
  shallowest directory down (preferring the canonical file within the same
  directory). A root or ancestor symlink (`QWEN.md -> pkg/QWEN.md`) keeps its
  broader scope and skips the deeper duplicate, independent sibling symlinks
  keep their respective scopes, and no Session receives the same physical file
  twice along its ancestor chain.
- **Size.** Storage per Workspace is bounded at 512 KiB of text. The pinned
  layer remains at most 64 KiB.

## 6. Validation plan and acceptance criteria

Java, MySQL IT included:

- `InstructionTexts`: path validation, uniqueness, count and size limits;
  selection and order for nested directories; monotonic fair truncation keeps
  short files (including files near the cap) whole and keeps every layer; a
  root-only selection within 64 KiB is byte-identical to today's assembly;
  storage JSON round-trips with revision binding.
- `ManagedInstructionStore`: the import stores files, root text and
  revision 1; concurrent admissions import once; a refused file is skipped
  while the rest are stored; `text` clears files; stale `instructions_files`
  from an older revision (V10/V11 rolling upgrade or rollback) falls back to
  `instructions_text`; operator sync with nested paths, stale revisions,
  split body limits (160 KiB vs 640 KiB), and lost-reply retries;
  `filesTruncated` round-trips.
- `JdbcManagedSessionInstructions`: a Session in `packages/a/b` pins the
  chain; worktree paths map to the logical directory; a child Session copies
  its parent; a Session in `.` pins today's text.
- `ExternalWorkspaceMaterializationTest`: nested `instructionFiles`, an
  order-insensitive digest, the new body limit, and refused paths.
- `WorkspaceFileStoreTest`: paging until `next` is absent, an older worker's
  reply, and the 12-call, 30 s and 512 KiB stops.
- API contract tests against the updated OpenAPI.

TypeScript (`managed-workspace-files.test.ts`):

- Requests without `recursive` keep today's results.
- The recursive walk skips the listed directories, does not follow
  symlinked directories, ignores links leaving the root, stores one physical
  file once, pages with `after` and `next` within 56 KiB, and reports
  `truncated` at each limit.

E2E:

- A `LOCAL` Workspace with `QWEN.md` and `packages/a/QWEN.md`: a Session in
  `packages/a` shows both in context usage on its first request; a Session
  in `.` shows only the root file.
- Editing `packages/a/QWEN.md` leaves a new Session unchanged until
  `importFromWorkspace`.
- An `EXTERNAL` Workspace synced with nested files: the next Session in the
  module sees them, and running Sessions keep their snapshot.

Accepted when:

- Every Session kind of the base design receives the chain for its logical
  directory from its first request.
- Root-only Workspaces produce unchanged text.
- No Hosted turn issues a Runtime read for instructions.
- The Harness and its protocol are unchanged.

## 7. Open questions

- Are 64 files, 512 KiB and 30 s the right limits?
- Should `LOCAL` and `SSH_LOCAL` registration run the import eagerly, as the
  base design already asks?
- Should `GET` accept `cwd_relative` to preview the text a Session in that
  directory would pin, for a future settings UI?
