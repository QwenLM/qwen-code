# One-shot Codex mentions in Qwen sessions

[English](codex-session-mention.md) | [简体中文](codex-session-mention.zh-CN.md)

## Scope

Today a named collaborator requires opt-in, can inherit history and can call peers. Instead, let a person in an existing local Qwen chat pick a built-in Codex chip. Plain text keeps existing routing, including custom names. This does not create a role, switch models or enable collaboration.

## Design

`useComposerCore` passes the selected chip (inline on desktop, top tag on touch) separately from text to `useAgentChatEntry`. Show the external destination and scope before sending. The composer rejects multiple recipients at the start of a message (e.g. `@alice @codex hi`). Names in the request body stay literal (e.g. `@codex review @bob`). Reject attachments, mixed references and stale targets; never retry as a Qwen prompt. `session-agents-api` uses a distinct POST so an older daemon cannot interpret the selection as a custom role.

`server.ts` and `routes/session-agents.ts` admit only trusted local live sessions, excluding safe mode, sandbox and required external guard. Discovery only locates the executable. Explicit submission checks its version. Discovery, diagnostics and execution resolve Codex in the same selected workspace environment, without probing Claude. Keep the roster and peer routes opt-in. Scope stream, snapshot and controls to the built-in when collaboration is off. No change to the Codex adapter: read-only sandbox, on-request approval, cancellation. The native program can read project files and use its own configuration and service; only this request text is passed as chat context.

`SessionAgentOrchestrator` uses a reserved identity, fresh thread, no session_send or reply fan-out. Preserve external records and client id deduplication; retry only an identifiable original request. Missing context fails closed. Qwen sees both records on its next turn, not a synthetic prompt.

## Acceptance

Check same-name roles, quotes, missing CLI, trust, retries, cancellation and approval. Verify a single native turn, no prior chat in its input, visible record replay and one subsequent ordinary Qwen prompt. No remote or managed execution in this slice.
