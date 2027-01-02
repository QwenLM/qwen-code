# Auto Mode Long-Session User Intent Preservation

[English](auto-mode-long-session-intent.md) | [简体中文](auto-mode-long-session-intent.zh-CN.md)

## Problem and scope

Auto mode's permission classifier receives only the last `MAX_TRANSCRIPT_MESSAGES` (40) entries from `LlmClient.getHistoryTail(MAX_TRANSCRIPT_MESSAGES, false)`. In long multi-step sessions, a single user task routinely triggers more than 40 `model` tool-call and `user` tool-result turns. Once the initial task prompt and earlier user constraints scroll past the 40-message tail, the classifier sees only recent tool calls and has no record of what the user asked for — leading to false blocks on explicitly requested work.

Simply widening `MAX_TRANSCRIPT_MESSAGES` (for example from 40 to 200) would inflate classifier latency, token cost, and prompt-injection exposure while still scrolling off in longer runs. This change preserves a strictly bounded, sanitized snapshot of **real out-of-window original user messages** ahead of the existing 40-message transcript window without altering model routing, denial copy, classifier system prompts, or the existing `MAX_TRANSCRIPT_MESSAGES` tail window behavior.

## Goals and non-goals

### Goals

- Preserve the user's initial out-of-window task request plus the most recent out-of-window user follow-ups/constraints/revocations under strict entry and character budgets.
- Guarantee that only genuine original user input enters the out-of-window snapshot; never promote assistant text, compaction summaries, tool results (`functionResponse`), auto-memory snapshots, unredacted `<ask_user_reply>` payloads, system reminders, hook contexts, task notifications, agent envelopes, or cross-session messages as user authorization.
- Present retained out-of-window messages in strict chronological order with explicit ordinal, omission, and supersession labels so the classifier can tell earliest task goals from newer narrowing or revoking instructions (both out-of-window and inside the recent 40-message window).
- Cover both `CoreToolScheduler` and ACP `Session` through the shared `prepareAutoModeEvaluation` / `evaluateAutoMode` path without breaking existing test doubles that omit the new history method.
- Keep `MAX_TRANSCRIPT_MESSAGES = 40` and all existing `classifier-transcript.test.ts` behavior unchanged when `earlierUserIntent` is omitted or empty.

### Non-goals

- Changing classifier model selection, fallback routing, timeouts, denial copy, or `system-prompt.ts`.
- Retaining out-of-window assistant replies, tool outputs, or host-confirmed `ask_user_question` answers outside the recent window.
- Retaining the exact original user prompt across chat compaction, or changing classifier behavior outside the paths listed below.

## Design

### 1. Out-of-window slice and compaction-prefix boundary

Given full session history `history` of length `L` and `recentWindowSize = MAX_TRANSCRIPT_MESSAGES` (40):

- The effective window is clamped to `Math.min(floor(recentWindowSize), MAX_TRANSCRIPT_MESSAGES)` so a caller passing a larger value can never create a gap between the extracted prefix and the hardcoded 40-message transcript slice.
- When `L <= windowSize` or `recentWindowSize <= 0` (or non-finite), there are no out-of-window entries and extraction returns an empty snapshot (`EMPTY_EARLIER_USER_INTENT`).
- Otherwise, `windowStart = L - recentWindowSize` is exact and complementary to `getHistoryTail(recentWindowSize, false)` (`[windowStart, L)`): zero overlap and zero gap.
- `startIndex = getStartupContextLength(history, { includeCompressed: true })` is computed against the **full** `history`, not the truncated prefix. This handles the boundary case where a compressed-history summary at index 1 sits before `windowStart` while its paired model acknowledgment sits inside the tail (e.g. `L = 42`): computing on full `history` still recognizes the entire compressed prefix and excludes the model-authored `<state_snapshot>` summary.
- The snapshot carries `earliestOrigin` provenance (`'session-start' | 'compacted-prefix' | 'truncated-history'`): comparing `getStartupContextLength(history)` (startup reminder only) with the compressed-aware start length distinguishes a true session start from a skipped compaction prefix; bounded callers such as hosted `qwen serve` pass `{ historyTruncated: true }` when their map omitted earlier accepted inputs, and pass `{ historyStartsAtCompaction: true }` when the projected head is a `chat_compression` record whose summary was dropped from the message array. Compaction provenance takes precedence over history truncation. Only a true `session-start` may label ordinal 1 as the initial user request; compacted or truncated histories render it as the earliest available out-of-window user message with the reason.
- Extract text only from `history[startIndex .. windowStart - 1]`. For earlier `ask_user_question` calls, check for matching replies by name and ID, including in the recent window. Once the call leaves the window the classifier cannot show the pair. A successful reply therefore discards preceding candidates so that a possible refusal cannot revive an older grant. Cancelled or failed replies leave candidates unchanged. Subsequent user messages retain their original ordinals.

