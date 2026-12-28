# Fullscreen tables and Web Shell nightly checks

[English](2026-12-13-web-shell-nightly.md) | [简体中文](2026-12-13-web-shell-nightly.zh-CN.md)

## Observed failures

[The browser run](https://github.com/QwenLM/qwen-code/actions/runs/48929532300/job/150488108940) reported a 784 px table in an 800 px viewport and an 828 px table in an 844 px viewport. The fullscreen surface starts at the top edge and inherits a height cap that reserves a 16 px margin for ordinary dialogs. Retrying the same layout leaves the gap in place.

## Changes

Only the fullscreen table overrides that cap. It uses the dynamic viewport height minus the existing bottom keyboard inset. Ordinary dialogs keep their margins. No viewport measurement or listener is added.

The browser fixtures also need to distinguish which behavior they exercise.

- A trusted secondary workspace exposes MCP, Extensions and Settings. Skills and Channels require additional capabilities. Check the complete ordered menu and the workspace-specific counts. Opening MCP from the primary menu must show a configured primary server in the MCP tab. Mock the runtime status and server list only for that workspace.
- A model row can contain a reset control beside its picker. Select the picker without relying on button order and keep the option and save assertions.
- Start with the newest session selected so the preview tests manual expansion. Selecting a hidden row deliberately widens the list.
- Exercise the Recent catalog fallback without live state. The live-state cases keep their capability and watermark checks.

## Acceptance

At 1280 × 800 and 390 × 844 the table must reach the bottom edge with no keyboard. Preserve scrolling, focus restoration and narrow Shadow DOM controls. Check the keyboard-aware cap, both menu variants, model route selection, preview expansion in English and Chinese, and badge removal after a catalog refresh. Keep retry counts and timeouts unchanged. The tests use mock daemon responses and do not validate a live backend.
