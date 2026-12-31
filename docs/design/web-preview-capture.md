# Web preview capture (S6)

[English](web-preview-capture.md) | [简体中文](web-preview-capture.zh-CN.md)

## Problem and boundary

The live preview inserts text, not pixels. Live voice streams a whole surface and the desktop origin registration is not a screenshot API. Neither should supply a preview image. Leave navigation, diagnostics, layout, bridge, and server unchanged.

## Design

- `WebPreviewPanel.tsx` supplies the outer iframe ref and a keyed `WebPreviewCapture.tsx` trigger. Chromium with Region Capture can bind a target to the iframe. Only a click requests video without audio. A browser surface alone does not identify this tab: require successful `cropTo` before `grabFrame`. Never read the frame DOM or estimate coordinates from screen dimensions. Stop all tracks after one frame, timeout, cancellation or unmount, including late grants.
- On unsupported platforms or failed isolation, let the user choose a screenshot file. Never substitute an uncropped stream. Require an explicit region, show the cropped result, and allow red rectangle annotations and reset. Review matters: Region Capture includes overlapping pixels. Keep source pixels in memory only.
- Focus Cancel while waiting. Only picker denial is silent; failure after a grant offers a retry. Leaving the active tab cancels pending work but preserves decoded edits in the same scope. Clamp typed coordinates to the current canvas. See [comparison](web-preview-comparison.md) for explicitly recapturing a reviewed region.
- `App.tsx` supplies a session-scoped context through both panel presentations. Only explicit local draft confirmation hands a PNG `PromptImage` to `restoreImages`, which appends and uses existing IndexedDB draft storage. No automatic save, upload, clipboard, or submission. S8 can reuse this handoff without the editor UI. Use separate capture translations.

## Acceptance and limits

Unit-test rejection, cleanup and stale results. Verify native capture, manual crop, annotations, cancellation, existing draft preservation and no send in Chromium. Check keyboard and narrow screens. No guaranteed native picker in embedded hosts; no full-page capture or automatic redaction. No open protocol decisions.