### 2. Genuine user input filtering and sanitization

An entry in `[startIndex, windowStart)` is rejected up front if:

- `entry.role !== 'user'` or `entry.parts` is empty;
- `isSystemReminderContent(entry)` (startup context, reminder-only turns, memory catalog turns);
- `isApiHistoryDirectoryContext(entry)` (workspace directory change notices and trees);
- `isApiHistoryDeliveredNotificationTurn(entry)` or `isDeliveredNotificationTurn(entry)` (background task/agent notification turns);
- `isAgentEnvelopeContent(entry)` (multi-agent `<agent_message>` / `<agent_mention>` turns).

For remaining `user` entries, parts are scanned in order (stopping at `REATTACH_BOUNDARY_METADATA`, which starts the volatile trailing image-reattach region). A part is skipped if:

- `part.thought === true` or `typeof part.text !== 'string'` (dropping `functionResponse`, `functionCall`, `inlineData`, `fileData`, etc.; no tool payload is copied into the snapshot);
- It carries synthetic/system `partMetadata`: `AUTO_MEMORY_SNAPSHOT_METADATA`, `AUTO_MEMORY_RECALL_METADATA`, `PERMISSION_CONTEXT_METADATA`, `DATE_REMINDER_METADATA`, `TEXT_ATTACHMENT_METADATA`, or live-conversation context (`isLiveContext`);
- It falls inside a multipart `@` reference. Skip the files through the final file terminator, and each MCP resource through the closing line with the same label and nonce, including any truncation notice. Preserve typed text before and after the reference.
- Its text is a wrapped non-user envelope: `<system-reminder>` (`isWrappedSystemReminderPart`), `<qwen:user-prompt-submit-context>`, `<qwen:async-hook-context>`, `<task-notification>`, `<agent_message>` / `<agent_mention>`, `<cross_session_message>` peer/controller envelopes, `<qwen:session-references>`, cleared-media placeholders (`isClearedMediaPlaceholder`), attached-file reference payloads (`File: <uri>\n...`, `--- Content from referenced files ---`, `Content from <file>:\n`), or metadata-stripped auto-memory catalog snapshots (`Current memory catalog (full snapshot; ...)`). Attached text resources and unmarked embedded-context parts never become user authorization.

Surviving text parts are cleaned via:

1. `stripClosedSystemReminderBlocks(text)` to remove complete IDE-prepended `<system-reminder>...</system-reminder>` blocks embedded in the same text part without truncating genuine user prose that mentions an unclosed `<system-reminder>` literal. Non-user envelope checks are then evaluated on the trimmed remainder (both verbatim and after stripping any optional `[User message received during tool execution]:` prefix), preventing a leading reminder or mid-turn delivery label from bypassing envelope exclusion. The sanitizer imports producer-owned tags/prefixes and predicates (`SYSTEM_REMINDER_OPEN/CLOSE`, `isSessionReferencesPartText`, `CLARIFICATION_OMITTED_PLACEHOLDER`, `EARLIER_USER_INTENT_TAIL_PREFIX`, `AUTO_MEMORY_SNAPSHOT_PREFIX`, `TEXT_ATTACHMENT_METADATA`) rather than keeping local literal copies.
2. `redactAsyncUserReplies(text)` so `<ask_user_reply>` blocks are replaced with the shared `CLARIFICATION_OMITTED_PLACEHOLDER`. If a part contained `<ask_user_reply>` and nothing substantive remains after removing the redaction placeholder and optional `[User message received during tool execution]:` prefix, the part is dropped rather than consuming an intent slot.

