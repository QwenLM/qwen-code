# Inbox Agent Phase 2 S9: Structured Knowledge & Deterministic Experience Retrieval

[English](inbox-agent-phase2-s9.md) | [简体中文](inbox-agent-phase2-s9.zh-CN.md)

Status: Implemented independently on top of `origin/main` (`packages/serve/src/...`). Daemon server wiring, planner wiring, SDK helpers, and Web Shell UI integration remain deferred to V2-P2.

## Problem Statement

Under [Phase 1](inbox-agent-phase1.md), `packages/serve/src/inbox/knowledge.ts` only loads static project-scoped `knowledge[]` entries (`text` or canonical `O_NOFOLLOW` `path` excerpts) and returns plain `string[]`. Following the Phase 2 S0 contract (S9: structured knowledge and experience retrieval; cross-link to be added once P2-PR 1 lands), Phase 2 needs a structured four-layer knowledge model and deterministic, workspace-isolated experience retrieval backed by a private single-writer store—without introducing a vector database, embedding service, or new execution authority.

## Goals

1. Persist curated `InboxExperienceEntry` records in a single-writer private `0600` atomic store with strict field validation, control-character sanitization, UTF-8 byte limits, and live workspace authorization checks.
2. Keep existing `loadInboxKnowledge` 100% backward compatible while adding four-layer structured knowledge loading (`loadStructuredInboxKnowledge`) and deterministic experience retrieval (`retrieveInboxExperience`).
3. Enforce a shared per-workspace budget of at most `8` items (each `<= 4096` UTF-8 bytes) across static `project` excerpts and retrieved `experience` entries, reserving at most `4` slots for `experience` so static project documentation is never starved.
4. Expose `/daemon/inbox/agent/learning/experience` CRUD routes with `strictGate`, primary daemon credentials, `Cache-Control: no-store`, and per-request workspace visibility/authorization rechecks.

## Scope Boundaries

- **In scope**:
  - `packages/serve/src/inbox/experience-store.ts` and `experience-store.test.ts`
  - `packages/serve/src/inbox/knowledge.ts` and `knowledge.test.ts`
  - `packages/serve/src/routes/inbox-agent-learning-experience.ts` and `inbox-agent-learning-experience.test.ts`
  - Bilingual design increment `docs/design/inbox-agent-phase2-s9{,.zh-CN}.md`
- **Out of scope (deferred to sibling slices / V2-P2)**:
  - `packages/settings/`, `packages/serve/src/server.ts`, `packages/serve/src/inbox/case-plan.ts`, `packages/serve/src/inbox/policy.ts`
  - `packages/sdk-typescript/` and `packages/web-shell/`
  - Automatic episode mining (`S10`), frozen-corpus replay (`S11`), and conversational management (`S12`)

## Proposed Solution

### 1. Private Experience Store (`experience-store.ts`)

`createInboxExperienceStore({ file, isWorkspaceAuthorized, now? })` manages `InboxExperienceEntry`:

`{ id, workspaceId, eventKinds[], prSignals?[], title, guidance, evidenceEpisodeIds[], status: 'active' | 'stale' | 'disabled', createdAt, updatedAt }`

- **Single-writer atomic `0600` persistence**: On load and before every write, verifies the target path (when present) via `lstatSync` is a regular single-link file (`nlink === 1`), owned by the current UID, with no group/world permission bits (`mode & 0o077 === 0`). Writes go to a sibling `.tmp` file opened with `{ mode: 0o600, flag: 'wx', flush: true }` and atomically swapped via `renameSync`; write failures unlink the temporary file and leave in-memory state unchanged.
- **Strict validation & sanitization**:
  - Rejects unknown fields (`z.strictObject`), empty, whitespace-padded, control-character, dot-segment (`.`/`..`), or ill-formed-Unicode experience `id`s, empty `eventKinds`, empty `evidenceEpisodeIds`, empty `prSignals`, and `prSignals` when `eventKinds` does not include `'pr_attention'`.
  - Deduplicates `eventKinds`, `prSignals`, and `evidenceEpisodeIds` in first-seen order (preventing duplicate episode IDs or duplicate signals from inflating retrieval ranks).
  - Sanitizes `title` and `guidance` by replacing Unicode control characters (`\p{Cc}`) with spaces, collapsing whitespace, and trimming; rejects empty results or payloads exceeding UTF-8 byte limits (`MAX_EXPERIENCE_TITLE_BYTES = 256`, `MAX_EXPERIENCE_GUIDANCE_BYTES = 4096`).
  - Caps total stored entries at `MAX_EXPERIENCE_ENTRIES = 1000` and evidence links per entry at `MAX_EXPERIENCE_EVIDENCE_IDS = 200`.
