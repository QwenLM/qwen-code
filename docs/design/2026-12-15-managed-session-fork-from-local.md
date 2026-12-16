# On-Demand Local-to-Managed Session Context Fork

[English](2026-12-15-managed-session-fork-from-local.md) | [简体中文](2026-12-15-managed-session-fork-from-local.zh-CN.md)

## Status

Implemented (P3-3 — Local Managed Agent Dogfooding slice)

## Problem

In `qwen serve --managed` dual-track mode, the Local (daemon) track persists
session transcripts as JSONL files under `~/.qwen/projects/<hash>/chats/`,
whereas the Managed (Java + H2) track stores durable session journals in its
embedded database and isolated worker home. Performing a full schema conversion
of arbitrary historical Local JSONL transcripts into Managed journals would be
brittle, lossy, and unsafe for large transcripts containing raw tool outputs,
base64 images, or ambient secrets.

Developers dogfooding local Managed mode nevertheless frequently want to carry
an ongoing Local session into Managed execution to take advantage of Managed
durability, isolation, or workspace policies without manually copying prompts
and context.

## Goals

- Provide an explicit, user-confirmed **"Fork to Managed"** workflow for a
  single Local session in fused dual-track WebShell mode.
- Keep the source Local JSONL transcript and sidecars **strictly read-only**:
  never mutate, rename, archive, or delete the source session.
- Bound disk I/O, memory usage, and serialized payload size with deterministic
  truncation so arbitrarily large JSONL files (hundreds of MiB or GiB) cannot
  trigger OOM or oversized Managed requests.
- Strip noisy/high-volume payloads (tool outputs, thinking blocks, binary/image
  parts, internal telemetry) and redact credentials and unsafe control
  characters before preview or submission.
- Preserve strict route ownership, workspace trust boundaries, symlink
  rejection (`O_NOFOLLOW`), idempotent Managed session creation
  (`Idempotency-Key`), and explicit fail-closed error semantics.

## Non-Goals

- Full-history lossless migration or bi-directional sync between Local JSONL
  and Managed H2 journals.
- Automatic Local-to-Managed workspace import (owned by slice P2-1).
- Java-side schema, Flyway, or OpenAPI changes (owned by slice P2-2).
- Changes to `managed-local-serve.ts`, `serve.ts` flags, or
  `ManagedSessionsPage.tsx`.

## Route Ownership and Trust Boundaries

Both routes live under the authenticated fused front door (`/managed/local/*`)
and are mounted **only** when `deps.managedLocalWeb` is configured in
`createServeApp`. When `managedLocalWeb` is absent, both routes remain unmounted
(404). When `managedLocalWeb.managedOnly` is `true`, both routes fail closed
with `409 local_sessions_disabled`.

Both endpoints sit behind the daemon's bearer/session authentication
middleware, rate limiter, and `primary_listener_required` guard (rejecting
secondary listeners with `403 primary_listener_required`).

