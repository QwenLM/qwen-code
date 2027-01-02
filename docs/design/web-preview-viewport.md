# Web preview viewport

[English](web-preview-viewport.md) | [简体中文](web-preview-viewport.zh-CN.md)

## Problem and scope

The desktop frame fills the panel and mobile sets only 390 px. A narrow panel cannot show a desktop breakpoint at a glance. Keep both shortcuts and the toolbar order. This is CSS layout simulation, not UA, DPR or touch emulation. No changes to tab reuse, navigation or bridge permissions.

## Design

- `web-preview.ts` retains `desktop` and `mobile` and adds a validated `{width,height,zoom}` to the same per-tab field. `App.tsx` checks restored values; the existing writer needs no change. Reject malformed dimensions (integers only, 240–3840 CSS px) and unknown zoom values.
- `WebPreviewViewport.tsx` provides a localized popover and sizing container for `WebPreviewPanel.tsx`. Adaptive uses available space. Fixed widths 375/390/430/768/1280/1440 use representative heights; custom width uses the current fixed height or a default. Rotation swaps fixed axes. Fit shrinks to both bounds without enlargement; 50/75/100% may scroll locally.
- Measure the panel independently of content. Set real iframe layout dimensions first, transform from the top left and clip unscaled overflow inside a scaled footprint. Report layout size and effective scale. Keep the frame key and source stable so the browser maps pointer coordinates and preserves page state.
- Armed Inspect registers a drawer-band overlay-stack layer so Escape cancels it before an enclosing floating drawer or App escape intents decide; closer overlays/tooltips and higher overlay-stack layers consume it first, and IME composition defers. Editable or keyboard-scoped targets get a macrotask to consume Escape first, the viewport popover unmounts on close so its exit layer cannot swallow a later Escape, and hidden preview tabs are inactive; a host cancel calls preventDefault so the App intent does not also run.

## Risks and acceptance

Check legacy restore and invalid input, media queries, unchanged input state, rotation, narrow-panel containment and scaled target selection in Chromium. Verify both direct and bridge frames; do not compensate coordinates twice. No open questions.
