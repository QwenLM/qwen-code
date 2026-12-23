# Inbox Agent phase 1 V2-E2: read-only workspace tool ceiling

[English](inbox-agent-phase1-v2-e.md) | [简体中文](inbox-agent-phase1-v2-e.zh-CN.md)

## Goal and capability boundary

V2-E2 extends the [V2-A](inbox-agent-phase1-v2-a.md)–[V2-D](inbox-agent-phase1-v2-d.md) private native restricted execution stack with a second tool ceiling level, `read-only-workspace`, enabling deterministic, bounded, in-process workspace code inspection without exposing ordinary tools, hooks, MCP servers, shell execution, approvals, file writes, network access, or sub-sessions.

- **Public vs. private boundary (strictly separated, never downgraded):**
  - Public `session/prompt` continues to accept only `_meta: { "qwen.toolCeiling": "deny-all-tools" }`. Passing `"read-only-workspace"` or any other value on public `session/prompt` is rejected with JSON-RPC `-32602` (`Invalid params`) before generation or stream dispatch.
  - Only the trusted private RPC `qwen/control/session/restrictedTurn` (used by V2-B/C/D restricted threads) accepts an optional `ceiling?: "deny-all-tools" | "read-only-workspace"` field (defaulting to `"deny-all-tools"` when omitted). Invalid ceiling values, `undefined` own keys, or unexpected extra parameters are rejected with `-32602`.
  - `runRestrictedTurn` validates the ceiling and forwards it exclusively through `RestrictedTurnCapture.ceiling` into `tool-ceiling.ts`, keeping `Session.ts`, `acpAgent.ts`, `server.ts`, and `session-control-plane.ts` untouched (zero net growth on oversized files).
- **Honest production gating retained:**
  - `supports(workspaceId, 'dispatch_playbook', ...)` and `supports(workspaceId, 'resume_session', ...)` remain unconditionally `false` in production. Existing PR maintenance playbooks require code/git write actions, and read-only threads must never masquerade as write-capable executors.

## Deterministic in-process read-only tool executor

`packages/cli/src/acp-integration/session/restricted-readonly-tools.ts` implements an isolated, in-process tool loop that never invokes `coreToolScheduler`, `ToolRegistry`, hooks, MCP servers, shell subprocesses, approval prompts, file writes, network clients, or sub-sessions:

- **Fixed 4-tool allowlist:** Only `read_file`, `list_directory`, `glob`, and `grep_search` are declared to the model and accepted by the executor. Any tool call outside this allowlist (for example `write_file`, `edit`, `run_shell_command`, `web_fetch`) — even when batched alongside a permitted tool — immediately fails closed before executing any tool in that step.
- **Strict workspace containment and path safety:**
  - Every requested path is resolved against the canonical `realpathSync(workspaceCwd)` root and checked lexically and segment-by-segment via `lstatSync` + `realpathSync`.
  - Relative `..` escapes, out-of-workspace absolute paths, escaping file or intermediate directory symlinks, broken symlinks, and non-regular entries (FIFOs, sockets, block/character devices) are rejected fail-closed.
  - Regular file reads open the canonical path with `O_RDONLY | O_NONBLOCK | O_NOFOLLOW` and re-verify `fstatSync(fd).isFile()` and bounded `readSync` to prevent TOCTOU symlink swaps and FIFO hangs.
  - Sensitive environment files (`.env`, `.env.*`, `.envrc` — excluding `.env.example`, `.env.sample`, `.env.template`) and `.git` internal paths (`.git`, `.git/config`, `.git/credentials`, `.git/hooks`, `.git-credentials`, and nested `.git/*`) are denied on both lexical and resolved realpath targets, and omitted from directory listings and recursive walks.
  - Recursive walks (`glob`, `grep_search`) never follow symlinks, reject patterns containing leading `/` or `..` segments, skip binary files (NUL byte detection), skip common generated/vendor directories (`node_modules`, `.git`, `dist`, `build`, etc.; the skip list applies to explicit `path` roots as well as nested directories), and skip oversized directories (`> 1,000` direct entries). Directories are enumerated incrementally with `opendir`, reading at most each directory's scan cap plus one overflow probe; entries read from skipped oversized directories count toward the global `5,000`-entry walk budget, and only bounded candidate sets are sorted. When the remaining global walk budget cannot cover a directory's scan (including its overflow probe), that directory is conservatively dropped whole even if it contains matching files.
