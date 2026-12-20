# Daily usage in Daemon Status

[English](usage-day-history.md) | [简体中文](usage-day-history.zh-CN.md)

## Problem and scope

Period charts and hover hints make consecutive days hard to compare on touch screens. Show the last 7 or 30 days and allow single-day inspection. Period paging, heatmap navigation and comparisons are out of scope.

## Design

Extend `/usage/dashboard` and the TypeScript SDK with optional `date` (daemon-local `YYYY-MM-DD`, today through 365 days ago, matching ledger coverage). Accept `date=yesterday` relative to the daemon clock, echo the resolved date and reject invalid dates. The SDK rejects historical requests when the daemon ignores the day. In `usage-dashboard-service.ts` filter totals, models, skills and daily points together; keep the heatmap and new `recentDaily` (30 days) anchored to today. Reuse cached sources and separate result keys. This avoids a second history request.

In `UsageDashboardTab` use the last recent day as today. Rows, yesterday, date input and day arrows select the same summary and model breakdown. Keep zero days, distinguish missing values and avoid mislabeling stale responses. Older daemons without recent rows retain period views.

## Acceptance

Check date boundaries, isolated cached results and unchanged period queries. Verify newest-first rows, seven/thirty switching, daily totals and model and skill changes on narrow and wide screens without hover. No open decisions.
