# Inbox Agent S2: restricted conversation

[English](inbox-agent-s2.md) | [简体中文](inbox-agent-s2.zh-CN.md)

## Gap and scope

A workspace agent carries instructions and capabilities that a daemon-wide inbox must not inherit. `packages/cli/src/serve/inbox/conversation*.ts` provides a standalone text engine, not HTTP, event collection, triage instructions, actions or UI.

## Contract

The HTTP adapter creates a per-turn `createInboxConversation` with validated in-memory `messages` and no `stateDir`, so it neither reads nor writes transcripts. The standalone resumable mode instead uses an existing private `stateDir` and one engine per daemon; its file lifecycle is described below. Both require trusted `getConfig` (daemon model providers, protocol mapping and environment only) and `getContextKey`. Never merge workspace settings. `listModels()` returns only IDs and labels. Only explicit `run({modelServiceId,prompt,signal})` sends data. Use registry ACP IDs and core credential resolution for OpenAI chat routes with a dedicated envKey and explicit HTTPS or loopback HTTP base. No arbitrary URLs, redirects, provider extras, defaults, tools, hooks or system messages. Other protocols need separate adapters.

## Isolation and limits

The caller must authorize the prompt, supply a stable nonempty data/authorization revision that changes on expiry or revocation (including across restart), and call `clearContext()` immediately on invalidation. It cancels active work and deletes the snapshot. An unavailable revision denies use. Recheck the binding before committing; already sent data cannot be recalled. Bind to route, credential and revision; expire the entire chain 30 minutes after its first request so summaries cannot extend it. Keep 6 successful pairs, each text at most 32 KiB UTF-8, in one atomic private 0600 plaintext snapshot. One writer only; no cross-process lock or background purge.

## Acceptance

Use a loopback fake provider to check silent discovery, exact wire contents, recovery, isolation, bounded history, cancellation, 60 s timeout, concurrent rejection and safe failure. Integration owns revision production and daemon lifecycle; no automatic calls.
