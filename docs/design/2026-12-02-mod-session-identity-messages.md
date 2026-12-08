# Mod reads of the session's identity and messages

[English](2026-12-02-mod-session-identity-messages.md) | [简体中文](2026-12-02-mod-session-identity-messages.zh-CN.md)

Status: proposed. Tracked in #13749. This follows the Claude Code 2.1.332 plugin API declarations, and continues [Mod reads of the environment and settings, and telemetry](2026-11-27-mod-env-settings-telemetry.md).

## Problem and current behavior

Mods read what the session has said so far through `$.session.messages()`: a diff viewer finds the files the last turn touched, a chart Mod finds the tool calls whose results it can draw, and a follower picks up the rows that arrived since it last looked. Mods that report or gate by sign-in read `$.session.identity()`. Qwen Code has neither method. Each call throws `Mod API not supported`, so the hook that makes it fails. [Baseline](#baseline) records what was observed.

## Goals and non-goals

Goals:

- `$.session.messages()` reads recent rows of the main text conversation or follows a known cursor in every host that runs Mods. It passes through other plugins' hooks as an API event.
- `$.session.identity()` answers how the session is authenticated, and passes through hooks the same way.
- Transcript reads disclose conversation history, including messages from before the Mod was loaded.

Non-goals:

- `$.session.messages({ as: "api" })`, the Messages API form. No Mod examined asks for it, and building it means translating every kind of content the model sees into another wire format.
- `agentId`: another agent's conversation. Qwen Code keeps a subagent's transcript apart and no Mod examined reads it; the call answers `{ deny }`, as the contract allows for an agent the session cannot read.
- A tool's stored record (`result`) and `meta` on tool uses and results. Qwen Code stores no record in the shape `tool.call` answers.
- Account ids, organizations and email addresses in `$.session.identity()`.

## Compatibility contract

These follow the 2.1.332 declarations.

1. **`$.session.messages(args?)`** takes `{ agentId?, as?, last?, after? }`. Its event `session.messages` carries the same object. Hooks see all four fields and may change them; no field is pinned.
   - With no `as`, it answers rows, oldest first. A row is `{ role, text, toolUses }`:
     - `role` is `user` or `assistant`;
     - `text` is the message's text blocks joined, `''` when it has none;
     - `toolUses` lists an assistant message's tool calls as `{ tool_use_id, tool, input }`, adding `text` from the recorded tool response and `isError: true` for a failed call once the transcript holds the result.
     - a user message that carries tool results adds `toolResults`, each `{ tool_use_id, text, isError }`;
     - a read that names `last` or `after` adds `uuid` to each row.
   - `last` is a whole number from 1 to 4096: the newest that many rows. `after` is a row's `uuid`: the rows after it, oldest first. They cannot be combined. With neither, the newest 4096 rows.
   - The answer is `{ value }` holding the rows or `{ deny }`, or the hook's `{ deny }` that rejects the call. A `{ deny }` value answers an `agentId` the session cannot read or an `after` that names no row; the caller tells the two apart with `Array.isArray`.
2. **`$.session.identity()`** takes `{}`. It answers `{ kind, isVerified }` with optional `organizationId`, `organizationType`, `email`, `accountId`, `accountCreatedAt` and `contextEmail`, or `{ deny }`. An unknown `kind` reads as a session with no identity.
3. **`$.session.version().qwen.methods`** lists `session.messages` only where the host reads its transcript.

## Qwen design decisions

- **Rows come from the session's transcript.** Qwen Code records user prompts, assistant messages and tool results with an ID (`uuid`) and a parent, and reads the active chain back for resume and branching. Rows include `user`, `assistant` and `tool_result` records from the main text conversation. Tool results read as `user` rows with `toolResults`. Internal Code Mode results, thinking, system records (compaction, titles, snapshots), completed ACP-local commands such as `/docs`, and UI lines are excluded.
- **Compactions keep their earlier rows.** A compaction adds a summary record and keeps earlier records in the file. Reads can include those earlier rows from the main text conversation. Live Voice messages are excluded. A `session.end` hook for `/clear` or `/resume` can read the outgoing transcript. Older ACP transcripts can still contain `/clear` when only the next session recorded its result.
- **Tool calls use their recorded names and arguments.** `tool_use_id` carries the recorded call ID, `tool` is the model-facing name, and `input` contains the recorded arguments. The recorder stores a redacted placeholder for `structured_output` arguments. A deferred tool can appear as `tool_call` in the transcript while its hook sees the resolved name. Result `text` comes from the recorded tool response and prefers an error over output. It may differ from what the model received. A terminal `structured_output` result can be recorded without another model request.
- **A read fits in one host message.** Mod calls cross the worker boundary in messages of at most 256 KiB, and a long session's transcript does not fit. Each string in a row is cut to 8192 characters, ending in a note of how many characters were left out. A read then keeps the newest rows that fit; an `after` read keeps the oldest rows after its anchor that fit, so a follower skips nothing and reads the rest next time. A row that does not fit on its own, such as an assistant message with many parallel tool calls, has its strings cut to 1024 and then 128 characters, and at the last keeps only its role and the start of its text, so every read that has a row answers at least one and a follower always moves on. The contract already says 4096 rows may have more behind them; Qwen Code applies the same rule to size.
- **`as: "api"` is refused, and `agentId` answers `{ deny }`.** The call with `as` throws `Mod session.messages: Qwen Code answers rows only; as: "api" is not supported.` once no hook has answered it, so a hook can still answer it. An `agentId` answers `{ deny: "Qwen Code reads no conversation of agent <id>." }`.
- **Identity says how, not who.** `kind` follows the session's authentication: `api-key` for an OpenAI-compatible, Anthropic or Gemini key, `vertex` for Vertex AI, `qwen-oauth` and `qwen-subscription` for Qwen's own sign-ins, and `none` where no authentication is selected. `isVerified` is `false`, and no other field is present. The effective authentication can come from `--auth-type` or environment variables and may differ from `security.auth.selectedType` in `$.settings.read()`. The account fields would hand a sandboxed plugin facts about the person that nothing in Qwen Code gives Mods today, and no Mod examined needs them.
- **User rows omit expanded file attachments.** A user row keeps the typed `@file` reference and omits the file text that Qwen attached to the model request. Assistant replies and ordinary tool results remain visible, including any file text they quote.
- **An empty transcript has no valid cursor.** When recording is off or the session has no records yet, an unanchored read returns `[]`. A read with `after` returns `{ deny }`.

## Host interface

- `ModHostReads` gains `messages(args)`: given `{ last?, after? }` it returns the rows, oldest first, or `{ deny }`. The runtime awaits it and answers the worker's `read` with `read-result` as for the other reads.
- The worker answers `session.messages` beneath every hook: it throws for `as`, answers `{ deny }` for `agentId`, and asks the host otherwise.
- `ModSessionFacts` gains `identity`, read on the main thread when a dispatch starts like the other session facts. `$.session.identity()` answers it beneath every hook.
- The CLI's host reads the recorder's active chain, builds the rows and fits them. A future Harness host provides the same function from its own transcript.

## Baseline

Observed with Qwen Code 0.28.7, the global CLI, with an isolated `HOME` and a Mod command that calls each method:

| Call                                                      | Observed                                            |
| --------------------------------------------------------- | --------------------------------------------------- |
| `$.session.identity()`                                    | Throws `Mod API not supported: $.session.identity`. |
| `$.session.messages()`, `$.session.messages({ last: 2 })` | Throws `Mod API not supported: $.session.messages`. |

## Validation and acceptance

- Unit tests:
  - each method's answer and its pass through another plugin's hooks, including a hook that adds `last`;
  - `as` refused beneath the hooks, `agentId` and an unknown `after` answered `{ deny }`, bad arguments refused;
  - a host without reads refuses `session.messages` and does not list it;
  - a read as large as the host fits reaches the Mod through a hook on the real worker;
  - the CLI host's rows: roles, text, tool uses paired with their results, errors, thinking left out, system records skipped, `uuid` only on ranged reads, `last` and `after`, the size cut, and a row too large on its own;
  - identity kinds by authentication type, and before the session's first record, `[]` for an unanchored read and `{ deny }` for an unknown cursor.
- An integration test (`integration-tests/cli/mods-session-messages.test.ts`) installs a Mod fixture on the built CLI and runs a prompt whose turn makes a tool call. Its `turn.complete` hook reads the rows and the identity; the test checks the user row, the assistant row with the tool use and its result, the identity, and a ranged read. The ACP Mods test has each of two sessions in one process read its own prompts.

## Risks and open questions

- Rows read the transcript file each call. A Mod that reads on every `turn.complete` in a long session pays for parsing it each time; `last` does not reduce that cost, only the reply.
- A first read may return fewer than 4096 rows and cuts long strings. A Mod can page forward from a known UUID. `after` cannot recover rows older than the oldest UUID returned by the initial read.
- `as: "api"`, `agentId`, `result` and `meta` remain open until a Mod needs them.
