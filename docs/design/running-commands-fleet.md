# Running Commands in Session Overview

[English](running-commands-fleet.md) | [简体中文](running-commands-fleet.zh-CN.md)

## Problem and scope

A busy session may be thinking, waiting or running several commands. The background flag also includes agents. Neither that flag nor session recency measures command silence. Show observed foreground Shell, background Shell and Monitor activity for loaded local workspace rows. Exclude Managed, standalone, history, task control and command details.

## Design

- Core tracks foreground lifetimes through settlement, and records output event times in memory. Reuse running background shell and monitor registries. Silence starts at launch until output arrives; monitor silence measures time since an event. Missing clocks stay unknown. Silence is not a hang diagnosis.
- CLI adds up to 16 observations per session to the existing ACP active-work heartbeat. Only fixed kinds and millisecond durations cross the bridge. Never copy titles, commands, arguments, identifiers, paths or output. Reject malformed observations independently of holds. These samples do not authorize eviction or advance catalog revisions.
- The bridge uses fresh reports from the owning channel only. Opt in only for the existing trusted workspace live-state projection (single and batch); keep generation checks, workspace filtering and batch limits. No process scans, transcript reads, session loading, new timers or per-session requests.
- Web Shell merges samples in the shared catalog. The sidebar highlights the longest reported command. Session Overview opens a read-only dialog over search/workspace matches with counts and descending runtime or silence, unknown last. Use existing workspace-qualified navigation. Show last reported samples, not extrapolated clocks or an idle verdict. Counts may be partial due to the cap, heartbeat cadence, disconnected clients or older peers.

## Acceptance and open questions

Check clock cleanup, sanitization, stale and missing reports, catalog replacement, sorting and navigation. Compare desktop and phone browsers with multiple sessions and verify no new task reads. No open protocol decisions.
