# Session-scoped references for truncated tool results in Hosted Sessions

[English](2026-12-27-hosted-tool-result-reference.md) | [简体中文](2026-12-27-hosted-tool-result-reference.zh-CN.md)

Status: Implemented. Tracks issue #22647. Implemented on `main` `9c03fe6acbf0` and verified with local unit tests (live multi-process Hosted E2E still needs deployment verification).

## 1. Problem and current state

### Symptom

In a Hosted Workspace Session whose Harness and Worker use separate filesystems, a tool succeeds but its result exceeds the model send budget. The model receives `Tool output truncated. Persisted tool-output artifact: /<harness absolute path>/send-boundary-….txt`. Following that reference fails twice:

- Hosted `read_file` rejects it before dispatch to the Worker: `Hosted file tools require file_path relative to the saved Session working directory.`
- Opening the same path from a Shell on the Worker returns `FileNotFoundError`, because the Worker has no Harness storage directory.

The model can only rerun the original query with smaller pages. That costs extra calls and can return different results if the data changes.

### Call chain

1. `runHostedHarnessTextTurn` (`packages/serve/src/hosted-harness-model.ts`) loads the core config with `loadCliConfig` and sets `localToolsDisabled: true`. The model sees no tool that can read the Harness filesystem.
2. `HostedWorkspaceToolTurn.execute` commits tool results to the Session Store journal as `tool_result` and returns the same Parts as the next request.
3. The core send guard (`packages/core/src/core/llm-chat.ts`) finds the total over `toolOutputBatchBudget` or the pressure budget and calls `finalizeToolResponses(..., 'send_guard')`.
4. `finalizeToolResponses` (`packages/core/src/tools/tool-response-finalizer.ts`) calls `persistAndTruncateToolResult`, writes the full text to `config.storage.getToolResultsDir()` on the Harness, and puts that absolute path in the preview header.
5. Hosted `read_file` rejects absolute paths with `normalizeWorkspaceRelativePath`. **The rejection is the correct security boundary**: the producer advertised a reference the consumer can never use.

### Why a Harness-local path can never work in Hosted

- The Harness and Worker filesystems are separate, and the model's file tools reach only the Worker.
- The Harness calls `config.shutdown` at the end of every Turn; the next Turn may run in another process or on another host.
- The request sent to the model is persisted as a snapshot (`prepareModel` → `publishHostedModelRequest` in `hosted-harness-session/turn.ts`). A taking-over Harness replays that snapshot verbatim, so a dead path is frozen into durable data.

### Existing facts