Because filtering is part-level rather than dropping any entry containing `functionResponse`, genuine mid-turn user messages merged onto a tool-result entry (for example, a mid-execution `"stop, do not push"` constraint) are preserved while the `functionResponse` payload is discarded.

### 3. Selection, budgets, and chronological ordering

All retained entries are strictly bounded by exported constants in `classifier-transcript.ts`:

- `MAX_EARLIER_USER_INTENT_MESSAGES = 4`: select the earliest eligible out-of-window user message plus up to `3` most recent out-of-window user messages (latest constraints/revocations). This bounds the candidate set, not a guaranteed retained count: the total character budget below may drop lower-priority candidates (for example, an entry that does not fit after newest-first allocation), and any resulting gap is marked explicitly in the rendered block.
- `MAX_EARLIER_USER_INTENT_ENTRY_CHARS = 1_200`: each entry is bounded in code-point-safe fashion (never splitting a UTF-16 surrogate pair) by keeping a head slice and a tail slice joined by `…[truncated N chars]` inside the limit, so both opening instructions and trailing constraints survive while `entry.text.length <= 1_200`.
- `MAX_EARLIER_USER_INTENT_TOTAL_CHARS = 3_600`: total text across retained entries never exceeds 3,600 characters. When budget trimming is needed, allocation prioritizes the **newest** out-of-window message first, then the **initial** task request, then intermediate follow-ups from newest to oldest, and finally re-sorts selected entries strictly by ascending `ordinal`. Because `3 * 1_200 = 3_600`, the initial request and the two most recent out-of-window constraints always fit simultaneously even at maximum per-entry length.

### 4. Chronological labeling and transcript projection

`buildClassifierContents` accepts an optional 5th parameter `earlierUserIntent?: EarlierUserIntentSnapshot`.

- When omitted or empty, output is byte-identical to existing behavior.
- When non-empty, `formatEarlierUserIntentContent` runs a defense-in-depth sanitization/budget pass (re-applying redaction, rejecting empty/placeholder-only items, sorting by ascending `ordinal` and normalizing duplicate ordinals, and enforcing per-entry and total caps) and prepends a single `role: 'user'` message before the recent 40-message window:
  - Header states that the block contains earlier user messages before the recent transcript window in chronological order, and that later user messages — either later entries in this block or messages in the recent transcript below — supersede earlier ones when narrowing, updating, or revoking scope.
  - Each retained item carries an explicit ordinal and role label (`[1 of N — initial user request (earliest)]`, `[k of N — later out-of-window user message]`, `[N of N — most recent out-of-window user message (supersedes earlier out-of-window messages if conflicting)]`). Ordinal 1 uses the initial-request wording only for `earliestOrigin === 'session-start'`; a compacted or truncated history renders `[1 of N — earliest available out-of-window user message (earlier history was compacted|truncated)]`. Every rendered user line is quoted with `> ` so untrusted content can never sit at marker position; label/omission/quote/tail/truncation constants and builders are exported from `classifier-transcript.ts` for the eval oracle.
  - Any gap between retained ordinals (before the first entry, between entries, or after the last) emits an explicit omission notice (`[... M earlier user message(s) omitted between #a and #b; do not assume earlier permissions remained unchanged ...]`). A mid-entry truncation marker (`…[truncated N chars]`) and any embedded tail sentinel are treated as fail-closed gaps by the parser.
  - Footer closes the earlier block and marks that the recent transcript window follows below and is newer than all messages above.

### 5. Runtime wiring (`LlmChat`, `LlmClient`, `autoMode`, `classifier`) and compatibility

