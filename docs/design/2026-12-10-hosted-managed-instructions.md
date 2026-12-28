# Hosted instructions from the Managed store

[English](2026-12-10-hosted-managed-instructions.md) | [简体中文](2026-12-10-hosted-managed-instructions.zh-CN.md)

- **Date:** 2026-12-10
- **Status:** Proposed
- **Replaces:** the Runtime read in [Hosted Workspace project context](2026-10-01-hosted-workspace-context.md) (#13168), and answers its open question on durable pinning
- **Extended by:** [Hierarchical Workspace instructions for Hosted Sessions](2026-12-23-hosted-hierarchical-instructions.md), which proposes nested `QWEN.md` and `AGENTS.md` per working directory
- **Related:** [Hosted Harness private protocol](2026-09-21-hosted-harness-private-protocol.md), [Managed Workspace binding contract](2026-09-25-managed-workspace-binding-contract.md), [External Hosted Workspace](2026-10-25-external-hosted-workspace.md)

## 1. Problem statement

A Hosted model turn runs with `safeMode: true`, so core never loads `QWEN.md`
or `AGENTS.md` from the Harness host. Today only the Workspace layer exists,
and it arrives through a `workspace-context` Runtime control. That control
reads the Session directory's `QWEN.md` and `AGENTS.md` inside
`HostedWorkspaceToolTurn.acquire()`, and the text is cached in memory on the
attached Session. Then `Config.setUserMemory` injects it, and
`refreshSystemInstruction` rebuilds the system instruction.

The Runtime is acquired lazily, on the first tool batch that needs the
Workspace. Three problems follow.

**Coverage.** Several workspace-bound Sessions never receive the instructions:

- Sessions without a tool profile and without memory have no tool turn.
- Memory-only Sessions have a tool turn but no Workspace tool, so they never
  acquire the Runtime.
- The `confined` shell profile skips the read explicitly.
- MCP Sessions outside the Workspace shell profiles skip it, because the read
  sits behind `fileBackupsEnabled`.
- Workflow launch turns have no tool turn.

Sessions that do read still lose the instructions in two cases:

- The first model request of a Session goes out without them.
  `hosted-harness-model.test.ts` pins the order
  `refresh → request → inject → refresh → request`.
- Every cold reopen starts empty again, because the cache is memory-only.

A turn that never calls a Workspace tool answers without them.

**Performance.** There are two costs:

- The first Workspace tool call waits for one extra Runtime control round trip
  before it dispatches.
- The system instruction changes in the middle of the first turn of every new
  or reopened Session. A provider prefix cache starts at the system
  instruction, so this change invalidates the whole cached prefix. This is
  inferred, not yet measured.

**No user layer.** The local CLI loads `~/.qwen/QWEN.md` and
`~/.qwen/AGENTS.md` before the project files. Hosted has no equivalent:

- The Harness host's home directory is not the user's.
- Personal memory (`ma_memory_store`) is search-based recall appended to the
  prompt. It is not standing instructions.

The current design also lists two known staleness gaps. A committed cwd change
keeps the old directory's rules, and a shell command that edits an instruction
file goes unnoticed.

## 2. Goals and non-goals

Goals:

- Every Session has its user and Workspace instructions from its first model
  request. This holds whatever its tool profile and whether or not it ever
  acquires a Runtime.
- The text stays the same for the whole Session, so the system instruction
  never changes because of it.
- No Runtime round trip on any turn path.
- If nothing is configured, a Workspace that already has `QWEN.md` or
  `AGENTS.md` keeps working, and users without their own instructions get the
  operator's official default.

Non-goals:

- Following live edits of the files in the repository. That is a deliberate
  semantic change, covered in §4.
- Instructions per working directory, hierarchical discovery, `@import`, and
  rules directories. Per-directory hierarchical files are proposed in
  [Hierarchical Workspace instructions](2026-12-23-hosted-hierarchical-instructions.md).
- Web Shell UI for editing instructions. This is a follow-up.
- Uploading a user's local `~/.qwen/QWEN.md`. This is a client follow-up.

## 3. Proposed solution

### 3.1 Layers and order

There are two new layers, both stored in the Managed store and both pinned
once per Session. Pinning happens when the Harness first creates the Session,
on the dispatch right after admission; in this document, "admission" means
that moment. `contextWithInstructions` assembles them in this order:

```
agent instructions → extension instructions → Skills catalog
  → plan-mode instructions → todo context
  → user instructions → Workspace instructions
```

User instructions come before Workspace instructions, as global files come
before project files in the local CLI. The more specific layer comes last.

### 3.2 Workspace instructions record

Add three nullable columns to `ma_workspace` in the V1 baseline. They are
either all `NULL` or all set.

| Column                  | Meaning                                                                                            |
| ----------------------- | -------------------------------------------------------------------------------------------------- |
| `instructions_revision` | `BIGINT UNSIGNED`. `NULL` means never set, so the default applies (§3.3). Each change adds one.    |
| `instructions_source`   | `API` or `IMPORTED`                                                                                |
| `instructions_text`     | `MEDIUMTEXT`, at most 64 KiB of UTF-8. Holds the exact text to inject. `''` means no instructions. |

A `CHILD_GIT` Workspace has no record of its own. It resolves its root
Workspace's record.

### 3.3 Workspace default: one-time import

When a Session is admitted and its Workspace's `instructions_revision` is
`NULL`, admission imports the files once:

1. **Read.** It reads `QWEN.md`, then `AGENTS.md`, from the Workspace root,
   not the Session's `cwdRelative`. The read goes through the existing
   `WorkspaceFileStore` path: `WorkspaceFileProcess` for `LOCAL` storage and
   `SshWorkspaceFiles` for `SSH_LOCAL`. No Session Runtime is involved. The
   current confinement rules still apply:
   - The real path must stay inside the root.
   - Only regular files are read.
   - One physical file behind both names is read once.
   - A missing or unreadable file is skipped.
2. **Shape and cap.** The import uses the same section shape as today
   (`--- Context from: <name> --- … --- End of Context from: <name> ---`).
   The combined text is capped at 64 KiB, and an overflow ends with the
   truncation note. The existing `read` operation caps a single file at
   24 KiB and its stdout at 64 KiB, so the import needs its own worker
   operation that returns both files inside that budget. When the two files
   do not fit together, each is cut to one shared length: a short file stays
   whole, and neither file loses all of its text to the other.
3. **Write.** It writes revision 1 with source `IMPORTED` using a conditional
   update (`… WHERE instructions_revision IS NULL`). When two admissions race,
   the loser re-reads the row the winner wrote. The read runs outside any
   transaction.
4. **Storage kinds without file access.** For `EXTERNAL`, `CSI` and
   `EPHEMERAL` storage, the server cannot read the files. If the record is
   still unset at admission, the import records revision 1 with `''` and is
   never retried there. An `EXTERNAL` Workspace normally already has its
   record from materialization (below). Files whose text the store refuses,
   such as text with a NUL character, also record `''` once instead of being
   read again at every admission.
5. **Transient failures.** A busy reader, a timeout or a process failure
   records nothing. The admitted Session gets no Workspace instructions, and
   the next admission tries again. Admission itself never fails because of the
   import.

For `EXTERNAL` storage, the operator supplies the files when it materializes
the Workspace. The server cannot read that storage, but the operator's system
already holds the files at that point. `workspace:materialize-external` gains
one optional field, `instructionFiles`:

- **Shape.** A list of `{name, text}` entries:
  - `name` is `QWEN.md` or `AGENTS.md`, in that order, each at most once.
  - Each `text` is at most 64 KiB of UTF-8.
  - When both names are the same physical file, the operator sends it once.
- **Assembly.** The server assembles the entries as step 2 does, including
  the 64 KiB cap and the truncation note.
- **Write.** It writes revision 1 with source `IMPORTED` in the same
  transaction that creates `ma_workspace`.
- **Empty or omitted.** An empty list records `''`. An omitted field leaves
  the record unset, so the first admission records `''` under step 4.
- **Idempotency.** The field is part of the request's idempotency digest. An
  exact retry returns the original receipt. Changed files under the same key
  return `idempotency_conflict`.
- **Body limit.** The closed body limit grows from 16 KiB to 160 KiB.
- **Later changes.** Materialization never rewrites the record. When the
  repository's files change, the operator syncs them through the Workspace
  instructions operator endpoint in §3.5. Users can also edit through the
  public API.
- **Docs.** The slice A text in
  [External Hosted Workspace](2026-10-25-external-hosted-workspace.md) is
  updated in the same change.

### 3.4 User instructions and the official default

The user record lives in a new table, `ma_user_instructions`:

- One row per `(tenant_id, actor_key)`. `actor_key` is the same raw actor
  identity as `ma_session.owner_actor_key`.
- `revision`: `BIGINT UNSIGNED`.
- `text`: `MEDIUMTEXT`, at most 64 KiB of UTF-8. `''` means explicitly none.
- A missing row means never set.

The official default is a per-tenant record in a new table,
`ma_default_user_instructions`:

- One row per `tenant_id`.
- `revision`: `BIGINT UNSIGNED`.
- `text`: `MEDIUMTEXT`, at most 64 KiB of UTF-8.
- A missing row means the tenant has no default.
- Only the operator writes it, through the operator endpoint in §3.5. A change
  applies to Sessions admitted after it, with no restart.

At admission, the user layer resolves for the Session's owner
(`COALESCE(owner_actor_key, creator_actor_key)`) as follows:

| Session                  | User layer                                                          |
| ------------------------ | ------------------------------------------------------------------- |
| The owner has a row      | The owner's `text`. `''` means none: it also turns off the default. |
| The owner has no row     | The official default                                                |
| The Session has no owner | The official default                                                |

Personal text applies to every Session the owner owns, Workspace Sessions
included, as `~/.qwen/QWEN.md` does locally. Workspace Sessions are not
owner-only: anyone with a read grant on the Workspace can read them, and so
can see the effect of these instructions in the output, or ask the model to
print them. The user API documentation says so: user instructions hold
preferences, not secrets.

### 3.5 API

The Workspace endpoints follow the existing Workspace extension settings
endpoints and use the same access rule:

- `GET /v1/agents/workspaces/{workspaceId}/instructions` returns
  `{revision, source, text}`. It returns `{revision: null}` while the default
  is still pending.
- `POST /v1/agents/workspaces/{workspaceId}/instructions` takes
  `expectedRevision` (`null` for an unset record) and exactly one of these:
  - `text`: sets source `API`. `''` explicitly turns instructions off.
  - `importFromWorkspace: true`: runs the §3.3 read now and sets source
    `IMPORTED`. A read failure returns an error and changes nothing. On
    `EXTERNAL`, `CSI` and `EPHEMERAL` storage it returns
    `workspace_files_unsupported`.

The user endpoints serve only the authenticated actor's own record:

- `GET /v1/agents/me/instructions` returns `{revision, text}`, or
  `{revision: null}` when the actor has never set one.
- `POST /v1/agents/me/instructions` takes `{text, expectedRevision}`.

A stale `expectedRevision` returns a conflict. A text over 64 KiB is refused.
The OpenAPI contract is updated in the same change.

Two operator-only endpoints sit beside the public ones.

**Official default.** There is no public endpoint for the default:

- `GET /internal/managed-workspaces/v1/default-user-instructions` returns
  `{revision, text}`. It returns `{revision: null}` when the tenant has no
  default.
- `POST /internal/managed-workspaces/v1/default-user-instructions` takes
  `{text, expectedRevision}`. Setting `''` has the same effect as having no
  default.

**Workspace instructions.** The operator uses this endpoint to sync a
repository's files after they change:

- `GET /internal/managed-workspaces/v1/workspaces/{workspaceId}/instructions`
  returns `{revision, source, text}`, like the public `GET`.
- `POST /internal/managed-workspaces/v1/workspaces/{workspaceId}/instructions`
  takes `{instructionFiles, expectedRevision}`:
  - `instructionFiles` has the same shape and assembly as at materialization
    (§3.3), and an empty list records `''`.
  - It writes source `IMPORTED` and adds one to the revision.
  - It accepts every storage kind. For `EXTERNAL` storage it is the only way
    to sync the repository's files, because `importFromWorkspace` cannot read
    that storage.
  - The operator reads first. `expectedRevision` stops it from overwriting a
    user's API edit that it has not seen.

Both operator endpoints behave as follows:

- **Guard.** They use the same guard as `storage:register-external` and
  `workspace:materialize-external`:
  - an explicit loopback listener;
  - loopback local and peer addresses;
  - the Broker bearer credential;
  - the tenant header.

  That guard is the private `requireOperator` method in
  `ExternalStorageRegistrationController` today, so it moves to a shared
  place.

- **Grants.** Public Workspace or user grants give no access, so no user can
  change the default for a whole tenant through them.
- **Body.** The JSON body is closed and bounded at 160 KiB, the same as
  materialization.
- **Limits.** The same conflict and size limits apply as on the public
  endpoints.
- **Retries.** A `POST` whose `expectedRevision` is one behind, and whose
  result equals the stored record, returns that record instead of a conflict.
  A retry after a lost reply is therefore safe.
- **Inventories.** Like the other operator endpoints, they stay out of the
  public OpenAPI contract and join the route admission and capability
  inventories.

### 3.6 Session snapshot

The snapshot is the pair of Session resources itself, published by
`JdbcManagedSessionInstructions.pin` when the Harness first creates the
Session:

1. **Resolve.** The texts resolve outside any transaction, because the
   Workspace import may read files.
2. **Publish.** Under the Session row lock, each non-empty layer is published
   as a content-addressed resource of kind `managed-workspace-instructions` or
   `managed-user-instructions`, the same way as `managed-agent-instructions`.
3. **First pin wins.** A Session that already holds one of these resources
   answers the same refs, so Harness create retries agree.

Reopens and takeovers read the refs from the saved Session definition, so a
later change through any endpoint, including the default, affects only
Sessions created after it. A child Session pins its parent's texts. A Session
without a Workspace binding has no Workspace layer. A Session whose two
layers are both empty publishes nothing and resolves again on its next create.

### 3.7 Harness protocol and consumption

- **Capability gate.** The Harness advertises a new capability feature,
  `managed-instructions/1`. Java sends the new fields only when the Harness
  advertises it, as it already does for Session Skills.
- **Fields.** On create only, `createSession` carries
  `workspaceInstructionsRef` and `userInstructionsRef`. Each is a durable
  resource (kinds `managed-workspace-instructions` and
  `managed-user-instructions`, schema version 1, at most 64 KiB), published the
  same way as `managed-agent-instructions`. An empty layer sends no ref.
- **Persistence.** The Harness stores both refs in the Session definition.
  Reopen and takeover read them from the saved definition, the same pattern as
  `agentDefinition.instructionsRef`.
- **Read.** At Session open, the Harness reads both resources, checks byte
  length and sha256, and fills both slots before any Turn starts. With the
  slots filled at open, the first request already carries the text, and the
  text never changes inside the Session. A workflow launch Turn sets the same
  two layers, in the same order, as the memory of the config its `agent()`
  dispatches run with.
- **Diagnostics.** Context usage reports two `instructionFiles` entries:
  `User instructions` and the existing `Workspace instructions`.

### 3.8 Removals

The Runtime path and its invalidation logic go away:

- The `workspace-context` provider operation:
  - TS: `MANAGED_WORKSPACE_CONTEXT_FILES`, the protocol case,
    `ManagedRuntimeProviderWorker.control`, and
    `ManagedToolExecutor.readWorkspaceContext`.
  - Java: the allowances in `ProviderRuntimeProtocol`,
    `HttpRuntimeTransport` and `WorkspaceRuntimeTransport.requireExternalControl`.
  - `HostedWorkspaceBroker.workspaceContext()`.
- `HostedWorkspaceToolTurn.fetchWorkspaceContext` and its call sites.
- The cache invalidation logic:
  - `touchesWorkspaceContext`.
  - The invalidation on native Write/Edit.
  - The invalidation on file rewind.
  - The invalidation on re-acquire and question-child.
- `write` and `invalidate` on `HostedWorkspaceContextSlot`.

`HostedWorkspaceBroker.readWorkspaceContext()`, which reads the cwd and the
context revision from capabilities, is unrelated and stays. The model recovery
record keeps its `workspaceContext` field unchanged.

## 4. Design decisions and rationale

| Decision                                                                             | Rejected alternative                                                | Why                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The Managed store is the only source. Repository files are not read per Session.     | Layer the DB text over a kept Runtime read.                         | A kept Runtime read keeps the empty first request, the mid-turn prompt change and the round trip for that part, so the goals would be met only halfway. A single source also means a file the model writes can no longer rewrite its own later system instructions.                                                 |
| The Workspace default is a one-time import.                                          | Default to empty.                                                   | Empty would silently remove instructions from every existing Workspace with `QWEN.md`.                                                                                                                                                                                                                              |
| The Workspace default is a one-time import.                                          | Read the files on every Session admission.                          | A `LOCAL` read starts a Node process (`HostCommandRunner`, 15 s timeout). Doing that on every admission swaps the Runtime round trip for a process start.                                                                                                                                                           |
| One Workspace record, read at the root.                                              | Per `cwdRelative`.                                                  | Simpler. It also removes the cwd-change staleness gap.                                                                                                                                                                                                                                                              |
| The user layer belongs to the Session owner.                                         | The actor who triggered the Turn.                                   | Channel, cron and automation Sessions can be triggered by someone other than the owner. The owner is stable for the whole Session, which a pinned snapshot needs.                                                                                                                                                   |
| Personal user text in every Session the owner owns.                                  | Only in owner-only Sessions.                                        | Managed sets `owner_only` only for Sessions without a Workspace or with personal memory bound, so the stricter rule would almost never apply personal text. The local CLI applies `~/.qwen/QWEN.md` everywhere too; the API documents that the text is visible to readers of the Session.                           |
| The official default is a per-tenant row in the Managed store.                       | A server configuration file.                                        | A file needs a restart to change and must be identical on every replica. A row applies to the next admission, is the same on every replica, can differ per tenant, and is guarded by `expectedRevision`.                                                                                                            |
| `EXTERNAL` files come from the operator at materialization.                          | A new provider read operation, or the API only.                     | The operator's system already holds the files then, so this needs no new provider contract and no Runtime. The API alone would leave `EXTERNAL` Workspaces without automatic instructions.                                                                                                                          |
| The operator can sync Workspace instructions at any time through its own endpoint.   | Materialization only, or the public API only.                       | The operator's system learns when the repository changes. The public API needs a user identity with Workspace access, which the operator's automation does not have.                                                                                                                                                |
| Only the operator writes the default.                                                | A public endpoint.                                                  | The public API has no tenant-admin role, so a public endpoint would let any user change the default for the whole tenant.                                                                                                                                                                                           |
| Everything is pinned per Session, as Session resources, at its first Harness create. | Read the records live; or record the texts in the creation receipt. | Keeps the system instruction stable and Harness create retries deterministic, like agent revisions and Session Skills. The creation receipt holds a strictly validated, versioned snapshot that several readers check by its exact keys; resources need no change to it, and Workspace recovery already walks them. |

## 5. Constraints, risks and mitigations

- **User-visible behavior changes.** These are documented in the README and
  the API reference:
  - Edits to the repository's `QWEN.md` or `AGENTS.md` after the import do not
    apply until `importFromWorkspace`.
  - A Session in a subdirectory no longer reads that subdirectory's files.
  - An `EXTERNAL` Workspace gets Workspace instructions only from what the
    operator passes, at materialization or later through the operator
    endpoint, or from user edits through the API. `importFromWorkspace` cannot
    read that storage.
  - `CSI` and `EPHEMERAL` Workspaces get no automatic Workspace instructions
    and need the API.
  - Sessions whose owner has no record now receive the official default, if
    the operator sets one for the tenant.
- **Import latency.** The first admission per Workspace on `LOCAL` or
  `SSH_LOCAL` pays one file read. On `LOCAL` it is bounded by the 15 s
  process timeout. Later admissions pay nothing.
- **Version skew.** Managed Agent has no formal release yet (V1 baseline
  policy), so Server and Harness ship together. In a mixed-version window an
  older Harness behind a newer Server gets no Workspace instructions: it does
  not advertise `managed-instructions/1`, so it receives no refs, and the
  Server refuses its `workspace-context` control. A newer Harness behind an
  older Server receives no refs and injects nothing. There is no fallback.
- **Size.** Each layer is capped at 64 KiB, so the two together add at most
  128 KiB to the system instruction. An import truncates with a note, as today.

## 6. Validation plan and acceptance criteria

Java, MySQL IT included:

- Concurrent admissions import exactly once.
- Unsupported storage, and files whose text the store refuses, record `''`
  once.
- A transient read failure records nothing, and admission still succeeds.
- The Workspace API (set, import, stale `expectedRevision`) behaves as
  specified, and `importFromWorkspace` on `EXTERNAL` returns
  `workspace_files_unsupported`.
- Materialization with `instructionFiles`:
  - It writes revision 1 in the same transaction as the Workspace.
  - An exact retry returns the original receipt.
  - Changed files under the same key conflict.
  - An oversized file, an unknown or repeated name, or a wrong order is
    refused.
- The user API returns only the caller's own record.
- The user layer follows the §3.4 table, including `''` turning off the
  default.
- Pinning publishes each non-empty layer once, answers the same refs on a
  create retry, and gives a child Session its parent's texts.
- Both operator endpoints:
  - They refuse requests without the operator guard.
  - They refuse a stale `expectedRevision` and a text or file over 64 KiB.
  - They answer a lost-reply retry with the stored record.
  - Their change reaches the next admission without a restart.
- The Workspace operator endpoint assembles `instructionFiles` exactly as
  materialization does and writes source `IMPORTED`.
- Create retries for one Session resend the same refs.
- A child Session copies its parent's snapshot.

TypeScript:

- Model tests: both layers are present before the first request, in the
  §3.1 order, and no mid-turn `refreshSystemInstruction` happens because of
  them. This replaces the current `inject`-between-requests ordering test.
- Session tests: reopen and takeover use the saved refs, and a digest mismatch
  refuses to open.
- No-tool, memory-only, confined, workflow Sessions, and MCP Sessions
  outside the Workspace shell profiles receive the text.

E2E:

- A Workspace with `QWEN.md` shows `Workspace instructions` in context usage
  on its first request.
- Editing `QWEN.md` leaves a new Session unchanged.
- After `importFromWorkspace`, the next Session sees the edit.
- After the operator syncs an `EXTERNAL` Workspace's changed `QWEN.md`, the
  next Session sees the change, and running Sessions keep their snapshot.
- An `EXTERNAL` Workspace materialized with `QWEN.md` shows
  `Workspace instructions` on its first request, with no `workspace-context`
  control.
- The user layer: a Session shows its owner's `User instructions`, and a
  Session whose owner has none shows the default.

Performance, compared before and after on new and reopened Sessions:

- Time to the first tool result.
- Cached prompt tokens on the second request of the first turn.
- The cold-open benchmark.

Accepted when all of these hold:

- Every Session kind above carries both layers from its first request.
- No Hosted turn issues a `workspace-context` control.
- The removals in §3.8 are complete.
- The performance comparison shows no regression.

## 7. Open questions

- Should `LOCAL` and `SSH_LOCAL` registration also run the import eagerly,
  taking it off the first Session's admission path?
- Should the Web Shell API mirror these endpoints for a settings UI? This is
  a follow-up.
