# Skill call history (S11)

[English](skill-usage-history.md) | [简体中文](skill-usage-history.zh-CN.md)

## Problem and scope

Recent shortcuts retain successful names, not attempts. Ranking scores and CLI session metrics cannot identify individual calls in the selected workspace. Show history by exact name in skill details for the active session's loaded top-level Skill tool records only. This is neither lifetime usage nor attribution to a particular installation.

## Design and limits

Reuse the activity already gated by workspace, connection and composer in `SkillsManagerPage`. Deduplicate by call ID, omit conflicting names, queries, command delegation and child calls. Do not parse slash text. Count attempts separately from successful and failed tool calls; distinguish cancellation and unfinished calls. Only confirmed loads and reuse receive those labels. Use server tool timing from the transcript, never replay timestamps or task time. Show newest records first, with a return to the current conversation, not an exact message link.

No new storage, raw session reads, model requests, protocol, message card or export changes. Missing scope or evidence is not zero usage. Cross-session history would need a scoped index and is deferred.

## Acceptance

Exercise deduplication, invalid timing, missing data and workspace changes in unit tests. Verify scope, durations, privacy and return navigation with desktop and touch Chromium against deterministic daemon events.
