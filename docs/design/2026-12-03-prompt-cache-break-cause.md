# Prompt Cache Break Cause Detection

[English](2026-12-03-prompt-cache-break-cause.md) | [简体中文](2026-12-03-prompt-cache-break-cause.zh-CN.md)

**Status:** Proposed. Issue #19129, under the prompt-caching tracker #8277.
It is delivered in two steps (section 8). Code references are to `main` at
`cd7089c408` plus this change.

## Problem Statement

Providers bill cached input at a fraction of the normal input price. On
Anthropic, a cache read costs 0.1x the base input price, or less on some
models: 0.05x on Opus 5.5 and Sonnet 5.5. A request reuses the cache only up
to the first token that differs from an earlier request. Anything that changes
early in the prompt (the tool list, the system instruction, an old history
entry) sends everything after it back to full price, and the provider also
writes that part to the cache again.

Such a regression does not fail any request. It only makes requests slower and
more expensive, so it goes unnoticed until someone looks at the numbers. The
past prompt-cache regressions below were all found by hand:

| Issue                  | Where the cause was                                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| #6338                  | tool declaration order                                                                                                    |
| #11550, #14246, #14678 | content changing inside the system instruction (memory layer, git status, context files)                                  |
| #8452                  | size-triggered microcompaction rewriting cached history                                                                   |
| #5942, #11627          | provider layer: breakpoint placement, DashScope image reattachment                                                        |
| #2986                  | message content identical (only `cache_control` placement and request metadata differed); reproduced on one provider only |
| #18498                 | missing breakpoint on some turns                                                                                          |

For #2986 the reporter hashed each message of the captured requests to show
that the prefix was byte-identical. This design automates that comparison for
every request.

## Current State

- Cached input tokens are already parsed and normalized as
  `usageMetadata.cachedContentTokenCount`. `GenAiUsageProvenance`
  (`packages/core/src/telemetry/gen-ai-usage.ts:10`) records whether the
  provider reported a cache count at all.
- The hit rate is computed for `/stats`
  (`packages/cli/src/ui/utils/computeStats.ts:74`), and #8284 proposes exporting
  it as a metric. Nothing records why the hit rate fell.
- Precedents in other agents: Claude Code's public changelog, 2.1.260, added a
  likely cause for prompt-cache misses to `/cost` and the status line's
  `prompt_cache` field, with changed tool definitions or system instructions
  and idle time past the TTL as examples; 2.1.280 added thinking-mode changes as a named cause. Codex checks
  before each WebSocket request whether the new input starts with the previous
  input plus the previous response, and sends only the new items if it does
  (`codex-rs/core/src/client.rs`, `get_incremental_items`). This design uses the
  same prefix comparison for diagnosis.

## Goals

1. When the cached-token count of a main-session or sub-agent request drops
   sharply, log one line that names the likely cause.
2. Name the cause precisely enough to act on it: which part changed, which tool,
   from which history entry on, or that nothing changed on the client.
3. Change no request. The feature only observes.
4. Keep the logic in a small module with no I/O, so every rule can be unit
   tested.

## Non-Goals

