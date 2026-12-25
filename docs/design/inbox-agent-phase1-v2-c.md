# Inbox Agent phase 1 V2-C: restricted native threads

[English](inbox-agent-phase1-v2-c.md) | [简体中文](inbox-agent-phase1-v2-c.zh-CN.md)

## Boundary

[V2-B](inbox-agent-phase1-v2-b.md) needs a private live owner. Ordinary ACP startup can activate project code before a prompt. Only an internal caller with an authorized local workspace, a trusted matching CLI bundle, private storage, the shared ID coordinator and an explicit OpenAI-compatible inherited model may open a thread. No public route, production admission change, automatic dispatch, managed engine, SSH, worktree, model override or general transcript migration. This is not an OS sandbox; the daemon, provider, local state and bundle must be trusted.

## Ownership and transport

`restricted-thread.ts` is used inside [S4](inbox-agent-phase1-s4.md) admission. Reserve the ID globally and on the bound bridge; retain the bridge reservation for the worker lifetime. The bridge publishes only ready owners through its catalog and lifecycle, not its ordinary command map. Recheck generation and authorization at handoff. Use a fresh private IPC child with isolated HOME and cwd, no inherited environment or Node flags. Only the parent holds the ACP client. Never put credentials in arguments, the environment or receipts.

## Startup and recovery

The CLI entry branches before normal startup. The worker builds a bare safe native Config with empty settings, writer lease, no hooks, tools, MCP discovery, extensions, skills, cron, automatic memory or project startup context. Create records the native session_source without prompting. Restore requires the durable V1-B creation binding, active local ownership, no worktree and a bounded complete text history. Reject unexpected records rather than resuming jobs. Only a separate authorized V2-B run enters Session.prompt with the V2-A ceiling. Unknown outcomes need manual reconciliation, never a fallback.

## Acceptance and follow-up

Exercise the bundled worker with real bridge, registry, S4, loopback model and temporary project counters. Creation and cold restore generate nothing. Verify text continuity, tool denial, durable identity, duplicates, shutdown and revocation. V2-D still needs production model and policy resolution, scheduling, lifecycle coordination and independent evidence checks before enabling any action.