- **Bounded execution (fail closed on budget violation):**
  - Maximum tool-calling iterations per turn: `6` (`RESTRICTED_READONLY_LIMITS.maxIterations`).
  - Maximum tool calls per model response: `8` (`maxToolCallsPerStep`).
  - Maximum single file read size: `64 KiB` (`maxFileBytes`); `read_file` fails closed above `64 KiB`, while `grep_search` skips oversized files.
  - Maximum cumulative tool result bytes per turn: `256 KiB` (`maxTotalToolResultBytes`).
  - Directory listing cap: `200` returned entries (`maxDirEntries`, scan cap `1,000`, enumerated incrementally with at most one overflow probe); walk cap `5,000` entries / depth `16`; `glob` cap `200` matches; `grep_search` cap `100` matches (`500` chars/line), reporting `truncated: true` after observing a match beyond the cap or whenever the underlying walk was itself truncated before all candidates were examined; regex/glob pattern length cap `256`.
  - Exceeding iteration, call-count, file-size, or cumulative byte limits, receiving a forbidden tool or secondary-candidate tool call, receiving a `providerCompletion.toolCallOutput` response with no converted tool parts (legacy `function_call` or a secondary raw choice), receiving a candidate finish reason other than `STOP` or with `providerCompletion.explicitFinishReason === false` (for example `MAX_TOKENS`, `SAFETY`, explicit `FINISH_REASON_UNSPECIFIED`, or a missing/`null` finish reason), or receiving an empty final text answer fails closed immediately (`RequestError -32000`), commits no partial chat history, and produces no `completedTurn` proof.

## Clean transcript and V2-C cold restore compatibility

All read-only tool calls and responses live strictly in memory inside `runReadOnlyWorkspacePrompt`. Only when the model finishes with a non-empty plain-text answer whose candidate finish reason is `STOP` (and `signal` is not aborted) does the turn commit a single plain-text `(user, assistant)` pair to `chat.addHistory`, `recordUserMessage`, and `recordAssistantTurn` (with aggregated token usage), emit the answer, and mark `restricted.generated = true` so `Session.ts` records the native `turn_result` (`turnId !== promptId`, `state: 'completed'`, `stopReason: 'end_turn'`).

Restricted read-only turns reject an omitted or `null` provider `finish_reason` through the converter's `providerCompletion.explicitFinishReason` fact in addition to requiring a `STOP` candidate: the OpenAI converter keeps its legacy `STOP` normalization for ordinary sessions while recording whether the raw provider finish reason was explicitly present, and the read-only loop fails closed when that flag is false.

Because no `tool_use` or `tool_result` records enter the persisted JSONL transcript or `apiHistory`, V2-C cold restore (`restricted-worker.ts` `history()`) continues to validate the restored session with zero relaxation and zero model generation.

## V2-B / V2-C / V2-D plumbing

- **`restricted-turn.ts`:** Accepts optional `ceiling?: 'deny-all-tools' | 'read-only-workspace'` (default `'deny-all-tools'`), persists `ceiling` in the exclusive `0600` claim and settled turn record, passes `ceiling` to `qwen/control/session/restrictedTurn`, verifies the native `turn_result` and prompt ledger, and remains backward-compatible with legacy records written without `ceiling` (resolved as `'deny-all-tools'` on read).
- **`restricted-thread.ts`:** `openRestrictedThread(...).run` accepts optional `ceiling` (default `'deny-all-tools'`), and exposes `runReadOnly` as an explicit convenience wrapper for `ceiling: 'read-only-workspace'`.
- **`restricted-runtime.ts`:** Preserves `runToolFreeTurn` (strictly enforcing `'deny-all-tools'`) and adds internal `runReadOnlyTurn` (strictly enforcing `'read-only-workspace'`) under the same authorization, generation guard, model fingerprint, idle timer, and concurrency controls.

