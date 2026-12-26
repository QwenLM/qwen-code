# Draft image previews on narrow Web Shell hosts

[English](2026-12-23-composer-image-preview.md) | [简体中文](2026-12-23-composer-image-preview.zh-CN.md)

## Problem

Opening a draft image uses the artifact drawer when the Web Shell cannot dock it. The drawer can cover the editor, so inspecting a screenshot interrupts typing.

## Design

When the artifact panel would be a drawer, put the draft image directly above the existing composer. The image occupies bounded space in the conversation layout rather than opening a modal. Where the artifact panel can dock, keep the existing preview behavior. Message images and other artifacts keep their existing routes.

Use the composer's current attachment as the source; removing or sending it also removes the preview. The preview does not remount the editor or intercept its keys, including IME Escape. A native thumbnail button opens or switches the image, and a close button returns focus to the existing editor. No additional setting or dialog is needed.

## Verification

In Chromium, paste images into an unsent draft on a narrow host and check that the enlarged image, editable draft, and Send control are visible together. Switch images, resize, enter a multiline draft, exercise keyboard and composition events, and close the preview. Verify that the selection and attachments are preserved and there was no send request. On a wide host verify that draft images still open in the dock.
