# Upload pasted Web Shell images before sending

[English](./web-shell-pasted-image-upload.md) | [简体中文](./web-shell-pasted-image-upload.zh-CN.md)

## Problem

Pasting an image creates a local preview. The Web Shell currently uploads the image after Send, so a conversation can appear idle while several attachment requests finish.

## Design

- Start uploading each image after the composer reads it from the clipboard. Use the existing session attachment capability and upload API. A draft without a session uses the composer's existing session creation and draft migration flow.
- Show progress beside the thumbnail. For chunked uploads, count acknowledged bytes and mark the image complete after the server returns the attachment reference. The composer blocks button, keyboard, and programmatic submission while a pasted image is uploading or has failed. Removing a failed image lets the user continue.
- Keep each prepared reference in memory with its image and owning session client. Direct and queued prompts take a matching reference and use the normal attachment admission and cleanup paths. Removing an image or leaving its draft cancels work and releases an unused reference. Stored drafts retain the original image data for restoration.
- Clipboard uploads apply to sessions that support attachment uploads. File picking, drag-and-drop, and images submitted through the inline compatibility path keep their existing behavior.

## Acceptance

- Pasting two images starts both uploads before either needs a send action. A chunk response updates the progress indicator, and the send controls stay blocked until both uploads complete.
- Sending uses the two existing references once. A failed upload can be removed, an interrupted upload releases its resources, and a new session keeps the pasted images in the correct draft.
