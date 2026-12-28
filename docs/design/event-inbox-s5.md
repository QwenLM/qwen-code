# Event Inbox: session relationships and turn retry

[English](event-inbox-s5.md) | [简体中文](event-inbox-s5.zh-CN.md)

## Problem and scope

Parent labels are passive, PR bindings repeat across sessions, and the embedded ChatPane can continue interrupted sessions but cannot retry a failed model turn from the inbox. This is a Web Shell change only. Event identity, ordering, resolution, local acknowledgements and daemon APIs stay unchanged.

## Design

- Index loaded cards in EventInboxPanel, independently of filters. Card and EventInboxSidePane share a parent button using the parent's workspace or standalone context. Prefer the same workspace, then a unique trusted workspace match. Missing, ambiguous or self references are not links. Never cross the standalone boundary.
- Count distinct scoped sessions per validated canonical PR URL and matching number. Show counts above one inline, without grouping events. Counts cover loaded sessions only.
- Offer retry only for active `turn_errored` and `sub_session_failed` events. Use the embedded ChatPane's recovery models and lock, never the outer editor. Require an idle matching owner and a terminal retryable error tied by prompt ID to plain user text. Do not reconstruct attachments, replay tools or infer missing identifiers. Confirm the text, check fresh status and revalidate the transcript before sending. Use TurnModelSwitch for model errors and leave interrupted recovery to SessionRecoveryBanner.

## Validation and limits

Unit tests cover owner collisions, PR normalization and unsafe transcripts. Chromium checks separate events, navigation and recovery against mock daemon traffic. No automatic retries or acknowledgement. A server-side atomic turn precondition is outside scope; stale clients without sufficient evidence cannot retry. No open questions.