| Route                                 | Ownership Classification                                                                                | Source Read Scope                                                                                                 | Downstream Managed Call                                                                                                                       |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /managed/local/fork-preview`    | Fused front door + **selected-runtime (workspace-scoped)** source read                                  | Explicit `sourceWorkspace` selector resolved via `WorkspaceRegistry`; **never** falls back to the primary runtime | Server-signed `POST /api/agent/web-shell/v1/workspaces/query` (bounded pagination)                                                            |
| `POST /managed/local/fork-to-managed` | Fused front door + **selected-runtime (workspace-scoped)** source verification + signed Managed command | Explicit `sourceWorkspace` selector resolved via `WorkspaceRegistry`; **never** falls back to the primary runtime | Server-signed `POST /api/agent/web-shell/v1/workspaces/get` + `POST /api/agent/web-shell/v1/sessions/create` with forwarded `Idempotency-Key` |

### Source Workspace and File Boundary Rules

1. `sourceWorkspace` is mandatory (`400 workspace_required` if omitted or
   blank). There is no implicit fallback to the primary workspace.
2. `sourceWorkspace` is resolved via `resolveWorkspaceEntryBySelectorAsync`:
   - unknown → `404 workspace_not_found`
   - ambiguous → `409 workspace_ambiguous`
   - bootstrapping / draining / removed / unavailable → declared runtime status
     (`503` / `409` / `410`)
   - untrusted (`!runtime.trusted`) → `403 workspace_untrusted`
3. Workspace currency is checked via `captureWorkspaceEntryCurrency` before and
   after opening the transcript so a workspace removed or replaced mid-flight
   fails closed instead of reading stale state.
4. `sourceSessionId` must match the strict safe session-ID pattern (no path
   separators, traversal segments, NUL bytes, or control characters;
   `400 invalid_session_id` otherwise).
5. The chats directory (`chats/` or `archived-chats/` via
   `createWorkspaceRuntimeSessionService`) is checked via `lstat` (refusing
   symlinked chats directories). The target `<sessionId>.jsonl` is opened using
   `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` (with `lstat` + `fstat` inode/dev
   fallback only on platforms lacking `O_NOFOLLOW`), verified via
   `handle.stat().isFile()` to reject symlinks, FIFOs, sockets, and
   directories, read exclusively from that single file descriptor, and closed
   with best-effort error handling in `finally`.

## Bounded Extraction, Sanitization, and Deterministic Truncation

### Bounded Streaming Read (OOM Protection)

The extractor never loads an entire JSONL file with `fs.readFile`.

- **Source scan window**: `MAX_SOURCE_READ_BYTES = 2 MiB` (configurable for
  tests, capped at 2 MiB).
  - If `fileSize <= MAX_SOURCE_READ_BYTES`: reads sequentially from offset `0`
    in `64 KiB` chunks.
  - If `fileSize > MAX_SOURCE_READ_BYTES`: reads a `32 KiB` head window (to
    recover early metadata such as `custom_title`, `gitBranch`, `cwd`, and the
    opening user objective), then jumps to `fileSize - MAX_SOURCE_READ_BYTES`
    (discarding the partial leading line up to the first `\n`) to extract the
    most recent turns. When the nominal tail start falls inside a line, it is
    moved back to that line's start so the straddling line is parsed exactly
    once by the tail pass (the tail read may extend beyond the nominal budget
    by up to that line's length, while memory stays bounded by the single-line
    cap). The head window is capped at the aligned tail start offset so the
    two ranges never overlap and stats are never double-counted (for files
    just above the scan budget, the whole file is scanned once as two disjoint
    ranges). Sets `sourceWindowed = true` and `truncated = true`.
  - Because the middle of a larger file is intentionally unread, metadata
    written only there (for example a mid-session `custom_title` update) is not
    recovered; the summary is explicitly a bounded recent-context digest.
- **Single-line byte cap**: `MAX_LINE_BYTES = 256 KiB`. Any line exceeding this
  cap (for example, an embedded multi-megabyte base64 image or huge tool output)
  is streamed past and discarded without buffering into JS strings, incremented
  in `skippedOversizedLines`, and sets `truncated = true`.
- Malformed JSON lines are safely skipped and counted in
  `skippedMalformedLines`.

### Content Filtering and Redaction

- **Kept**:
  - Session metadata: latest `custom_title`, `gitBranch`, `cwd`, timestamps.
  - Ordinary `user` messages (including `mid_turn_user_message`) while skipping
    internal injected subtypes (`notification`, `cron`, `agent_mention`,
    `agent_message`, `slash_command`, `user_text_elements`).
  - `assistant` text parts (`!part.thought`) plus compact tool-call names
    (`[Used tools: edit, shell]`) without raw tool arguments.
- **Stripped**:
  - `tool_result` record bodies (counted in `omittedToolResults`).
  - Assistant internal thinking (`thought: true`).
  - `inlineData` and `fileData` binary/image payloads (counted in
    `omittedBinaryParts`, replaced with a short marker when no text accompanies
    the turn).
  - System snapshots (`ui_telemetry`, `file_history_snapshot`,
    `memory_catalog_snapshot`, `permission_context_snapshot`, etc.).
- **Credential Redaction and Control-Character Sanitization**:
  - Applies `redactLogCredentials` from `@qwen-code/acp-bridge/logRedaction` and
    additional handoff secret patterns covering Bearer/Basic headers, common API
    key prefixes (`sk-`, `ghp_`, `gho_`, `github_pat_`, `glpat-`, `xox*`,
    `AKIA*`, `AIza*`), PEM private key blocks, JWTs, URL userinfo credentials,
    and secret-like `KEY=VALUE` assignments.
  - Every matched secret is replaced deterministically with `[REDACTED]` and
    counted in `redactedCount`. `gitBranch` passes through the same redaction
    and sanitization before it is returned as source metadata or inserted into
    the handoff header; `sourceSessionId` is also redacted before any header or
    fallback-title interpolation.
  - Redaction runs in linear time: URL schemes are length-bounded (`{0,31}`)
    and PEM private-key blocks are scanned linearly, so long unbroken token runs
    or repeated markers cannot cause superlinear endpoint stalls.
  - Log-pattern redaction runs per line and only counts newly introduced
    markers, so re-redacting an edited multi-line prompt preserves turn
    headings, line structure, and is idempotent. Quoted inline credential
    values are replaced in full (including spaces, opposite quotes, backticks,
    or escaped quotes). A narrow prose exemption preserves only values of at
    most 16 characters containing solely letters and whitespace, with at least
    three words and an instructional or auxiliary leading word from a fixed
    allowlist (for example `password: "must be long"`). Passphrase-like values
    such as `password: "correct horse"` or `api_key: "my secret"`, shorter
    values, values with digits or punctuation, and non-allowlisted leading
    words are still redacted; an allowlisted auxiliary-led three-word phrase
    within the boundary remains unredacted by design.
    Split key/value credentials (env, YAML, JSON, `Authorization:` forms) are
    matched by a linear line-aware scanner that strips shell/env/decorated
    prefixes by slicing only the matched prefix, and accepts YAML/Markdown/
    blockquote decorations, dotted, emphasized or bracket/quoted keys
    (including whitespace before a bracket), single-token value lines with
    trailing punctuation or comments, blank lines, and standalone (optionally
    quoted, optionally commented) auth-scheme lines, while leaving ordinary
    cross-line prose untouched.
  - Strips ANSI CSI/OSC escape sequences, C0/C1 control characters (preserving
    `\n` and `\t`), and Unicode Bidi override characters.

### Serialized Byte Budget and Deterministic Allocation

- Default budget: `DEFAULT_MAX_HANDOFF_BYTES = 16 KiB` (UTF-8 bytes).
- Hard ceiling: `MAX_ALLOWED_HANDOFF_BYTES = 32 KiB`, enforced against the
  JSON-serialized UTF-8 byte length (`Buffer.byteLength(JSON.stringify(text),
'utf8')`). Since JSON string encoding is never shorter than the raw UTF-8
  content, this ceiling also upper-bounds the raw UTF-8 byte length reported in
  `stats.handoffBytes`.
- Allocation order:
  1. Fixed structured handoff header (explicit read-only fork disclaimer,
     source session ID, git branch if present, extraction summary counts).
  2. Opening user objective excerpt (if the earliest user message falls outside
     the selected recent tail and budget permits).
  3. Recent conversation turns allocated **recency-first** (most recent turns
     reserved first up to `MAX_EXCERPT_TURNS = 20`), then emitted in
     chronological order.
  4. Individual long turns are truncated on valid UTF-8 / UTF-16 surrogate
     boundaries with `… [truncated]`.
  5. Final serialized-byte invariant check guarantees determinism and strict
     adherence to `handoffBytes <= maxBytes` and
     `handoffSerializedBytes <= maxSerializedBytes`.

## Target Managed Workspace Matching

`POST /managed/local/fork-preview` queries Managed workspaces via server-signed
`POST /api/agent/web-shell/v1/workspaces/query` (bounded to at most 5 pages of
100 workspaces).

Matching order among active workspaces with `canCreateSession === true`:

1. **`exact_path`**: If a Managed workspace entry exposes a host directory path
   (`localPath`, `hostPath`, or `cwd`) matching the normalized Local workspace
   path, select it as `matchedWorkspaceId`.
2. **`display_name`**: Because standard Managed `WorkspaceSummary` responses
   intentionally omit host filesystem paths, if no path field is present and a
   **unique** creatable Managed workspace's `displayName` matches the Local
   workspace directory basename (exact or case-insensitive unique match),
   suggest it with `matchReason: 'display_name'`.
3. **`default` / `none`**: Otherwise `matchedWorkspaceId` is `null`. All
   eligible Managed workspaces are returned in `workspaces`, along with
   `recommendedWorkspaceId` (the Managed `defaultWorkspace` if creatable, else
   the first creatable workspace or `null`), and the UI clearly informs the user
   to pick or confirm the target Managed workspace.

## Fork Execution, UX Modes, and Idempotency

### Delivery Modes

`POST /managed/local/fork-to-managed` supports two clean UX modes controlled by
`deliveryMode`:

- **`draft` (default)**: Calls Managed `sessions/create` **without** `input`
  to create a clean new Managed session, returning `{ sessionId, workspaceId,
handoffPrompt, deliveryMode: 'draft', ... }`. The WebShell writes
  `handoffPrompt` into the new session's composer draft key
  (`getComposerDraftStorageKey(undefined, 'managed:<storageKey>:<sessionId>')`)
  and navigates to the new Managed session. The user can inspect, tweak, or
  append specific instructions before sending — zero unexpected model spend.
- **`submit` (one-click send)**: Calls Managed `sessions/create` **with**
  `input: [{ type: 'text', text: handoffPrompt }]`, immediately admitting the
  first handoff turn and navigating to the new Managed session.

### Idempotency and Validation

- Callers must supply a valid `Idempotency-Key` (1–128 printable ASCII
  characters, via `Idempotency-Key` header and/or `idempotencyKey` body field;
  mismatch returns `400 invalid_idempotency_key`, missing returns
  `400 idempotency_key_required`).
- The dialog generates one key per confirmation draft and reuses the same key
  across retries of identical parameters (rotating the key only when the user
  edits target workspace, title, prompt, or delivery mode).
- The server forwards the key in both the signed `Idempotency-Key` header and
  the `sessions/create` JSON body, and surfaces `replayed` in the response.
- Before calling `sessions/create`, the server verifies:
  1. Source workspace is resolved, trusted, and current; source JSONL exists as
     a regular non-symlink file (read-only).
  2. Target Managed workspace exists and has `state === 'active'` and
     `canCreateSession === true` via server-signed
     `POST /api/agent/web-shell/v1/workspaces/get` (`404` /
     `409 target_workspace_unavailable` otherwise).
  3. `handoffPrompt` (if edited by the user) is non-empty, free of NUL bytes,
     re-sanitized and re-redacted server-side (`redactHandoffText`, so
     client-edited secrets never bypass credential redaction), and within the
     JSON-serialized `MAX_ALLOWED_HANDOFF_BYTES` ceiling. The final redacted
     prompt is returned to the dialog (for draft seeding) and sent as `input`
     in `submit` mode.
- Upstream Managed failures (`409 idempotency_conflict`, `403`, `404`, `502`,
  `504`, etc.) are surfaced verbatim as structured JSON errors; the endpoint
  never silently falls back to Local execution.

## WebShell UI Integration

- **Entry point**: In fused mode (`main.tsx` renders `StandaloneApp` inside
  `ManagedStandaloneApp` with `canForkLocalToManaged`), Local session action
  menus in `WebShellSidebar` (both desktop dropdown and touch action sheet) add
  a **"Fork to Managed"** item (`forkToManaged`). It is hidden in Local-only
  mode, Managed-only mode, standalone sessions, and untrusted workspaces.
- **Dialog (`ForkToManagedDialog.tsx`)**:
  - Uses shared `DialogShell`, `Select`, `Input`, `Textarea`, `Button`,
    `Badge`, and `Spinner` primitives (preserving `useWebShellPortalRoot()`,
    React 18/19 `forwardRef`, and keyboard-inset centering).
  - Clearly states that the original Local session stays read-only and
    unchanged.
  - Displays workspace matching status and selector, editable session title,
    editable handoff context preview with live UTF-8 byte counter, truncation /
    redaction / omitted-tool badges, and `draft` vs `submit` delivery mode
    selector.
  - All new UI copy lives in `fork-to-managed-messages.ts` and is spread into
    the existing `daemon-ops-messages.ts` interactive dialog catalog (which is
    already replaced by an empty stub in the transcript build), so all five
    WebShell catalogs (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) receive the
    translations while the exported transcript bundle gains zero bytes.

## Acceptance Criteria

1. Large JSONL files (e.g., > 5 MiB with oversized single lines and base64
   blobs) extract deterministically within the configured JSON-serialized
   UTF-8 byte budget (which upper-bounds raw UTF-8) without OOM, setting
   `truncated: true` and `sourceWindowed: true`.
2. Embedded secrets (Bearer tokens, API keys, PEM keys, JWTs, URL credentials)
   are replaced with `[REDACTED]` with positive `redactedCount` evidence; raw
   secrets never appear in preview or submitted handoff text.
3. Symlinked JSONL files, symlinked `chats/` directories, and non-regular files
   (FIFOs, directories) are refused via `O_NOFOLLOW` + `fstat().isFile()`.
4. Source JSONL contents, size, and `mtime` remain byte-for-byte identical
   before and after preview and fork execution.
5. Unknown, untrusted, ambiguous, unavailable, or missing `sourceWorkspace`
   selectors fail closed and never fall back to the primary runtime.
6. `Idempotency-Key` is validated and forwarded in HMAC-signed requests to
   Managed `sessions/create`, supporting replay and conflict propagation.
7. Fused WebShell shows **"Fork to Managed"** on trusted Local sessions, opens
   `ForkToManagedDialog`, creates the Managed session, seeds the composer draft
   (in `draft` mode) or submits the initial turn (in `submit` mode), and
   navigates to the new Managed session.
8. All five locale catalogs include complete translations for every new message
   key, and all build, typecheck, size-ratchet, fast-path bundle, unit, and
   real-browser verification gates pass.
