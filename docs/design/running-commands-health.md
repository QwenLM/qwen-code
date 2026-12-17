# Background shell time in the composer chip

[English](running-commands-health.md) | [简体中文](running-commands-health.zh-CN.md)

## Problem and scope

A foreground wait can obscure a background build. Identify the build without adding a second status row above the composer.

## Design

- Show the single shell’s daemon label (description, then command or ID) and elapsed time inside the existing button; use the same label for its title, picker row and explain label, truncating only the chip body at 120 characters before the time. Multiple shells keep the localized count and task picker. CPU and output stay in task details; there is no new poll or sample channel.
- Use the detail view’s live runtime clock. Running task `runtimeMs` participates in the tasks ETag, so re-polling after a remount or session switch returns a fresh 200 instead of replaying a stale 304 baseline; a 304 still refreshes snapshot freshness without resetting the runtime anchor. After 10 seconds without an accepted snapshot or on disconnect, fall back to the count; keep the chip mounted through that fallback so reconnect resumes the same runtime anchor. Match both owner and session before returning tasks.

## Acceptance and open questions

Check single-line layout at desktop and phone widths (including a long single-shell label keeping the timer visible), cached polls, focus across count changes, details, help and terminal removal. No open questions.
