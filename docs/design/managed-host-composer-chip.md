# Managed Host runs in the composer

[English](managed-host-composer-chip.md) | [简体中文](managed-host-composer-chip.zh-CN.md)

A conversation can delegate work to a managed Host while a local `/send` is active. Both activities belong in the composer indicator. Selecting a Host run should focus its live card so the user can read progress and respond to its approval in the source conversation.

## Identity and lifecycle

Use the session agent snapshot and event stream already consumed by the live cards. The daemon marks managed Host frames with `executionMode: "managed-host"` at run creation, including recovery. Count each queued, running or approval-waiting run by `runId` in its source session. Host assignment, release and native session discovery can all happen after enqueue. A terminal run leaves the indicator even while its final record is pending. On reconnect, a snapshot from a recovered orchestrator can retire missing runs. An empty response from an uninitialized or older daemon preserves the last known run cards.

## Interaction and verification

Start one local send and one Host run in the same conversation. The indicator should offer both targets. The local send opens its existing session panel. Selecting the Host entry should focus its card, including when the card is outside the viewport. Answer a pending approval there and verify the request includes the source session, run and request IDs. After completion only the local send should remain.

## Scope

This phase uses the existing run approval flow. Opening a native session on a different Host and following up on a finished run require a separate address and access contract. Track those requirements in [#18776](https://github.com/QwenLM/qwen-code/issues/18776).
