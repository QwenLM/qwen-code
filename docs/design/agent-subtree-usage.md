# Output and tool usage in agent details

[English](agent-subtree-usage.md) | [简体中文](agent-subtree-usage.zh-CN.md)

## Problem

In #9522 a user comparing parallel delegations needs to tell a parent's own work apart from work delegated further down. The terminal already shows the selected agent's counters and up to five children. Summing those rows misses grandchildren and hidden siblings.

## Decision

In the CLI background view, `BackgroundTasksDialog.tsx` takes one registry snapshot per render. For a parent, show self usage and the sum for its registered subtree. For a leaf, show self usage only. Count output tokens and tool calls separately. A parent's delegation call stays with the parent. The counters measure activity, not cost or remaining context.

`agent-forest.ts` follows parent IDs back to the selected agent using the same cycle and eviction rules as the breadcrumb. Count each ID once, regardless of order, status or foreground/background delivery. Use the latest counters, never a running sum across renders. Show how many agents reported stats. Missing stats are unknown, while an explicit zero is a measurement.

## Limits and validation

Eviction can disconnect descendants and resuming can reset counters. These totals cover only the currently registered, connected agents. Historical accounting and streaming progress text remain separate work. No registry writes or extra model input are needed.

With a parent and two descendants reporting 100, 30 and 50 output tokens and 2, 1 and 3 calls, expect 100 and 2 for self, 180 and 6 for the subtree. Check missing reports, a hidden sixth child, an unrelated root, repeated renders and a parent cycle. Verify the terminal keeps space for live activity.
