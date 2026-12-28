# Inbox event numbers (S1)

[English](inbox-number-s1.md) | [简体中文](inbox-number-s1.zh-CN.md)

## Problem and scope

The daemon keeps only active rows. A stable slot ID can point at a different version after a refresh. Give each accepted `(id, version)` a positive safe integer `eventNumber` for display as `E123`. This is not an action key. No UI, Agent policy or execution changes.

## Storage

In `serve/src/inbox/events.ts` and `collector.ts`, use one sequence across workspaces in the existing single-writer snapshot domain (runtime base, primary cwd, port). Replays retain the row; replacements allocate again. Backfill legacy arrays in storage order. During legacy upgrade, a row whose only invalid field is `pr` keeps the event with that field dropped; rows that still fail validation are skipped. Surviving rows receive consecutive numbers from 1, so numbering never overlaps and a malformed legacy array cannot block the upgrade. Atomically replace the private snapshot with active rows, the last 1000 displaced rows and a high-water mark independent of eviction. Only active rows feed sampling, bindings and actions.

Publish new numbers only after successful rename. Deferred or failed writes leave new events unnumbered until retry. Reject oversized writes and unreadable or inconsistent snapshots rather than resetting the counter. Never wrap at exhaustion. Deleting or rolling back the data domain, concurrent writers and downgrade to array-only readers are outside the guarantee.

## API and acceptance

`routes/daemon-status.ts`: daemon-global `GET /daemon/inbox/events/:eventNumber` takes decimal digits without leading zeros. Apply the list credential gate and current trusted registry visibility. Return `{event}` using the list projection, never internal fields. Hidden, expired and unknown numbers return the same 404. In `sdk-typescript/src/daemon`, `DaemonClient.getInboxEvent(123)` validates the matching numbered response; analysis accepts older unnumbered events.

Verify migration, replay, replacement, restart, eviction, failed persistence, credential and trust changes, and SDK validation. No open contract questions.
