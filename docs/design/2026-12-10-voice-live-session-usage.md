# Voice and Live usage in the session Usage & Time panel

[English](2026-12-10-voice-live-session-usage.md) | [简体中文](2026-12-10-voice-live-session-usage.zh-CN.md)

Status: proposed (2026-12-10)

## Problem

The Web Shell **Usage & Time** panel reads `GET /session/:id/stats`. That
route asks the session's ACP child for the per-session UI telemetry, which
is fed by `logApiResponse` for every model call the agent loop makes and is
rebuilt on resume from the `ui_telemetry` records in the transcript.

Two kinds of model calls never reach it:

- **Live**: the realtime conversation model (default
  `qwen3.5-omni-plus-realtime`) runs in the daemon process
  (`serve/live/qwen-realtime-session.ts`), not in the coordinator session's
  child.
- **Voice dictation**: the composer microphone streams audio to the daemon's
  `/voice/stream` WebSocket, which calls the ASR model
  (`qwen3-asr-flash-realtime`, or `qwen3-asr-flash` for batch) from the
  daemon. The socket is workspace-scoped and knows no session.

The provider reports usage for all of these, and the daemon drops it.
Measured on DashScope (CN) on 2026-12-10:

| Call                     | Event carrying usage                                              | Fields                                                                                                                                                 |
| ------------------------ | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Live response            | `response.done` → `response.usage`                                | `input_tokens`, `output_tokens`, `total_tokens`, `input_tokens_details.{text_tokens,audio_tokens}`, `output_tokens_details.{text_tokens,audio_tokens}` |
| Live input transcription | `conversation.item.input_audio_transcription.completed`           | none (input audio is billed inside `response.done`)                                                                                                    |
| Realtime ASR             | `conversation.item.input_audio_transcription.completed` → `usage` | `input_tokens`, `output_tokens`, `total_tokens`, `duration` (seconds), details                                                                         |
| Batch ASR                | chat-completions body → `usage`                                   | `prompt_tokens`, `completion_tokens`, `total_tokens`, `seconds`                                                                                        |

## Goals

- Live realtime responses count toward the coordinator session's usage.
- Voice dictation counts toward the session the composer is attached to.
- They show up as their own rows under **By model**, add to the total
  tokens, survive resume, and reach the daemon usage dashboard ledger like
  any other API call.
- Output speed and first-token figures stay limited to text-generation
  calls.

## Non-goals

- Dictation in an empty chat that has no session yet: its usage is dropped.
- `paraformer` / `fun-asr` realtime transports: the provider bills them by
  audio seconds and reports no tokens.
- The SDK-only `POST /workspace/voice/transcribe` route, which carries no
  session.
- TUI voice dictation.
- A new panel section or new wording; the existing model rows carry the
  data.

## Design

### Recording inside the session child

A new control ext method, `qwen/control/session/model-usage`
(`SERVE_CONTROL_EXT_METHODS.sessionModelUsage`), carries one usage entry
to the session's ACP child:

```ts
interface SessionModelUsage {
  model: string; // 1..256 chars
  source: 'live' | 'voice';
  inputTokens: number; // non-negative integers
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
  durationMs: number; // 0..86_400_000
}
```

The child validates it and calls the existing `logApiResponse` with an
`ApiResponseEvent` built from it (`prompt_id` = the `source`,
`response_id` = `<source>-<uuid>`). That one call already:

- adds the event to the session's UI telemetry (the panel),
- writes a `ui_telemetry` record to the transcript (resume replays it),
- feeds the token ledger behind `GET /usage/dashboard` when usage
  statistics are enabled.

The event carries no `ttft_ms` / `generation_ms`, so the UI telemetry
already leaves it out of first-token and output-speed figures; only request
count, token counts and API time move.

The bridge gains `recordSessionModelUsage(sessionId, usage)`, a thin
forwarder like `appendSessionLiveTranscript`.

### Live

