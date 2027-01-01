# Retarget request feedback (R4)

[English](stack-retarget-progress.md) | [简体中文](stack-retarget-progress.zh-CN.md)

## Problem and scope

The dependent session bar loses admission identity and may reset when a rebase changes the head. Only change `SessionStackSyncCard.tsx`, its progress logic, messages and tests. No overview, App wiring, daemon changes or automatic Git actions.

## Evidence and decisions

Keep the requested repository, PR and branches independent of the panel and head SHA. Track direct admission by `promptId`; an outstanding request can show execution and pending human interaction. A session-wide wait is labelled as such, not attributed to the request. Ignore unrelated settlements. A failed or cancelled request allows explicit retry only while the same action remains valid. Queue admission without an ID and ordinary completion leave the base unconfirmed. Never retry automatically.

Reuse the scoped PR refresh action. Confirm only a matching repository, PR number and exact destination base, not disappearance, turn completion, diff or CI. Missing capability, stale data or refresh errors are not success. Receipts are local UI state, not durable jobs.

## Validation

Check isolation, head changes, queue removal, duplicate suppression, failure and retry in unit tests. Exercise keyboard, cancellation, one dispatch, settlement and remote verification in Chromium at 1280 and 375 px. No open protocol decisions for R4.