- **Live authorization & revocation isolation**:
  - Every `list`, `listForWorkspace`, `get`, `upsert`, `setStatus`, and `delete` rechecks `isWorkspaceAuthorized(workspaceId)`.
  - Revoking a workspace immediately hides its entries from `list` and `listForWorkspace`, returns `404` on `get`/`setStatus`/`delete` or ID-colliding `upsert`, and returns `403` on explicit `workspaceId` filter or write attempts.
  - Cross-workspace transfer of an existing `id` is rejected with `403`. Updating an existing entry without specifying `status` preserves its current status instead of silently reactivating `stale` or `disabled` entries.

### 2. Four-Layer Structured Knowledge & Deterministic Retrieval (`knowledge.ts`)

`loadInboxKnowledge(entries, project, signal)` retains its exact signature, error behavior, `O_NOFOLLOW` + canonical path verification, and `string[]` output.

Two new APIs are exported:

- **`retrieveInboxExperience(entries, query)`**:
  - Strictly filters `entry.workspaceId === query.workspaceId`, `entry.status === 'active'`, non-empty traceable `evidenceEpisodeIds`, `eventKind`/`eventKinds` membership, and non-empty `prSignals` intersection whenever `entry.prSignals` is declared.
  - Ranks deterministically by `(signalOverlapCount desc, evidenceEpisodeIds.length desc, updatedAt desc, id asc)` using deduplicated signals and episode IDs.
  - Caps output at `<= 4` items (`INBOX_KNOWLEDGE_MAX_EXPERIENCE_SLOTS`) and bounds each sanitized excerpt to `<= 4096` UTF-8 bytes without splitting multibyte UTF-8 characters or UTF-16 surrogate pairs.
- **`loadStructuredInboxKnowledge(input)`**:
  - Organizes knowledge into four explicit layers:
    - `global`: sanitized operator global preference (`trust: 'operator_preference'`, `evidenceOrigin: 'operator_global_preference'`, `<= 4096` UTF-8 bytes).
    - `project`: Phase 1 static project text/file excerpts loaded via `O_NOFOLLOW` + canonical path bounds (`trust: 'untrusted_evidence'`, `evidenceOrigin: 'project_text' | 'project_file'`, up to 8 items).
    - `operational`: deduplicated registered playbook/skill metadata (`trust: 'registered_metadata'`, `evidenceOrigin: 'registered_playbook' | 'registered_skill'`, up to 32 items, summary `<= 512` UTF-8 bytes).
    - `experience`: workspace-scoped active experiences retrieved via `retrieveInboxExperience` (`trust: 'untrusted_evidence'`, `evidenceOrigin: 'workspace_experience'`).
  - **Shared budget**: computes `experienceBudget = Math.min(4, 8 - projectItems.length)`, guaranteeing `project.length + experience.length <= 8`, `experience.length <= 4`, and zero starvation of static project docs.
  - **Untrusted & non-escalating markers**: every output item across all four layers carries `untrusted: true` and `grantsAuthority: false`.

### 3. Learning Experience HTTP Routes (`inbox-agent-learning-experience.ts`)

`registerInboxAgentLearningExperienceRoutes(app, { runtimeToken?, strictGate, store })` registers process-global control-plane endpoints under `/daemon/inbox/agent/learning/experience`:

- `GET /daemon/inbox/agent/learning/experience` (`workspaceId?`, `status?`) -> `200 { items: InboxExperienceEntry[] }`
- `POST /daemon/inbox/agent/learning/experience` (upsert body) -> `200 InboxExperienceEntry`
- `DELETE /daemon/inbox/agent/learning/experience/:id` -> `200 { deleted: true }`

Every route applies `Cache-Control: no-store`, `strictGate`, and `createPrimaryRuntimeCredentialGate(runtimeToken)`. Error codes map to `400` (malformed query/body or unknown fields), `403` (missing primary credential, unauthorized workspace, or cross-workspace transfer), `404` (unknown or invisible entry), and `503` (storage/authorization dependency failure).

## Design Decisions and Rationale

1. **Deduplicating `evidenceEpisodeIds` and `prSignals` on both write and retrieval**: Prevents duplicate IDs or signals from artificially inflating deterministic ranking scores even if callers pass in-memory entries directly to `retrieveInboxExperience`.
2. **Preserving `status` on partial update**: Calling `upsert` with an existing `id` and omitted `status` preserves `'stale'` or `'disabled'` rather than silently flipping entries back to `'active'`.
3. **Prioritizing static `project` docs within the shared 8-slot budget**: Computing `experienceBudget = Math.min(4, 8 - projectCount)` guarantees static workspace documentation is always honored first while capping experience injection at 4 slots even when no static docs exist.
4. **Explicit `untrusted: true` and `grantsAuthority: false` on every layer**: Makes the non-escalation contract inspectable in both TypeScript types and serialized payloads for downstream planners (`case-plan.ts`) and conversational managers (`S12`).

## Constraints and Risks

- **File-size ratchet**: Only focused S9 files and `packages/serve/src/inbox/knowledge.ts` are modified; large files (`packages/serve/src/server.ts`, `DaemonClient.ts`, `case-plan.ts`, `policy.ts`) remain untouched.
- **No cross-process file locking**: Consistent with the daemon's single-writer JSON stores, `experience-store.ts` assumes a single daemon writer per runtime file path and relies on atomic `wx` temp write + `renameSync`.
- **Wiring deferred to V2-P2**: Routes and structured knowledge loading are self-contained and tested in isolation; connecting them into `packages/serve/src/server.ts` and `packages/serve/src/inbox/case-plan.ts` (including gating injection on `learning.enabled === true`) is performed during V2-P2 integration.

## Validation Plan and Acceptance Criteria

- **Unit tests**:
  - `experience-store.test.ts`: `0600` persistence, reload, monotonic timestamps, status preservation, strict schema rejection, UTF-8 byte boundary checks, control-character sanitization, live revocation (`403`/`404`), and fail-closed checks for unsafe permissions/symlinks/hardlinks/corrupt JSON.
  - `knowledge.test.ts`: existing `loadInboxKnowledge` compatibility (including hardlink and symlink rejection), deterministic ranking and order independence of `retrieveInboxExperience`, `stale`/`disabled`/cross-workspace exclusion, shared `8`-item / `4`-experience budget across `0/5/8` static project docs, untrusted/non-escalating markers across all four layers, and `AbortSignal` handling.
  - `inbox-agent-learning-experience.test.ts`: `strictGate` (`401`), primary credential (`403`), `Cache-Control: no-store`, CRUD flow, strict validation (`400`), live revocation (`403`/`404`), and unavailable dependency (`503`).
- **Repository gates**: `npm run build`, `npm run typecheck`, `prettier --check`, `oxlint`, `eslint --max-warnings=0` on touched files, and `scripts/ts-file-size-ratchet.mjs` against `origin/main` exit `0`.

## Open Questions / Follow-ups (V2-P2)

- Mount `registerInboxAgentLearningExperienceRoutes` in `packages/serve/src/server.ts` with a runtime-private `experience.json` store backed by live workspace trust and `serve.inboxAgent.workspaceIds` authorization.
- Wire `loadStructuredInboxKnowledge` into `packages/serve/src/inbox/case-plan.ts` when `learning.enabled === true`, keeping `experienceEntries: []` whenever learning is disabled.
- Add reciprocal links to `inbox-agent-phase2{,.zh-CN}.md` once P2-PR 1 lands on `main`.
