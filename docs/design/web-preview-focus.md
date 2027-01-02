# Web preview focus

[English](web-preview-focus.md) | [简体中文](web-preview-focus.zh-CN.md)

## Problem and scope

The live preview spends several rows on static hints and duplicate viewport shortcuts. Docked fullscreen keeps React state but moving its portal slot by detaching it can reload even hidden frames. S12 changes interactive Web Shell only, not saved snapshots, bridge messages, persistence or transcript exports.

## Decisions

- In `WebPreviewPanel` and `PreviewStatus`, group secondary guidance behind a localized disclosure. Keep loading, recovery, reload warnings and active picking visible. Compact actions by panel width, not window width. Group device shortcuts with `WebPreviewViewport`. Allow wrapping for a future capture action, version indicator above the frame and selection review below it.
- Use the existing right panel fullscreen button, drawer, focus containment, Escape and session composer. In `App.tsx`, move a dock with previews atomically in both directions, or leave it in place without native support. The fallback can be constrained by embedded host CSS; retaining the document takes precedence. Never change frame keys or clone the editor.

## Acceptance and risks

Check named controls, keyboard disclosure, reload warnings and recovery in unit tests. In Chromium check desktop and narrow layouts in light and dark, enter and exit with the host controls, and verify frame input, address draft, composer draft, diagnostics and picking survive. Verify no horizontal overflow or automatic send. Changing between dock and drawer by resizing the browser is a separate lifecycle, not a focus toggle.

## Open questions

None. Screenshot, selection review and version features are integrated separately.
