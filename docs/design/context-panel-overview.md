# Web Shell context overview

[English](context-panel-overview.md) | [简体中文](context-panel-overview.zh-CN.md)

## Problem

The sidebar repeats the used count and hides the largest categories. Window space includes the reserve. Free space excludes it. Cached tokens overlap the categories.

## Design

Keep transcript snapshots unchanged. In `ContextUsagePanel`, show one meter and the distance to the automatic compression threshold when known. Otherwise show window space if known. Treat cache as an annotation. Show estimated categories in descending order with bars relative to used tokens. When estimates exceed the total or the denominator is unknown, omit ratios and scale bars to the largest category. Keep all counts unchanged. Keep details collapsed. Preserve file names, keyboard access and read-only previews. Increase touch targets. Show only observed changes, not forecasts.

## Verification and limits

Check `60k / 100k` with a `10k` reserve: show `30k` before compression. Test missing Managed data, over-limit readings, long paths, refresh and session changes. Verify desktop, tablet and phone layouts. Do not infer missing server identities or change the protocol.