`qwen-realtime-session.ts` gains an `onUsage` callback. On every
`response.done` that carries `response.usage` — completed, cancelled or
stale, because the provider billed it either way — it reports the parsed
usage and the time since that response's `response.created`. The Live
coordinator forwards it to the coordinator session through the bridge,
best effort: a failure is logged and never affects the call. A retried terminal
frame is billed only once per response ID, even when it uses a fresh
`event_id`. Any non-VAD idless terminal event after a completed response
follows the existing stale-event guard without double-billing or ending the
active response; anonymous VAD cancellations retain their existing reporting
semantics. After a new input commit enables active-response fallback, only an
anonymous `completed` terminal may adopt that response. An anonymous
`cancelled`, `incomplete`, or otherwise non-`completed` terminal is ignored as
`stale_response` before usage, timing, or lifecycle ownership changes, so a
late cancellation cannot consume the next response's usage and output. A first
anonymous completion without any owner remains `invalid_response`.

A locally cancelled or superseded response can finish without a provider
`response.done`. `finalizeCancelledResponse` releases its
`responseStartedAt` entry so omitted terminals cannot accumulate timing state
for the lifetime of a connection. If a recognized later terminal with an
explicit response ID delivers eligible usage, its tokens are still recorded;
its timing follows the existing unknown-start `durationMs: 0` fallback because
the response has already finished locally. This local cleanup does not change
anonymous stale-frame rejection, the legitimate anonymous active-`completed`
fallback, or VAD handling.

### Voice dictation

- The Web Shell composer already knows its session id (`sessionKey`). The
  `stop` control message becomes `{ "type": "stop", "sessionId": "<id>" }`
  when the composer has one.
- The realtime ASR stream reports usage from
  `transcription.completed`; batch transcription reports the
  chat-completions `usage`. Both go through a `onUsage` callback into
  `voice-ws.ts`.
- After sending `final`, `voice-ws.ts` records the usage against the
  session named in `stop`, with `durationMs` measured from `stop` to the
  transcript. No session id, no usage, or a session that is not in this
  workspace's bridge → nothing is recorded. The socket's existing auth
  already allows prompting any session of that workspace, so naming one
  here grants nothing new.

Open **Usage & Time** to check dictation usage while the session is idle. The
composer usage line picks up the new total on its next regular stats refresh,
such as when a chat turn starts or the tab becomes visible again.

### Usage parsing

One helper parses both provider shapes (`input_tokens`/`output_tokens` and
`prompt_tokens`/`completion_tokens`, cached tokens from
`input_tokens_details.cached_tokens` or `prompt_tokens_details.cached_tokens`)
and returns nothing when the numbers are missing or invalid.

### File-size ratchet

`session-control-plane.ts` and `server.ts` are pinned at (or within three
lines of) their ceilings. New logic lives in new modules; those two files
only get the forwarder and the dependency wiring, with the lines freed in
the same files.

## Risks

- **API time grows with Live.** A Live response's time is model time
  (response created → done), which is real API time, so the time board
  shows it under API.
- **Panel totals include audio tokens.** This is the intended reading:
  they are billed tokens.
- **Untrusted values from the client**: only the session id; the usage
  numbers come from the provider through the daemon.

## Validation

- Unit tests: usage parser; realtime `response.done` → `onUsage`
  (completed, cancelled, missing usage), duplicate terminal frames with a
  changed event ID and idless stale completions; ASR realtime and batch `onUsage`;
  `voice-ws` records for `stop` with a session id and skips without one;
  child ext-method validation and the resulting session metrics; bridge
  forwarder.
- E2E (`.qwen/e2e-tests/voice-live-usage/`): real daemon and real keys;
  dictate into a session and run a Live turn, then read
  `GET /session/:id/stats` and the panel; restart the daemon and check the
  rows after resume.

## Acceptance criteria

- After a Live turn, the coordinator session's Usage & Time panel lists the
  realtime model under By model with its token counts, and the total
  includes them.
- After dictating into an existing session, the ASR model appears in that
  session's panel.
- Output speed and first token are unchanged by these calls.
- The rows survive a daemon restart and session resume.
- Dictation in an empty chat records nothing and shows no error.
