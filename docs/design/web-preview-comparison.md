# Web preview comparison (S8)

[English](web-preview-comparison.md) | [简体中文](web-preview-comparison.zh-CN.md)

## Problem and scope

S6 exports a reviewed crop to a draft but cannot compare two visual states. Historical HTML is not a screenshot. Use only the existing authorized region capture or manually chosen image; no automatic capture, persistence, upload, attachment or send.

## Design

Keep two optional PNGs in `WebPreviewCapture`, outside the dialog lifetime but inside its workspace/session and preview URL/revision keys. Changing scope or unmounting drops both references. After cropping, explicitly set or replace either side using the existing bounded canvas export (including visible marks). Return to the picker and release the source bitmap. Draft save and permission denial keep their S6 behavior. No new toolbar action.

`WebPreviewComparison` labels dimensions and supports independent clearing. Default to proportional side-by-side images. For equal sizes only, offer a native keyboard range clipping the left image over the right with an opaque backing for transparency. Warn on unequal sizes rather than stretching. Use separate localized interaction copy.

## Acceptance and limits

Verify replacement, reset, isolation and denial in focused tests; check desktop and narrow Chromium for layout, keyboard, unchanged draft and zero prompts. Two encoded images cost memory until cleared or scope exit. Equal dimensions do not guarantee alignment; no registration or pixel diff. No open decisions.
