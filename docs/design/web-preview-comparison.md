# Web preview comparison (S8)

[English](web-preview-comparison.md) | [简体中文](web-preview-comparison.zh-CN.md)

## Problem and scope

S6 exports a reviewed crop to a draft but cannot compare two visual states. Historical HTML is not a screenshot. Use only the existing authorized region capture or manually chosen image; no background capture, persistence, upload, attachment or send.

## Design

`WebPreviewCapture` keeps two optional PNGs outside the dialog lifetime. Refreshing the same preview URL retains the comparison. Changing workspace, session or preview target, or unmounting the preview, clears both images and the saved selection. After cropping, explicitly set or replace either side using the existing bounded canvas export (including visible marks). Return to the picker and release the source bitmap. Draft save and permission denial keep their S6 behavior. No new toolbar action.

Only a **Before** image from a live capture stores crop coordinates, frame dimensions, preview viewport and zoom. Clearing it or replacing it with a file removes that selection. **Compare current result** requests fresh permission for one frame. If the viewport, its scroll offsets, zoom and frame dimensions still match, crop the same region, set **After** and open the slider automatically. Otherwise explain the change and let the user select a region on the new frame instead of applying stale coordinates.

`WebPreviewComparison` labels dimensions and supports independent clearing. Manual comparisons default to proportional side-by-side images. For equal sizes only, offer a native keyboard range clipping the left image over the right with an opaque backing for transparency. Give the mode checkbox and divider range distinct localized names. Warn on unequal sizes rather than stretching.

## Acceptance and limits

Verify replacement, reset, isolation, denial, same-URL refresh, authorized region reuse, manual reselection and file exclusion in focused tests. Check desktop and narrow Chromium for layout, keyboard, unchanged draft and zero prompts sent. Two encoded images cost memory until cleared or scope exit. Equal dimensions do not guarantee alignment; no registration or pixel diff. No open decisions.
