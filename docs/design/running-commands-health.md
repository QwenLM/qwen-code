# Background shell time in the composer chip

[English](running-commands-health.md) | [简体中文](running-commands-health.zh-CN.md)

## Problem and scope

A foreground wait can obscure a background build. Identify the build without adding a second status row above the composer.

## Design

- Show a single running shell’s description (then command or ID) and elapsed time inside the existing button. Truncate the name before the time. Multiple shells keep the localized count and task picker. CPU and output stay in task details; there is no new poll or sample channel.
- Use the detail view’s live runtime clock. A 304 refreshes snapshot freshness without resetting the runtime anchor. After 10 seconds without an accepted snapshot or on disconnect, fall back to the count. Keep the chip mounted through that fallback so reconnect resumes the same runtime anchor. Match both owner and session before returning tasks.

## Acceptance and open questions

Check single-line layout at desktop and phone widths, cached polls, focus across count changes, details, help and terminal removal. No protocol changes or open questions.
