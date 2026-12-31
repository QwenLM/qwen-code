# Web preview viewport

[English](web-preview-viewport.md) | [简体中文](web-preview-viewport.zh-CN.md)

## Problem and scope

The desktop frame fills the panel and mobile sets only 390 px. A narrow panel cannot show a desktop breakpoint at a glance. Keep both shortcuts and the toolbar order. This is CSS layout simulation, not UA, DPR or touch emulation. No changes to tab reuse, navigation or bridge permissions.

## Design

- `web-preview.ts` retains `desktop` and `mobile` and adds a validated `{width,height,zoom}` to the same per-tab field. `App.tsx` checks restored values; the existing writer needs no change. Reject malformed dimensions (integers only, 240–3840 CSS px) and unknown zoom values.
- `WebPreviewViewport.tsx` provides a localized popover and sizing container for `WebPreviewPanel.tsx`. Adaptive uses available space. Fixed widths 375/390/430/768/1280/1440 use representative heights; custom width uses the current fixed height or a default. Rotation swaps fixed axes. Fit shrinks to both bounds without enlargement; 50/75/100% may scroll locally.
- Measure the panel independently of content. Set real iframe layout dimensions first, transform from the top left and clip unscaled overflow inside a scaled footprint. Report layout size and effective scale. Keep the frame key and source stable so the browser maps pointer coordinates and preserves page state.
- Armed Inspect treats Escape as a lowest-priority fallback: IME composition, editable or keyboard-scoped targets, open overlays/tooltips and registered overlay-stack layers consume it first, and the viewport popover unmounts on close so its exit layer cannot swallow a later Escape. Hidden preview tabs ignore Escape; the host cancels only when the panel is visible and Escape remains unconsumed, calling preventDefault so global Escape intents do not run twice.

## Risks and acceptance

Check legacy restore and invalid input, media queries, unchanged input state, rotation, narrow-panel containment and scaled target selection in Chromium. Verify both direct and bridge frames; do not compensate coordinates twice. No open questions.
