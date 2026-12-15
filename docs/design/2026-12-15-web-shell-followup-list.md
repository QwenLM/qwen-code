# Web Shell follow-up list (S2)

[English](2026-12-15-web-shell-followup-list.md) | [简体中文](2026-12-15-web-shell-followup-list.zh-CN.md)

## Problem and scope

The transcript currently sends a two-line suggestion on click. Touch users cannot reliably inspect hidden text first. Change only `FollowupSuggestions.tsx`, its local messages and tests; retain `useFollowupTranscriptTail` and the existing daemon, composer, host and single-suggestion contracts.

## Decisions

- The body fills an empty editor and focuses it. If text exists, explain that the draft was kept instead: even append-mode insertion can replace selected text. Only consume a successful fill.
- A separate Send control keeps `data-web-shell-followup-chip` and calls `selectFollowupChip` with the original text and acceptance callback. Never submit draft attachments. Guard repeated activation without permanently locking retries: a dispatch is not proof of admission.
- Dismiss calls `onCommitFollowup`. Folding and showing full text are reversible local group actions, reset for new content. One full-text toggle avoids measuring overflow during resize and zoom. Use native buttons, semantic colors and local messages for all five languages.

## Acceptance and open questions

Component tests check disabled controls, focus, retries and draft safety. Browser tests exercise a live mock turn, narrow layout, 44px targets, full text, fill, dismissal and exact send payload. No open protocol questions.
