# Running commands S4: chat output

[English](running-commands-s4.md) | [简体中文](running-commands-s4.zh-CN.md)

## Problem and scope

Opening a Shell row mounts the entire command and available output, even for a quick progress check. Change only the interactive chat output slot. Keep group summaries, task chips, session lists and exports unchanged. A call ID is not a background task handle; provide no stop or turn cancellation action.

## Design

`ShellOutputPreview` shares the `ShellToolOutput` heading. Use structured terminal `shell_result` v1 outcomes and errors, never infer failure from exit code alone or parse legacy log footers. Show the latest three nonblank lines within a 4096 UTF-16 unit tail, at most 160 characters per line, after ANSI handling and control escaping. ANSI handling uses one bounded escape tokenizer for CSI (including C1), OSC and two-/three-character escapes: a sequence cut by the tail boundary is dropped instead of leaking fragments, and over-cap lookback fails closed. Over-cap string controls (OSC/DCS) whose opener is outside the lookback window are resolved by a forward escape pass; an over-cap body-byte run with no validated opener drops only that run rather than consuming a following final byte. Live-frame token cuts use the same bounded boundary recovery. Per-line truncation keeps whole code points before control escaping, and a surviving first line cut at the tail boundary is marked with a leading ellipsis. Bound live token traversal too. Very long blank tails may hide earlier content. Do not serialize unknown objects in the preview or read beyond the projected payload.

Mount the existing full card only on demand, inline on desktop or in the shared bottom Drawer on mobile, preserving scrolling, available command/output copy and truncation notices. Use a CSS module, five language catalogs of `runningCommands.output.*` messages and transcript build isolation. No new polling or wire changes.

## Acceptance and open questions

Verify streaming replacement, long and empty output, errors, ANSI, escaping and translation coverage in unit tests. Check keyboard and touch disclosure, copying and closing in Chromium, and check the document export budget. No open questions.
