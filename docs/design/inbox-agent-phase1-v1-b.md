# Inbox Agent phase one: restricted admission (V1-B)

[English](inbox-agent-phase1-v1-b.md) | [简体中文](inbox-agent-phase1-v1-b.zh-CN.md)

## Boundary

[S6](inbox-agent-phase1-s6.md) reserves a decision, not a session. Wire `restricted: createInboxRestrictedAdmission({ registry, stateDir })` with private persistent daemon storage outside projects. No public route or settings switch. The stock runtime supports none of the three operations. Archive remains with S6.

## Capabilities

`restricted-admission.ts` accepts only a trusted internal `createThread` capability for a fresh plain thread with inherited model. It must reserve the exact UUID globally as in `POST /session`, enforce no hooks, MCP, tools or prompts, persist the owned transcript, and repeat `assertCurrent` immediately before any deferred commit. Do not install ordinary `spawnOrAttach`: ACP startup initializes project code including SessionStart. Worktrees and model overrides require separate guarantees. Dispatch lacks per-turn confinement and resume alone does not start a turn. Neither can use a prompt id as a turn receipt. Leave both disabled until the child enforces restrictions and returns a correlated real turn.

## Persistence and verification

Single local daemon. Exclusively claim the S6 UUID before invoking the capability. Recheck runtime and authority at handoff. Require unique live ownership, plain isolation and persisted workspace ownership before atomically replacing the claim with a receipt. Read back `session_source` (`inbox-agent` and the fresh `sourceId`) from the requested transcript; use that persisted id as receipt id. Bind it to the project storage and exact request, never to free text. Keep claims indefinitely. Unknown delivery, including a crash before publication, requires human reconciliation, never replay. Local state must not be rolled back or edited independently.

Test with temporary storage: deny ordinary bridges, stale and foreign targets, verify one commit under contention, reload exact proof after restart and reject incomplete or corrupted state. A fixture is not evidence of ACP support.
