# Responsive composer usage

[English](responsive-composer-usage.md) | [简体中文](responsive-composer-usage.zh-CN.md)

## Decision

`ComposerUsageStats` currently clips two groups independently. Keep one quiet line for Daemon and Managed: turns, cumulative tokens (not context occupancy), cache hit, output speed. Drop icons. As space runs out, omit cache below 40em and then speed below 27em. Tighten inline padding and letter spacing below 21em to fit longer localized readings. Below 18em use `#123456 · 987.65M tok` with the localized token unit, dropping the unit below 13em to leave room for wider font metrics. Keep the full reading accessible and open usage directly. Preserve input and output in the tooltip even without cache data. Explain the speed sample or fallback, use the localized token-rate unit in `StreamingStatus`, and show positive turn counts in `TokenUsagePanel`, including timeline-only and unavailable layouts. No changes to requests, counters or header actions.

## Verification

Check wide, phone and narrow containers, long numbers and enlarged type. Visible metrics must remain whole without adding rows. Verify missing fields, updates and one-click navigation. The em thresholds are calibrated against measured localized font metrics; re-run the composer-usage boundary e2e after changing fonts or copy.