- `LlmChat.getEarlierUserIntent(recentWindowSize = MAX_TRANSCRIPT_MESSAGES)` calls `extractEarlierUserIntent(this.history, recentWindowSize)` in place with zero deep cloning of tool results or model turns.
- `LlmClient.getEarlierUserIntent(recentWindowSize)` returns `EMPTY_EARLIER_USER_INTENT` when `!this.isInitialized()` and otherwise forwards via optional chaining `this.getChat().getEarlierUserIntent?.(recentWindowSize) ?? EMPTY_EARLIER_USER_INTENT`, so uninitialized clients and mock chats without the method never throw.
- `prepareAutoModeEvaluation` reads `messages = llmClient?.getHistoryTail(MAX_TRANSCRIPT_MESSAGES, false) ?? []` and `earlierUserIntent = llmClient?.getEarlierUserIntent?.(MAX_TRANSCRIPT_MESSAGES)` synchronously against the same history snapshot (returning `earlierUserIntent` when non-empty and keeping test doubles without `getEarlierUserIntent` fully compatible).
- **Covering both `CoreToolScheduler` and ACP `Session`**: `tool-call-permission.ts` spreads `...classifierCtx` from `prepareAutoModeEvaluation` directly into `evaluateAutoMode`, forwarding `earlierUserIntent` explicitly. The ACP session Auto-approval helper (`session-auto-approval.ts`) similarly destructures `{ actionFingerprint, fallback, ...classifierCtx }` and spreads `...classifierCtx` into `evaluateAutoMode`, so both production paths forward `earlierUserIntent` explicitly with no hidden side channel. Callers that construct `evaluateAutoMode` inputs from only `messages` must forward `earlierUserIntent` themselves.
- `EvaluateAutoModeInput` and `ClassifierInput` both accept optional `earlierUserIntent?: EarlierUserIntentSnapshot`, and `classifyAction` forwards it unchanged as the 5th argument to `buildClassifierContents`.
- Hosted `qwen serve` permission classification (`hosted-harness-model.ts`) computes `extractEarlierUserIntent(classifierMessages, MAX_TRANSCRIPT_MESSAGES, { historyTruncated, historyStartsAtCompaction })` over the exact message array it passes to `classifyAction`, closing the same long-session gap for served sessions. `historyStartsAtCompaction` is true when the projected head is a `chat_compression` record (dropped from `classifierMessages`); it takes precedence over `historyTruncated` so a hosted session compacted from a mid-conversation point never labels the oldest surviving message as the initial request. Its transcript projection retains `ask_user_question` `functionResponse` parts for unanswered-question clearing and also renders bounded `Host-confirmed user answer` parts from assistant question calls and non-error replies at the result position (newest `MAX_TRUSTED_USER_ANSWER_CALLS`, within `MAX_TRUSTED_USER_ANSWERS_TOTAL_CHARS`), so in-window and cross-window answers survive `buildClassifierContents` without widening the 40-message window; `extractEarlierUserIntent` skips pre-rendered trusted-answer parts when collecting general user text. It filters historical `loop:` user records out of the classifier transcript (the current tick's prompt remains available for its own check and tail context) so model-authored loop prompts cannot enter earlier intent. `readHostedClassifierUserText` keeps the session's first accepted input (and first genuine hosted user input) alongside the newest `MAX_TRANSCRIPT_MESSAGES + MAX_EARLIER_USER_INTENT_MESSAGES` accepted inputs and exposes a non-enumerable `historyTruncated` flag when older map entries were omitted.

## Files affected

- `packages/core/src/permissions/classifier-transcript.ts`: constants, types, clamped `extractEarlierUserIntent`, defense-in-depth `formatEarlierUserIntentContent`, optional 5th parameter on `buildClassifierContents`, exported sanitizer for the offline classifier, and shared `EARLIER_USER_INTENT_TAIL_PREFIX`.
- `packages/core/src/services/session-reference-context.ts`: exports the producer-owned `isSessionReferencesPartText` predicate.
- `packages/core/src/memory/request-context.ts`: exports `AUTO_MEMORY_SNAPSHOT_PREFIX` for shared consumers.
- `packages/core/src/permissions/trusted-user-answers.ts`: exports `CLARIFICATION_OMITTED_PLACEHOLDER`.
- `packages/core/src/core/llm-chat.ts`: `getEarlierUserIntent` reading `this.history` in place.
- `packages/core/src/core/client.ts`: `getEarlierUserIntent` forwarding with mock-chat fallback.
- `packages/core/src/permissions/classifier.ts`: optional `earlierUserIntent` on `ClassifierInput` forwarded to `buildClassifierContents`.
- `packages/core/src/permissions/autoMode.ts`: `earlierUserIntent` on `EvaluateAutoModeInput`, `prepareAutoModeEvaluation` capture, forwarding to `classifyAction`.
- `packages/core/src/permissions/classifier-transcript.intent.test.ts`: focused unit & integration tests covering extraction, window clamping, head+tail bounded oversized entries with surrogate safety, no-clone/no-mutation reads, security exclusions (including producer-rendered session references), redaction, budgets, chronological revocation, `LlmChat`/`LlmClient`, shared `prepareAutoModeEvaluation -> evaluateAutoMode` forwarding, and missing-method test doubles.
- `packages/core/src/permissions/classifier-transcript.references.test.ts` checks both the snapshot and the rendered transcript using real file and MCP producers.
- `packages/core/src/core/tool-call-permission.test.ts`: drives the real `evaluateToolCallInAutoMode` wrapper against a >40-message history and asserts the classifier request begins with the earlier-user-intent block. ACP `session-auto-approval.ts` is unchanged in this PR and relies on spreading the prepared classifier context (structurally covered).
- `packages/serve/src/hosted-harness-model.ts` & `packages/serve/src/hosted-harness-model.long-session-intent.test.ts`: hosted `qwen serve` permission classifier forwards `earlierUserIntent` from the same classifier message array, projects `ask_user_question` replies, preserves provenance for truncated maps, filters historical loop prompts, and is covered by >40-message, >44-input first-input retention, and loop-prompt exclusion tests.
- `packages/serve/src/hosted-harness-session/wake-recovery.ts`: retains the first accepted/genuine input plus the newest `MAX_TRANSCRIPT_MESSAGES + MAX_EARLIER_USER_INTENT_MESSAGES` entries and marks truncated maps.
- `packages/cli/src/acp-integration/session/session-auto-approval.test.ts`: pins ACP `classifySessionAutoMode` forwarding `earlierUserIntent` through `...classifierCtx`.
- `docs/design/auto-mode-long-session-intent.md` & `docs/design/auto-mode-long-session-intent.zh-CN.md`: bilingual design documentation.

## Risks and tradeoffs

- **Compaction drops raw pre-compaction prompts**: after chat compaction replaces early history with a model-authored summary, the original raw prompt no longer exists in `LlmChat.history`. By design, this change does **not** promote the model-authored summary as user authorization; fail-closed safety takes precedence over convenience.
- A completed question outside the window may concern a different task. Discarding older context in that case can require the user to repeat a grant. The extractor never infers consent from an unpaired reply.
- **Middle out-of-window turns can be omitted by selection or budget**: with more than 4 out-of-window candidates, only the initial message and the latest 3 candidates enter selection (so a narrowing in message #2 can be omitted when messages #4–#6 exist); even with 4 candidates, the 3,600-character total budget can drop a lower-priority intermediate entry. The explicit omission marker instructs the classifier not to assume earlier permissions remained unchanged, and the evaluator fails closed across both omission markers and malformed/intruded tail sentinels.
- **Hosted maps bound intermediate inputs**: `readHostedClassifierUserText` retains the first accepted/genuine input and the newest window; intermediate inputs outside that window are not fetched, and `historyTruncated` prevents the snapshot from claiming a true session start. The current loop tick prompt remains available for its own permission check, while historical loop records are excluded from classifier transcript projection.
- **Explicit forwarding requirement**: `prepareAutoModeEvaluation` returns `earlierUserIntent` alongside `messages`; callers must forward it to `evaluateAutoMode`. Both current production paths spread the prepared context, and any future caller that selects fields manually must include `earlierUserIntent`.

## Validation and acceptance criteria

- All existing assertions in `classifier-transcript.test.ts`, `classifier.test.ts`, `autoMode.test.ts`, `llm-chat.test.ts` (targeted), and `client.test.ts` (targeted) remain green.
- New `classifier-transcript.intent.test.ts` verifies:
  1. History length `<= 40` produces empty earlier intent and unchanged transcript output.
  2. Long sessions (`> 40` messages) retain the earliest eligible request and up to 3 most recent out-of-window constraints/revocations with chronological and omission labels.
  3. Strict security exclusions: assistant prose, compaction `<state_snapshot>` summaries (including boundary lengths where summary/ack straddle `windowStart`), tool `functionResponse` payloads, `AUTO_MEMORY_SNAPSHOT_METADATA` and stripped memory catalog snapshots, attached text resources (`TEXT_ATTACHMENT_METADATA`) and unmarked `File:` reference bodies, empty MCP resource diagnostics, unredacted `<ask_user_reply>` (both pure and mixed), `<system-reminder>`, `<qwen:user-prompt-submit-context>`, `<qwen:async-hook-context>`, `<task-notification>`, `<agent_message>`/`<agent_mention>`, `<cross_session_message>` (peer and controller), directory context, and cleared-media placeholders never appear as authorized earlier user intent. Entries suppressed specifically as attachment-like content still increment `totalCount` so the rendered block carries an explicit omission marker instead of claiming completeness.
  4. Mid-turn user constraints attached to a `functionResponse` entry are retained while the tool result is stripped.
  5. Entry count, per-entry character (including UTF-16 surrogate safety), and aggregate character budgets are enforced, prioritizing newest constraints and initial task request.
  6. Later out-of-window and in-window user revocations appear in clear chronological order after earlier authorization.
  7. End-to-end wiring through `LlmChat` / `LlmClient` / `prepareAutoModeEvaluation` / `evaluateAutoMode` / `classifyAction` forwards `earlierUserIntent` through the shared spread path and explicit input, has no hidden side channel for messages-only calls, remains backwards-compatible when `llmClient` or `chat` test doubles omit `getEarlierUserIntent`, and is pinned at the real `evaluateToolCallInAutoMode` wrapper and ACP `classifySessionAutoMode` test.
  8. Extraction clamps an oversized caller window to `MAX_TRANSCRIPT_MESSAGES`, keeps head+tail text on truncation, renders the leading omission marker, and does not clone or mutate history entry/part references.
  9. Quotes prevent injected labels/tail sentinels from minting a newer grant, mid-entry truncation fails closed as a gap, and ask-user-answer or attachment-like suppressed turns increment `totalCount` so omission markers disclose them.
  10. Provenance distinguishes startup-reminder-only true starts from compacted prefixes and truncated hosted maps: compacted/truncated ordinal 1 never claims to be the initial user request, hosted histories whose projected head is a `chat_compression` record carry `compacted-prefix`, while >44 hosted inputs still retain the session's first accepted input and historical model-authored loop prompts are excluded.
  11. Hosted in-window `ask_user_question` answers render as bounded `Host-confirmed user answer` parts at the result position (preserving the answer text in `buildClassifierContents`), while out-of-window replies still clear earlier grants while never appearing as generic user text.
- A refusal still blocks when the question and reply straddle the window or both expire. A later explicit grant can authorize the action again. File and MCP expansions preserve the typed prompt in either order without copying resource bodies.
- Full `npm run build`, `npm run typecheck`, Prettier, Oxlint, and ESLint pass cleanly on all modified and newly created files.

## Open questions

None for this scope. Persisting an immutable original-user-prompt anchor across chat compaction can be evaluated separately if needed.
