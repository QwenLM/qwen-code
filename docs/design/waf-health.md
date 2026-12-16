# Watch and Fix S4: watch health

[English](waf-health.md) | [简体中文](waf-health.zh-CN.md)

## Problem and scope

Recent checks do not prove that scheduling works. A missing check can mean a first round, not an interruption. Change the SDK contract and Web Shell watch list only, without a new header action, card, timer or daemon API.

## Design

Share the watch row type through `@qwen-code/sdk/daemon`. Single and batch lists carry optional `health`. In `AutofixPrWatchesDialog` and `AutofixPrWatchSummary` reuse the phase pill, groups and `lastCheck` facts. Map `initializing` and `watching` to normal, `fixing` to fixing, `stalled`, `degraded`, `needs_human` and `paused` to attention, `completed` to ended. In the fleet decision view, map `stalled`, `degraded` and `paused` to attention rather than unwatched, while keeping ready-to-merge precedence. Keep terminal evidence and legacy phase descriptions without guessing new health from age. Translate in all five catalogs.

Offer `/autofix-pr resume <n>` for interrupted or degraded scheduled watches only with a matching task, original workspace and session, and consistent PR identity; paused health and a globally paused fleet block resume, and legacy task-less watches remain resumable. For a native watch without cron, require `nativeWorkspaceId` and the same generation in the owning workspace's listing. This requests confirmation with recorded options, not a new start with current fleet Ask/Auto preferences. Block duplicate dispatch while pending. Without proof, guide the user to check the original session; never substitute another session or global resume. Exclude health-bearing watches and legacy idle watches from batch starts. Legacy explicit restarts of ended or unscheduled records remain separate.

## Validation and limits

Check eight states, legacy rows, missing owners, pending clicks and batch cardinality with unit tests and isolated desktop/mobile browser fixtures. Acceptance requires one targeted prompt, no optimistic success, readable wrapping and no unintended start. S2 supplies health; S1–S3 own actual recovery. A task may already be running or disappear after listing; only subsequent daemon data confirms progress. No dedicated per-watch recovery route exists here.
