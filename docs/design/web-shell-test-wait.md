# Test progress in Web Shell waits

[English](web-shell-test-wait.md) | [简体中文](web-shell-test-wait.zh-CN.md)

## Problem and scope

[Wait context](web-shell-wait-context.md) shows build counts but only a timer for tests. Support explicit Vitest runs and Playwright test commands, not opaque npm scripts, watch sessions or shell chains. Do not change the daemon, runner options or polling frequency.

## Design

`LiveCommandSummary` selects a test parser alongside the existing build parser. `test-run-progress.ts` reads the same bounded 64 KiB tail. Use the latest Vitest Tests summary (including skipped and todo outcomes); its total can grow during collection. Non-interactive Vitest may only report a final summary. For Playwright list output count distinct result rows under one run header, not the greatest worker index. Keep the header total and observed row indices for the lifetime of one target so progress survives the header scrolling out of the bounded tail and never decreases. Only an explicit failure summary supplies the Playwright failure count, and it cannot exceed observed result rows: even an expected failure prints ✘. Withdraw on retries or ambiguous output for that sample; later valid evidence can recover unless a cursor-marked line reporter locks line-position mode. A line reporter index means current position, not completion: show it with the timer. Only explicit task links can replace the timer with a result fraction. Localize counts in `live-command-messages.ts`; never render test names or logs. Reporter-like user output can imitate counts; these are display hints only.

## Acceptance and verification

Exercise real passing, failing and skipped tests, repeated snapshots, reordered results, missing totals, retries, truncation and stale targets. Check linked and unlinked bars in component tests. Missing evidence must leave the timer intact. No open decisions.