- The original text being truncated is already persisted in the Session Store as a `tool_result` message record, within the 64 KiB `maxInlineResourceBytes` inline limit (stored inline in the database `inline_bytes` column by Java's `JournalResourceWrites`, not written to OSS).
- Option B adds no new storage (neither Harness local disk nor OSS): it reuses the existing Session Store record, avoiding duplicate writes and orphan resource collection risks.
- Message records consist of `message.committed` events plus `contentRef` bodies. `ManagedSessionMessageProjection.project()` rebuilds them without any Harness-local state.
- Journal eviction drops only `message.delta` events of settled Turns and older transaction receipts. It never removes message records, and `project()` does not skip records at compaction points.
- Hosted `read_file` validation already makes a scheme exception for `extension://`, so there is a precedent.

## 2. Goals and non-goals

### Goals

- The model can read the omitted portion of the **original** result in bounded chunks, using a reference valid for the current Session.
- Absolute paths, `..` traversal and cross-Session access stay rejected.
- Hosted never advertises a Harness-local path. When the original cannot be retrieved, the preview shows only the truncation notice and carries no unusable reference.
- References keep working after Harness rotation, a mid-Turn takeover, or a replay of the request snapshot.

### Non-goals

- Shell results over the 64 KiB inline limit. The journal holds only `outputOmitted` and `manifestRef` for them, and the full output lives in the capture; this is tracked separately.
- Absolute paths produced by core tools on the Worker after they spill to the Worker temp directory, for example `web_fetch`'s `Full extracted text saved to:` or MCP truncation.
- Sharing results between parent and child Sessions or between team members: each Session reads only its own results.
- Paths produced when a workflow `agent()` runs local tools on the Harness.

## 3. Options considered

| Option                                                                                                           | Decision               | Reason                                                                                                                                                                                                                               |
| ---------------------------------------------------------------------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A. Only disable local persistence in Hosted and drop the path                                                    | Not adopted on its own | A stopgap that still cannot retrieve the original. Its "never advertise a local path" guarantee is already part of B's fail-closed behavior                                                                                          |
| **B. Core reference resolver plus Hosted `read_file` support for `tool-result://`**                              | **Adopted**            | Reads the original; adds no tool name, so no Session profile or Java contract revision; isolated per Session by construction; never goes through path handling; unaffected by Harness replacement                                    |
| C. A new tool `read_tool_result`                                                                                 | Rejected               | Requires a tool declaration revision on every Hosted Session profile; wide impact                                                                                                                                                    |
| D. Write to a Workspace-relative path                                                                            | Rejected               | The send guard has no channel for writing to the Worker; it would pollute the user's Workspace and affect file-history, deliverables, snapshots and undo                                                                             |
| E. The tool turn pre-stamps the reference on returned Parts with `setToolOutputRecovery`, leaving core unchanged | Rejected               | The symbol is a non-enumerable side channel that spreads and structuredClone drop; Parts rebuilt from records on recovery do not carry it; any path that forgets to stamp silently falls back to local persistence, which fails open |
| F. The send guard stores the original as a separate Session resource                                             | Rejected               | Writes duplicate content, needs its own reference index, and resources no event references risk collection                                                                                                                           |

## 4. Design

### 4.1 Overview

```mermaid
sequenceDiagram
    participant T as HostedWorkspaceToolTurn
    participant S as Session Store
    participant C as core send guard
    participant M as Model
    T->>S: commit tool_result (full output)
    T->>C: request parts
    C->>C: over budget
    C->>T: toolOutputReferenceResolver(callId, content)
    T->>T: find committed tool_result with same callId and digest
    T-->>C: tool-result://<callId>/<digest32> or undefined
    C->>M: preview + "Persisted tool-output artifact: tool-result://..."
    M->>T: read_file(file_path="tool-result://...", offset, limit)
    T->>S: project() and match
    T-->>M: bounded chunk of the original output
```

### 4.2 Core: reference resolver

`ConfigParameters` gains an optional host-supplied parameter:

```ts
toolOutputReferenceResolver?: (input: {
  functionCallId: string | undefined;
  toolName: string;
  content: string;
}) => Promise<string | undefined>;
```

`Config` exposes `getToolOutputReferenceResolver()`. When `finalizeToolResponses` handles `entriesToPersist`:

- **With a resolver**: it calls the resolver and **never** calls `persistAndTruncateToolResult`. A returned string sets `persistedOutputFiles: [ref]`; `undefined` or a thrown error sets `persistedOutputFiles: []`. `[]` reuses the existing decided-empty semantics, so the header falls back to `Tool output truncated.` This fails closed: Hosted never writes to local disk and never advertises a local path.
- **Without a resolver**: behavior is unchanged.

`functionCallId` is the first `functionResponse.id` in the entry. The send guard's entry callId is a synthetic `send-boundary-<uuid>` and cannot be used. `content` is exactly the text passed to `persistAndTruncateToolResult` today: all text slots of the entry joined with `\n\n`.

Core also exports `toolResponseRecoveryText(part: Part): string`, which reuses `collectTextSlots(..., false)` to compute the text a Part would persist. The Hosted producer check and the reader both derive text through it, so the two sides agree by construction.

`recoveryHeader`, `fitText` and the budget checks do not change. When the reference is too long to fit, the existing logic drops the pointer and keeps only the complete truncation notice.

Downstream consumers: the `llm-chat` send guard, `coreToolScheduler`, `agent-loop` and `followup/speculation`. Only Hosted configures a resolver; every other caller is unchanged.

### 4.3 Reference format

`tool-result://<encodeURIComponent(callId)>/<first 32 hex characters of sha256(content)>`

- A callId is deduplicated only within one Session and can restart at `call_qwen_1`. The 128-bit digest identifies the result uniquely and proves that the bytes read are the ones truncated.
- Parsing is strict: callIds use canonical RFC 3986 percent-encoding (also encoding `! ' ( ) *`), and reject `.`, `..`, control characters, and lengths outside 1..256; it must match `^tool-result://([A-Za-z0-9\-._~%]+)/([0-9a-f]{32})$`, and re-encoding the decoded callId must reproduce the input (canonical form). Case variants such as `TOOL-RESULT://` are also intercepted as candidates and rejected without falling back to path normalization.
- Two results in one Session with the same callId and the same content read back identical bytes and can be treated as the same result.

### 4.4 Hosted producer

`runHostedHarnessTextTurn` passes `toolOutputReferenceResolver` through the `loadCliConfig` host policy (forwarded by `support/config/config.ts`, the same way as `localToolsDisabled`). The resolver delegates to `HostedWorkspaceToolTurn.toolResultReference(input)` and returns `undefined` when there is no tool turn.

`toolResultReference` returns a reference only when it can prove the original is retrievable and this Turn actually exposes `read_file` (not `confined`, not `memoryOnly`, `read_file` is in `advertised`, and not excluded by `allowedToolNames`):

1. Compute `digest = sha256(content)`.
2. Look up committed `tool_result` Parts by callId. A Part matches only if `sha256(toolResponseRecoveryText(part)) === digest`:
   - First check the in-memory table this Turn records on `commit('tool_result', ...)` (callId → Part[]). This is the common path; it does no I/O and does not force out commits held by `batchWithNext`.
   - On a miss, check `this.session.sink.project()`. This covers paths that rebuild the request from records, such as `resumeFromToolResults`.
3. A match returns `tool-result://…`; otherwise the result is `undefined`.

The lookup lives in one shared function in a new file, `packages/serve/src/hosted-tool-result-reference.ts`, which the reader calls too.

### 4.5 Hosted reader: `read_file`

**Validation** (at the existing file_path validation in `hosted-workspace-tool-turn.ts`):

- Only when `call.name === 'read_file'` and `file_path` starts with `tool-result://` (case-insensitively) does the reference validation branch run: it parses strictly per 4.3 and rejects `extension_source`, unknown keys, non-`null` `pages`, and invalid `offset`/`limit`.
- A parse failure returns a specific validation error. It never falls back to `normalizeWorkspaceRelativePath` and is never dispatched to the Worker.
- `write_file` and `edit` explicitly reject `tool-result://` (including case variants) so `normalizeWorkspaceRelativePath` cannot normalize it to `tool-result:/...` and create a matching Workspace directory.

**Classification and routing**:

- `HostedPreparedRequest` gains `toolResult?: boolean`, and `resumeSavedNativeBatch` restores that flag from the saved input.
- It joins `skipsRuntimeBroker`, is excluded from `isHostedReadOnlyBrokerRequest`, and skips unnecessary Runtime warmup/acquire and diagnostic workspace context reads, so it never reaches the Runtime broker or the Worker.
- Classification uses the final input. If a PreToolUse Hook rewrites `file_path` to `tool-result://`, reclassification routes it to the in-Harness reader; if a PreToolUse Hook rewrites `tool-result://` to a Workspace path while no Runtime is acquired yet, the turn acquires the Runtime after `decideHookInputs` before dispatch.
- The in-Harness read path stamps `executionStatus` (`success` or `error`) on the response, and `completeHookResults` treats that as dispatch evidence for `PostToolUse` / `PostToolUseFailure`.

**Execution** (an in-Harness branch in `executeNativeToolCall`, modeled on the memory branch):

1. Find the original with the shared function from 4.4.
2. Split it into lines. Lines longer than 2,000 characters are split every 2,000 characters into virtual lines, so single-line JSON can also be paged.
3. Starting at `offset` (zero-based line, default 0), read up to `limit` lines (by default up to the character cap). The cap is `min(8000, max(256, floor(toolOutputBudget / 2)))`, and at least one line is returned. Even with worst-case JSON escaping (6 bytes per character), 8,000 characters is about 48 KB and always fits the 64 KiB inline limit, so no shrink-and-retry loop is needed. Half the budget keeps the read result itself from being cut again by the send guard.
4. Output is `Lines <a>-<b> of <N> from tool-result://…[; next offset: <b>]` followed by the text.
5. A miss returns the tool error `This tool-result reference is not available in this Session. Rerun the original tool with narrower output if needed.` and discloses nothing else.
6. The result is wrapped with `convertToFunctionResponse`, checked with `messageFitsInline`, then committed with `commit('tool_result', ...)`.

**Recovery**: when a batch is re-driven, the branch first looks in the journal for an already committed result with the same callId and tool name, as the memory branch does, and reuses it. A read is a pure function, so even a recomputation gives the same result.

**Prompting**: update the `file_path` description in `hosted-workspace-file-tools.ts` to say that a `tool-result://` reference from a truncated tool result may be passed exactly as shown, paged by line with `offset` and `limit`.

**Approvals and rules**: `read_file` is pre-approved in every approval mode, and that stays as is. Permission rules are still evaluated against the call input: a tool-level `Read` deny rule still applies, while path rules such as `Read(src/**)` do not match `tool-result://`. The content is this Session's own earlier tool result, which the model has already seen, so exposure does not grow.

### 4.6 Security and isolation

- Lookups search only this Session's projection and this Turn's in-memory table, so cross-Session access is impossible by construction. Another Session presenting the same reference gets "not available".
- A reference is not a path and never reaches a filesystem API, so traversal does not apply.
- Rejection of absolute paths, `..` and Windows drive letters is not relaxed.
- Returned content is checked against the digest, so a tampered or mismatched result is never read.

### 4.7 Harness replacement and recovery

| Scenario                                         | Behavior                                                                                                                                     |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| The next Turn runs on another Harness            | The reader gets the original from the Session Store projection                                                                               |
| A mid-Turn takeover replays the request snapshot | The reference in the snapshot depends only on Session data; if the new Harness truncates again, it computes the same deterministic reference |
| Journal eviction or context compaction           | Message records are not evicted, and `project()` does not skip records at compaction points, so the original stays readable                  |
| The Session is deleted                           | Results disappear with the Session, as expected                                                                                              |

## 5. Compatibility and rollout

- This change ships the reader and producer together in one PR.
- During a rolling upgrade where old and new Harness versions coexist, a `tool-result://` reference advertised by a new Harness and routed to an old Harness is rejected by the old Harness as an invalid path, degrading cleanly to "not retrievable" with no privilege escalation. Operators requiring zero degradation across a mixed-version rollout can deploy the serve reader ahead of enabling the core resolver wiring.
- No change to Java, Session profile revisions, the Session Store schema, or the `read_file` parameter schema.

## 6. Validation plan

- **Core unit tests** (`tool-response-finalizer`):
  - With a resolver, persistence is never called and the header uses the returned reference.
  - When the resolver returns `undefined` or throws, the header is `Tool output truncated.` and contains no path.
  - The resolver receives the real `functionResponse.id`, not the synthetic callId.
  - `toolResponseRecoveryText` matches the persisted content, including the plan-mode protected prefix and the `error` field.
  - Without a resolver, behavior is unchanged (regression).
- **Serve unit tests**: in a new topic file (for example `hosted-workspace-tool-turn.tool-result-reference.test.ts`) rather than appended to the existing large files:
  - Absolute paths and `..` stay rejected; `write_file` and `edit` do not accept `tool-result://`.
  - A valid reference reads line 600 byte-for-byte identical to the original output; `next offset` is correct; an overlong single line can be paged.
  - A second Session using the same reference fails.
  - When callIds restart at `call_qwen_1`, the digest tells the two results apart.
  - The Runtime broker is never called.
  - A re-driven batch reuses the committed read result.
  - When committed and sent content differ, the producer returns `undefined`.
  - After a new tool turn instance replays the request snapshot, the reference still resolves.
- **E2E** (`.qwen/e2e-tests/`): follow the issue's reproduction on a deployment with separate Harness and Worker filesystems: `toolOutputBatchBudget=8192`, 1,200 lines of random output, ask for row `0600` without rerunning the command, then verify isolation with a second Session.

## 7. Affected files

| File                                                        | Change                                                                                                                      |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `packages/core/src/config/config.ts`                        | `toolOutputReferenceResolver` parameter and getter                                                                          |
| `packages/core/src/tools/tool-response-finalizer.ts`        | Call the resolver with no local-persistence fallback; export `toolResponseRecoveryText`                                     |
| `packages/serve/src/support/config/config.ts`               | Host policy passthrough                                                                                                     |
| `packages/serve/src/hosted-harness-model.ts`                | Wire the resolver; add `toolResultReference` to the `toolTurn` Pick type                                                    |
| `packages/serve/src/hosted-tool-result-reference.ts` (new)  | Reference format and parse, lookup, paging                                                                                  |
| `packages/serve/src/hosted-workspace-tool-turn.ts`          | Validation, `toolResult` classification, execution branch, recovery reuse, in-memory table on commit, `toolResultReference` |
| `packages/serve/src/hosted-workspace-tool-turn-parallel.ts` | Exclude from the read-only broker concurrency group                                                                         |
| `packages/serve/src/hosted-workspace-file-tools.ts`         | Update the `file_path` description                                                                                          |

Core production changes total ~77 lines (including comments and types). That falls under Tier 2 in AGENTS.md and requires maintainer review.

## 8. Acceptance criteria and open questions

### Acceptance criteria

- In a Hosted Session, results truncated by the send guard never contain a Harness-local path.
- The model can pass the reference from the preview unchanged to `read_file` and read the original result in chunks, byte-for-byte identical to the original output.
- Another Session cannot read the result; absolute paths, `..` and paths outside the Workspace stay rejected.
- The reference still works after Harness rotation or a Turn takeover.
- When the original cannot be retrieved, the preview contains only `Tool output truncated.`

### Open questions

1. For very long Sessions, does running `project()` on each read need a callId index? Measure first, then decide.
2. Whether to extend reads to Shell results over the 64 KiB inline limit through the capture's `readRange` (see non-goals).
3. Absolute paths outside the Workspace produced by core tools on the Worker (see non-goals) need a separate issue.
