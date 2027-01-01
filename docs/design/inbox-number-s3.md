# Inbox S3: trace Agent activity by event number

[English](inbox-number-s3.md) | [简体中文](inbox-number-s3.zh-CN.md)

## Problem and scope

A case can receive newer versions while a decision is running. Its current refs and correlation key cannot prove which version led to a decision. S3 adds a read-only serve query, not numbering, SDK/UI changes, new learning samples or execution policy.

## Design

`GET /daemon/inbox/agent/events/123/trace` (display E123) uses the Agent strict and primary gates and no-store. `daemon-agent.ts` resolves a positive safe decimal only through S1's `inbox.lookup(eventNumber)`. The collector checks publication and current trust; the Agent also checks workspace authorization. Never fall back to `current()`. Invalid input returns 400; absent or unauthorized workspaces return 404. Never use the number as authorization.

`case-store.ts` stores a private proposal snapshot with exact refs. Join history and intent outcomes by decision ID, not by the current case state. Same-event reference recovery also adds the recovered ref to matching proposal snapshots while retaining the original. For old rows only a single seen ref is unambiguous; same-event reference recovery keeps its alias group eligible only while that group covers every seen ref, and this fallback applies by decision ID only when that ID has no proposal snapshot anywhere. That keeps earlier events exact even after another decision is proposed on a recovered ref or a newer version arrives. Automatic and manual retries record the original decision ID on the retry history entry. Match executor audit including merged refs within the same workspace. Return session identifiers, not transcripts or private dispatch keys. `daemon-agent-learning.ts` exposes visible retained episodes internally; project only matching case/decision or audit execution undo records (matched by either link). No new public case or episode fields. Disabling learning stops new episode capture but does not hide retained visible episodes from this audit query. Unavailable case or learning storage returns 503 behind the same gate rather than a partial trace.

## Acceptance and integration

Test authorization withdrawal, malformed numbers, version turnover, restart, legacy rows, merged executions, episode isolation, recovery followed by another proposal across a third version, and restart-triggered automatic retry history. Missing or expired evidence is not reconstructed. The extra optional case data increases journal size; older strict readers cannot downgrade after new writes. [S1](inbox-number-s1.md) retains the last 1000 displaced events. After replacing a PR head and restarting the collector, the old number must still trace its decision while the current number must not. Evicted numbers return 404.
