# Collapsed live Shell rows: output policy and waiting-state spacing

[English](running-commands-s1.md) | [简体中文](running-commands-s1.zh-CN.md)

## Problem and scope

The responsive row layout for running Shell commands is owned by
[running-shell-row](web-shell/running-shell-row.md). This document records the
output policy that layout must keep, plus two refinements: the expanded Shell
card is tightened only while it waits for output, and a collapsed running-shell
group advertises that it can be expanded. Results, approvals, background tasks,
transport, stored transcripts and completed cards are unchanged.

## Design

The collapsed row is **fail-closed about command output**: it renders only
derived facts (state, semantic description, a whitelisted command core, and a
countdown or elapsed clock) and never renders `rawOutput` text or a line-count
metric. Two independent reasons:

- Terminal output is untrusted text. A hand-written credential denylist cannot
  be closed entrance-by-entrance, so no output text belongs in the header.
- The transport's `totalLines` counts serialized terminal viewport rows
  (bounded by `terminalHeight`, default 24), not cumulative output, so a line
  count would mislead on long commands. A truthful counter needs a
  core/transport change and is out of scope.

Output remains available in the expanded card.

The expanded Shell card uses tighter section gaps and a compact waiting
placeholder **only while it is active, not cancelled, and has no output**.
Completed, failed and cancelled cards keep their existing spacing, including
cards that finished with no output. Cancellation is checked explicitly because
the marker is sticky in the transcript merge and can outlive an active status;
such a card already labels itself Cancelled. The shared tool-group padding is
untouched.

A collapsed group whose summary is a live Shell row dims its expansion chevron
slightly, so the affordance is visible without competing with the row content.
The hint applies only while collapsed and only when the live Shell rows are the
summary actually shown: a streaming thought takes over the header, and the hint
goes away with the rows. Hovering or focusing the group restores full opacity,
and expanding switches to the down chevron.

## Acceptance and open questions

Pin in a browser against the built bundle that no output text, credential or
line count reaches the collapsed row even when `rawOutput` carries them, while
the derived facts and clocks are still rendered, and that the page does not
scroll horizontally at phone width. Pin in component tests that the tighter
expanded spacing applies only to the active-with-no-output state — including
that a running card which already has output keeps the regular styling — and
that the chevron hint is present only for a collapsed running Shell group with
no streaming thought. The browser pin carries `@smoke` so PR CI executes it.
Check the document size gate. No open protocol questions.