- Fingerprinting the wire request after provider conversion. Causes that live
  in the provider layer (#5942, #11627) stay out of reach in v1; see the open
  questions.
- Detecting a cache that stops growing without dropping, such as a missing
  breakpoint (#18498). There is no drop to explain.
- Checking that the previous reply was sent back unchanged. That matters only
  for self-hosted engines that keep generated tokens in their cache (SGLang;
  vLLM for full blocks), and it needs provider detection. It is a follow-up.
- Side requests: side queries, compaction summaries, prompt hooks, forked
  agents and title generation. They are neither compared nor used as a
  baseline (section 1).
- Requests that do not pass through `LoggingContentGenerator`, such as the
  managed side-query model, which calls the SDK client directly.
- Any user-facing surface (`/stats`, status line). That comes after the
  thresholds are calibrated.

## Proposed Design

### 1. Tracking unit: one tracker per chat, kept by the logging wrapper

Every provider generator is wrapped in `LoggingContentGenerator`, so every
request and its usage pass through one place. The check starts in the
synchronous prelude of `generateContentStream` and `generateContent`
(`packages/core/src/core/loggingContentGenerator/loggingContentGenerator.ts:703`
and `:492`), before the first `await`, while the caller's async context is
still active. It finishes next to the `api_response` log, once the response
completed without error, abort or idle timeout (`:1226` and `:568`). The usage
object read there is the provider's own, so its provenance is intact.

A registry (`packages/core/src/telemetry/prompt-cache-break-tracking.ts`) keeps
one tracker per chat. A chat is the session id of the configuration that owns
it plus an agent key: the
sub-agent invocation id from `subagentIdentityContext`, else the helper name
from `subagentNameContext`, else `main`. The log label is the sub-agent name or
`main`. At most 10 chats are kept; the oldest is dropped first. The cap of 10 and the
per-agent key follow Claude Code, which also keys sub-agents by agent id.

A sub-agent's trackers are dropped when its run ends, as Claude Code does when
an agent run ends, so ended runs do not push live chats out of the cap.
`AgentHeadless.execute` drops them when it returns or throws, and
`AgentInteractive` when it reaches a terminal status (completed, failed,
cancelled). Without this, a session that starts 10 sub-agent runs pushes the
main chat out, and its next counted response is not compared. **Adaptation:**
a headless agent can call `execute` again under the same invocation id (a
stop-hook continuation, a resident turn). That run starts without a baseline,
so its first counted response is not compared: a missed report, not a false
one.

**Which requests are tracked.** Claude Code tags every request with a query
source and tracks an allowlist (main thread, SDK, agents). qwen-code requests
carry no such tag, and the one call site that sends chat requests (`apiCall`
in `packages/core/src/core/llm-chat.ts`) is in a file the size ratchet (#19027)
holds at its ceiling. **Adaptation:** v1 excludes instead of allowlisting. A
request is skipped when

- its prompt id is internal (`isInternalPromptId`: `side-query:*`,
  `forked_query`, `prompt_suggestion`, `speculation`), or
- it runs inside `runAsSideRequest` (`packages/core/src/utils/side-request-context.ts`),
  an AsyncLocalStorage mark set at the call sites that are not a chat:
  `BaseLlmClient`'s three model calls (`packages/core/src/core/baseLlmClient.ts:610`,
  `:782`, `:801`), `PromptHookRunner` (`packages/core/src/hooks/promptHookRunner.ts:330`;
  the hosted hook model hands its generator to it), and ACP text generation
  (`packages/serve/src/support/acp-integration/generation.ts:242`).

The mark matters because four side requests reuse the turn's prompt id and
would otherwise share the main chat's tracker: compaction
(`packages/core/src/services/chatCompressionService.ts:1310` and `:1437`), the
next-speaker check (`packages/core/src/utils/nextSpeakerChecker.ts:99`) and omni
recall (`packages/core/src/omni/memory-side-query.ts:262`, called from
`client.ts:5427`). All four go through
`BaseLlmClient`. For example, a cold-path compaction reads almost no cache, so
without the mark it would be reported as a drop from 150,000 to about 0, and
the next main request (10,000 after the smaller history) would then be compared
with that 0 instead of with 150,000, hiding the expected drop.

A concurrent side question (`isConcurrentSideQuery`, a user query sent beside
an active turn) is a request of the main chat over the same history, so it is
tracked as `main`.

Side requests do not get baselines of their own in v1: most are one-off
prompts (a title, a classifier transcript) with nothing earlier to compare
with. Claude Code leaves the same kinds untracked. It maps its compaction
request onto the main thread's state because that request reuses the main
thread's cache parameters; qwen-code's shared compaction path
(`promptCacheSharing: true`) is the closest equivalent and is left for later.

### 2. Fingerprints

For each request about to be sent, the tracker computes the following over
the request as the wrapper receives it (`contents` normalized to `Content[]`):

| Part                           | Fingerprint                                                                                        |
| ------------------------------ | -------------------------------------------------------------------------------------------------- |
| model                          | the string itself                                                                                  |
| system instruction             | one hash, plus its character count                                                                 |
| tools                          | one hash per declaration, in order; a tool that is not a function declaration is named by its kind |
| tool config, thinking settings | one hash each (`toolConfig`, `thinkingConfig`)                                                     |
| history                        | one hash per entry of `contents`                                                                   |

- Hashes are SHA-256 (`node:crypto`, as elsewhere in core) over canonical JSON:
  keys sorted, `undefined` dropped.
- Internal markers on history entries are Symbol-keyed
  (`packages/core/src/utils/api-history-metadata.ts`) and are not serialized.
- Only hashes, counts and tool names are kept, never content.
- Fields that are not part of the prompt are left out. In particular
  `maxOutputTokens` is clamped per request in `LlmChat` and would otherwise
  read as a change on most requests.

### 3. Two phases and the baseline

- **Before each attempt.** Each retry attempt calls the wrapper again. Before
  the send, the tracker only records what is available nowhere else: a
  reference to the request, the async context (agent, side-request mark), the
  number of rewrite notes seen so far, and the cache lifetime this request asks
  for. It hashes nothing here, so the send is not delayed.
- **After a successful response with a cached count.** Fingerprint the request
  now, compare it with the baseline, judge the count against the baseline's
  count, then make this request the baseline. Attempts that fail, abort or
  report no count are never hashed.
- **After a successful response without a cached count.** Nothing changes. The
  request does not become the baseline, so the next reported count is compared
  with the last reported one, and pending rewrite notes stay for that
  comparison.
- **After a failed or aborted attempt.** The handle is dropped. The baseline
  stays the last successful request.

The baseline must be the last successful request, not the last attempt. The
retry loops sit above the wrapper (in `LlmChat` and `BaseLlmClient`). If the
tools change and the first attempt gets a 429, comparing the retry with that
failed attempt finds no change and blames the provider. Handles also keep two
overlapping attempts from completing each other's comparison.

### 4. When a drop counts as a break

Let `B` be the baseline's cached-token count and `C` the current one. It is a
break when both counts were reported, `C < 0.95 × B` and `B − C ≥ 2,000`.

- **Starting values.** 0.95 and 2,000 are starting values, to be calibrated per
  provider from log-only data, and are kept as two constants in the detector
  module. With `B = 48,000`, `C = 45,700` is not a break
  (it is above 45,600) and `C = 6,000` is. With `B = 20,000`, `C = 18,500` is
  not a break, because the drop is only 1,500.
- **"Reported".** A count is reported when `GenAiUsageProvenance` says the
  provider reported a cache count. Where no provenance is set, it is reported
  when `cachedContentTokenCount` is present. A count that was not reported is
  never treated as zero: the comparison is skipped and the baseline is kept.
- **Small drops.** Drops below the thresholds are not reported. A slow,
  repeated loss shows up in the hit rate (#8284), not here.

### 5. Naming the cause

Every difference between `pending` and `baseline` is listed, in prefix order:

1. model changed (old → new);
2. tools changed: added and removed names, "declaration of `X` changed" for a
   name in both, or "order changed" when only the order differs (#6338);
3. system instruction changed (character delta);
4. tool config or thinking settings changed;
5. history: "entry N differs (role, part kinds)" for the first differing index
   below the baseline's length, or "history is shorter than before". A
   rewrite note is appended when one is pending (section 6).

When nothing differs, the line says "prompt unchanged before provider
conversion" with the minutes since the last successful response. It does not
say "provider side": changes made in the provider layer (#5942, #11627) also
look unchanged at this point, so v1 cannot see them and must not blame the
provider for them. A missing breakpoint (#18498) produces no drop and no line.

Where the requested cache lifetime is known, the line adds whether the gap
exceeds it. The lifetime that applies is the one the baseline request asked
for, because that request last refreshed the cache entry being read.

- Anthropic: `cacheRetention` `'ephemeral'` means 5 minutes and `'1h'` means
  1 hour (`packages/core/src/core/contentGenerator.ts:147`).
  `cacheRetentionByBlock['user.last']` overrides it, because that anchor covers
  the history (`packages/core/src/core/loggingContentGenerator/prompt-cache-lifetime.ts`).
- Expiry can be partial: with `cacheRetentionByBlock`, a 1-hour system anchor
  can outlive a 5-minute history anchor, so the count falls without reaching
  zero. The line never requires a zero read before it mentions the lifetime.
- Elsewhere the line says the lifetime is unknown instead of guessing.
  DashScope accepts `ttl: '1h'` only on qwen4 models, so the setting alone
  does not give the lifetime (open question 3).

### 6. Intended history rewrites

The code that installs a rewritten history tells the registry, as Claude Code's
compaction and microcompaction code does. **Adaptation:** Claude Code notifies
where it builds the new messages, because its caller always sends them. Here
`ChatCompressionService.compress` and `microcompactHistory` return a candidate
that the caller can still drop, so the note sits where the history is
installed:

| Rewrite                                  | Installed at                                                                                                    | Reason            |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------- |
| Compaction                               | `LlmChat.tryCompress` (`packages/core/src/core/llm-chat.ts:3183`)                                               | `compaction`      |
| Fast compaction (no model call)          | `LlmChat.compressFast` (`packages/core/src/core/llm-chat.ts:3335`)                                              | `compaction`      |
| Microcompaction before a send            | `applyMicrocompactionResult` (`packages/core/src/core/microcompaction-apply.ts:124`), only when it saved tokens | `microcompaction` |
| A prune the model asked for (prune tool) | the same `applyMicrocompactionResult`                                                                           | `microcompaction` |
| Microcompaction under memory pressure    | `packages/core/src/services/memoryPressureMonitor.ts:747`                                                       | `microcompaction` |
| Compaction in `qwen serve`               | `packages/cli/src/serve/hosted-context-compression.ts:659`, after the commit                                    | `compaction`      |

A dropped candidate leaves no note. For example, a size-triggered
microcompaction that clears nothing returns metadata with 0 tokens saved, and
`client.ts` does not install it; a fast compaction whose estimate did not fall
returns NOOP. A note without a rewrite would mislabel the next unrelated
history change as expected.

The note goes to the chat of the given session for the agent in the current
async context (section 1). Every site passes the configuration that owns the
chat, and the registry takes its `getSessionId()`, the id the wrapper keys its
trackers by (`this.config.getSessionId()`), not the session in the trace
context, so the two cannot disagree.

A forked chat (`isForkedChat`) leaves no note. It runs without a sub-agent
identity, so its note would reach the main chat's tracker and label the main
chat's next unrelated change, while its own requests (`forked_query`) are not
tracked (section 1). `tryCompress` and `compressFast` skip the note for it.

- **Labelled, not suppressed.** When the next report finds a history
  difference, it carries the reason ("expected after microcompaction").
  **Adaptation:** Claude Code resets the baseline after compaction, so the
  next comparison is skipped. Labelling keeps an intended mechanism that fires
  too often (as in #8452) visible and counted, as the triage review asked.
- **Partial coverage.** Other rewrites (`setHistory` from other callers,
  truncation, rewind) show up as history differences without the label.
- **Rewrites during a request.** Microcompaction under memory pressure can run
  while a request is in flight. A note labels a comparison only when it was
  recorded before that request began. A later note waits for the next
  request, whose fingerprint carries the rewritten history.
- **Rewrites do not reset the baseline.** The comparison stays meaningful, and
  the report shows how much cache the rewrite cost.

### 7. Output

- A debug log line (tag `PROMPT_CACHE`), for example:
  `[prompt-cache] cached input fell 48,000 → 6,000 (main): tools changed (declaration of agent changed)`.
- In the second step (section 8), an OpenTelemetry log event
  `qwen-code.prompt_cache_break`, following the
  naming in `packages/core/src/telemetry/constants.ts`. Fields: the change
  flags, both counts, the first differing history index and its role, the gap
  in minutes, and tool names. MCP tool names are collapsed to `mcp` because they
  come from user configuration.
- No content is logged or exported.

### 8. Rollout

Following the triage review on #19129, the work lands in two PRs:

1. **Detector and debug line.** The pure module
   (`packages/core/src/telemetry/prompt-cache-break.ts`), the registry, the
   wrapper hooks, the side-request mark and the debug log line. Checks run only
   while the debug log file is on (`QWEN_DEBUG_LOG_FILE`, with an active debug
   log session), the switch the tool-result boundary diagnostics already use,
   so other sessions compute no hashes and need no new setting. Validated with
   the `fake-openai-server` script below.
2. **Telemetry.** The OpenTelemetry event, and any `/stats` surface once the
   thresholds are calibrated.

## Design Decisions & Rationale

| Decision                                        | Alternative                                  | Why                                                                                                                                                                    |
| ----------------------------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hook in `LoggingContentGenerator`               | Hooks in `LlmChat` (`apiCall`, stream end)   | One place for every provider and chat kind; the provider's usage object arrives uncopied; `llm-chat.ts` is at its size-ratchet ceiling                                 |
| Key = session + agent, at most 10               | One tracker per `LlmChat` instance           | The wrapper has no chat instance; session and agent come from config and AsyncLocalStorage, as in Claude Code                                                          |
| Exclude marked side requests and internal ids   | Allowlist chat requests (Claude Code)        | An allowlist needs a mark in `llm-chat.ts`; the exclusions cover every non-chat call site found (section 1)                                                            |
| Baseline = last successful request with a count | Last attempt, or any response                | Retries sit above the wrapper; a failed attempt or a response without a count must not absorb the change                                                               |
| Per-entry history hashes and a prefix check     | One hash for all history                     | Names the entry where the cache was cut, not just "history changed"                                                                                                    |
| Label intended rewrites                         | Reset the baseline or suppress (Claude Code) | Keeps intended-but-too-frequent rewrites (#8452) visible                                                                                                               |
| Note where the history is installed             | Note where it is built (Claude Code)         | Here the builder returns a candidate the caller can drop; a note without a rewrite mislabels the next change                                                           |
| Hash at completion, only with a count           | Hash before the send; hash only on a break   | Keeps hashing off the send path and skips failed or uncounted attempts; hashing only on a break would compare against entries that may since have been edited in place |
| Drop a sub-agent's trackers when its run ends   | Rely on the cap of 10 alone                  | Ended runs would push the main chat out; a rerun that starts without a baseline only misses a report                                                                   |

## Constraints & Risks

- **Provider-layer changes are invisible.** Changes made after conversion
  (breakpoint placement, DashScope image reattachment, server-side chat
  templates that re-render history) read as "prompt unchanged". The output must
  call that a likely cause, not a certainty.
- **Aborted attempts.** A provider may have cached the prompt of an attempt that
  was aborted after the prompt was processed. The next comparison is then
  against an older baseline, which can list a change the cache had already
  absorbed.
- **Usage objects.** The provenance lookup is keyed by the usage object. The
  wrapper reads the object the provider generator returned, which the wrapper's
  own telemetry already relies on. If a provider layer copies it, the flag is
  lost and the fallback applies. Tests must cover each provider path.
- **Unmarked callers.** A new code path that calls a content generator
  directly, without `BaseLlmClient` and without the mark, is tracked as the
  chat it runs in. It then shows up as a false break in the debug log rather
  than hiding a real one. `GeminiClient.generateContent` (`client.ts`) is such a
  path but has no caller outside tests today.
- **Cost.** The fingerprint runs once per counted response, after the last
  chunk and before the stream ends, so it delays the end of the stream, not
  the send. Measured on an Apple M4 with Node 24 (median of 15 runs; a
  synthetic history of file-read results, 40 tool declarations and a
  40,000-character system instruction): 0.9 ms at 50k tokens (301 entries), 1.2 ms
  at 200k tokens (301 entries, 0.93 MB of JSON), 4.4 ms at 200k tokens in
  2,001 entries, and 6.5 ms at 200k tokens plus five 1 MB images (7.6 MB).
  That is 2 to 6 times one `JSON.stringify` of the same request. If it
  matters, hash only entries appended since the baseline and compare the rest
  by reference.
- **Shared cap in `qwen serve`.** The registry is per process, and
  `qwen serve` runs many sessions in one process. With more than 10 active
  chats the oldest is dropped, and its next counted response is not compared:
  a missed report, not a false one.
- **Edits during a request.** The request is fingerprinted when it completes.
  `LlmChat` builds a new request array for each send, so entries added or
  removed while the request is in flight do not change it, but an entry object
  edited in place would be hashed in its edited form.
- **Thresholds.** The thresholds are starting guesses. Providers count cached
  tokens differently: OpenAI models before GPT-5.6 round
  to multiples of 128 tokens. Calibrate per provider before any user-facing
  surface.

## Validation Plan & Acceptance Criteria

**Unit tests** (pure module):

- each cause in section 5;
- threshold boundaries with the numbers in section 4;
- retry: the first attempt fails with changed tools, the second succeeds with a
  drop, and the cause is tools;
- abort: the baseline is unchanged;
- a rewrite recorded during a request labels the next request, not this one;
- unreported count: no comparison, the baseline and pending rewrite notes are
  kept;
- the lifetime comes from the baseline request;
- registry: sub-agents and sessions apart, side requests and internal ids
  neither compared nor kept, the cap of 10, an ended sub-agent run's trackers
  dropped, rewrite notes routed by agent and session, none from a forked chat;
- wrapper: the check starts before the first `await` (it sees the side-request
  mark) and finishes only after a successful response, with the provider's
  usage object; a throwing check does not fail the request;
- every marked call site runs its model call inside the mark;
- key-order-only differences: no change;
- Symbol markers: ignored.

**Integration** (`integration-tests/cli/prompt-cache-break.test.ts`, in the
no-AK gate): the CLI runs against `integration-tests/fake-openai-server.ts`,
which reports as `cached_tokens` the prefix a request shares with the previous
request of the same chat, as a provider's prefix cache would:

- a partial drop with an unchanged prompt: the server halves one cached count,
  and the one line says the prompt was unchanged, without a drop to zero;
- a compaction: the one line labels the drop as expected after compaction, and
  the compaction request is neither reported nor taken as the main chat's
  baseline;
- request bodies: with the check on and off, the server receives the same
  bodies.

A changed tool description, microcompaction, a retry after a 429, the excluded
side requests and a gap past a requested lifetime are covered by unit tests
only. An OpenAI-compatible request carries no requested lifetime, so the
lifetime cases need the Anthropic path.

**Acceptance criteria:**

1. In the run with no injected change, no break is reported.
2. Every injected change is reported once, with the expected cause.
3. The next-speaker check, compaction and prompt-hook requests produce no
   report and do not move the main chat's baseline.
4. With the feature on and off, the fake server receives byte-identical request
   bodies.

**Real traffic:** run log-only on DashScope, Anthropic and one other
OpenAI-compatible endpoint. Check a sample of reports by hand and record the
share that named the right cause per provider before any user-facing change.

## Open Questions

1. Hook level for later versions: add wire-level fingerprints for DashScope and
   Anthropic to cover provider-layer causes?
2. Output for the second step: should the OpenTelemetry event also go to the
   usage-statistics logger?
3. What are DashScope's cache lifetimes for implicit caching and for explicit
   breakpoints, and should v1 read the requested `ttl` from the converted
   request instead of the setting?
4. Should a later version allowlist chat requests, as Claude Code does, once
   `llm-chat.ts` has room for the mark?
5. Should the self-hosted reply check (section Non-Goals) be scheduled with
   provider detection, or left until someone reports such a case?
