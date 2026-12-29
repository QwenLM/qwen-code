# Hourly usage

[简体中文](usage-hourly.zh-CN.md)

## Problem and scope

Daily totals cannot locate a spike within a day. Add a compact token/request chart, collapsed rows and per-hour model details only to single-day Usage. No new persistence, polling or changes to daily accounting.

## Design

Core groups timestamped ledger requests by daemon-local hour, respecting the stored day and existing runtime deduplication. Reuse cached evidence where complete; if needed, stream only the selected month from the same trusted roots. Reconcile against the snapshot, never distribute session-only totals. Report partial coverage. Merge repeated clock hours; mark skipped hours unavailable. The daemon returns optional `hourly` in the existing dashboard and caches day results. The SDK mirrors the response. Web Shell shows current and future states at snapshot time. Selecting a bar or row changes local details without fetching. Older servers omit the panel.

## Acceptance

Verify date isolation, unique sessions, model totals, zero versus future, DST, partial history, period exclusion, keyboard and touch navigation without overflow. No open decisions.
