# Daemon Web Shell: returning to a session

[English](recap-s3.md) | [简体中文](recap-s3.zh-CN.md)

## Gap and scope

App only checks tab visibility. A busy return is lost and four arbitrary blocks can spend a request, even after failure. Keep automatic recap opt-in, the existing workspace preference, manual command, hint and Managed behavior. Never enumerate sessions for generation or attach, restore or wake one.

## Decision

App supplies the selected chat, connection and editor invalidation to `useAutomaticRecap`. Keep at most 100 visits per tab keyed by workspace and session. Wait for the first qualified workspace settings lookup to settle before using the user fallback; otherwise a workspace opt-out may arrive too late. Retain the last visible assistant position before store reset. On hide or switch, freeze that position and the first departure time. The position (block ID for local navigation and a content fingerprint for comparison) is the handoff to S4, not a persisted transcript or a claim that the user scrolled to the end.

After three minutes away, consider only completed, nonblank main assistant output. Ignore thoughts, tool noise, subagents, system notices and history prepends. A fingerprint can miss identical repeated replies. Separate the departure position, pending attempt and last accepted success. Retry empty or failed attempts only on another qualifying return after a five-minute cooldown. Invalidate late answers on editing, sending, dismissal, clearing, ownership or activity changes. Never add transcript messages.

Only `session_recap` plus `session_recap_cached` allows switching back or waiting for idle and replay completion. Legacy servers retain only immediate idle tab returns. S2 must forward `{trigger: 'automatic'}` and enforce server-side caching and live-only access before rollout. No new protocol implementation here.

## Acceptance and open dependency

Use focused App tests for workspace isolation, time boundaries, replay, busy returns, stale results, failures, settings and manual independence. Compare Chromium before and after with deterministic daemon events and count requests, not just hints. Verify the actual automatic wire payload separately once S2 lands.