## Risks and explicit boundaries

- This is an in-process deterministic capability ceiling, not an OS container or kernel sandbox; the daemon, CLI bundle, local filesystem permissions, and model provider remain inside the trust boundary.
- Read-only workspace inspection can read non-sensitive source files inside the authorized workspace and transmit excerpts to the configured inherited OpenAI-compatible model endpoint; callers must explicitly opt in via the private `read-only-workspace` ceiling.
- `grep_search` evaluates model-supplied regular expressions synchronously line-by-line with no per-match timeout; a catastrophically backtracking pattern can block the disposable restricted worker indefinitely for that turn, which is terminated only by discarding the worker (the inherited model endpoint is inside the trust boundary, and the model is granted no write, shell, or network tools).
- Failed turns still write `Session.ts`'s error `turn_result` record to the transcript, so V2-C cold restore intentionally refuses to reopen a thread after a failed turn without manual reconciliation.
- `dispatch_playbook` and `resume_session` remain closed in production until a dedicated read-only investigation playbook / contract (or explicitly authorized worktree write path) is introduced in a follow-up slice.

## Verification and acceptance criteria

- **Unit tests:** `restricted-readonly-tools.test.ts`, `restricted-readonly-tools.bounds.test.ts`, `tool-ceiling.test.ts`, `restricted-turn.test.ts`, and `restricted-runtime.test.ts` cover all 4 tools, path traversal, out-of-workspace absolute paths, symlink escapes, FIFOs, `.env`/`.git` denials vs `.env.example`/`.sample`/`.template` allowances, forbidden tools (`write_file`, `edit`, `run_shell_command`, `web_fetch`), iteration/call-count/single-file/cumulative-byte limits, non-`STOP` finish reasons (including `MAX_TOKENS`, explicit `FINISH_REASON_UNSPECIFIED`, and missing), exact-cap vs cross-file `grep_search` truncation, bounded directory enumeration including the 4,999/5,000-entry budget boundary, explicit-path vendor directory skipping, pinned limit constants, public `session/prompt` rejection of `read-only-workspace`, mid-loop cancellation without history pollution, legacy record compatibility, and `supports === false` for `dispatch_playbook`/`resume_session`; the read-only loop also checks `providerCompletion.explicitFinishReason === false` to reject converter-coerced missing/`null` finish reasons while ordinary sessions keep legacy defaulting.
- **Isolated bundled process E2E:** `restricted-readonly.process.test.ts` spawns the freshly bundled `dist/cli.js --inbox-restricted-worker` against a temporary Git repo containing decoy `.env`, external symlink, `QWEN.md`, and `SessionStart` hook/MCP counters with a loopback OpenAI model server, verifying multi-step `list_directory`/`glob`/`grep_search`/`read_file` diagnosis, real `turnId !== promptId` + `completedTurn` proof, clean cold restore with zero model calls, follow-up `deny-all-tools` turn continuity, immediate fail-closed rejection (no proof) on escaping symlink / `run_shell_command` / `.env` / `.git/config`, `finish_reason: "length"` truncated, `finish_reason: "error_finish"` non-streaming error, omitted `finish_reason`, and `finish_reason: null` answers, and zero hook/MCP activation.
- **Gates:** Full workspace `npm run build`, `npm run typecheck`, `npm run bundle`, focused `vitest` suites with zero skips, ESLint/Oxlint/Prettier on touched files, and `node scripts/ts-file-size-ratchet.mjs` zero regressions.
