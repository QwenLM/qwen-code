# Inbox Agent S1: daemon event snapshot

[English](inbox-agent-s1.md) | [简体中文](inbox-agent-s1.zh-CN.md)

## Problem and scope

The Web Shell inbox reconciles visible cards in a browser. A closed tab loses edges. S1 provides a process-global, authenticated current snapshot for the regular daemon, not a history, model, action queue, SDK or Web change.

## Design

- `serve/inbox` samples active, public, trusted bridge summaries every 3 seconds and daemon health issues every 30 seconds. `routes/daemon-status.ts` shares the health builder and registers `GET /daemon/inbox` and the app drain. `server/session-pr-refresh.ts` feeds existing project-checked PR sidecars through `run-qwen-serve.ts`; no chat scans or additional GitHub requests.
- Track blocking interactions, failures, observed running → idle completions, PR attention/ready/merged and issue codes. Missing sessions or snapshots are not resolution. Running baselines are process-local to avoid inventing completions across restart. Only fixed summaries and opaque hashes leave the collector. Identity is per workspace/session/kind and PR or issue; versions change on semantic changes or recurrence, not refresh clocks.
- Store up to 1000 events in an atomic private file scoped by primary workspace and port. Revalidate visibility on every read, including restored rows. Unknown workspaces remain hidden while registration settles. Coalesce writes and flush on drain. Invalid files start empty; storage failure leaves memory available.

## Constraints and acceptance

Sampling can miss short turns. Unloaded PR coverage follows the existing refresh schedule. At capacity, preserve existing versions and only replace the oldest row once it is 24 hours old. New identities may be omitted; eviction is not evidence of resolution. No cross-process locking. Verify isolated bearer denial and successful snapshots, deduplication and recurrence, partial coverage, trust revocation, restart, bounds and shutdown. No open decisions for S1.
