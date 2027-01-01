# Retarget request feedback (R4)

[English](stack-retarget-progress.md) | [简体中文](stack-retarget-progress.zh-CN.md)

## Problem and scope

A rebase can reset the dependent session’s retarget bar. In a busy session a queued message can start before the enqueue response arrives, or disappear after deletion. The Web Shell bar needs to retain the identity of the request across these changes. The App forwards queue callbacks to the existing queue hook. The overview, daemon protocol and Git behavior stay unchanged.

## Evidence and decisions

Keep the requested repository, PR and branches independent of the panel and head SHA. Track direct admission by `promptId`. Label a session-wide wait as such. Ignore unrelated settlements.

Bind a queued request to its own callback and retain its mid-turn message ID or server prompt ID. A matching start event marks it running even before admission returns. A confirmed deletion or removal event allows manual retry, as does a failed or cancelled turn, only while the same action remains valid. Late callbacks from an earlier attempt cannot change the retry. Never retry automatically.

Injection into an existing turn, admission without an ID and ordinary completion leave the remote base unconfirmed. Reuse the scoped PR refresh action. Confirm only a matching repository, PR number and exact destination base. Missing capability, stale data or refresh errors cannot establish success. This local receipt does not verify the diff or CI and does not persist across sessions.

## Validation

Cover isolation, head changes, both orders of admission and start without a queue snapshot, confirmed deletion, injection, duplicate suppression and explicit retry. Exercise keyboard use, cancellation, single dispatch, settlement and remote verification in Chromium at 1280 and 375 px.
