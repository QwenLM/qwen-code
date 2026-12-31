# Restoring images in local daemon sessions

[English](restore-session-images.md) | [简体中文](restore-session-images.zh-CN.md)

## Problem and scope

The live prompt contains image bytes and host paths. Its transcript stores text and `attachmentReferences` so the UI can show previews without duplicating image bytes. Rebuilding model history from the text alone loses those images on idle wake, load and resume.

Resolve saved user image references on the trusted local daemon only. Keep the transcript format, UI paging, resource attachments, remote and managed runtimes unchanged. A transcript without references cannot recover the originals through this path.

## Recovery

The history accumulator keeps transient references at the original prompt position, including queued messages merged into a user turn. It skips records that already carry inline images. A compression checkpoint replaces the earlier history and its references. Media edits are replayed against the restored images in the corresponding history prefix, so an explicitly cleared image stays cleared even when the same bytes are uploaded later.

Before installing model history, the host reads the current session's attachment directory using the read-only history reader and its existing configured-root and legacy-root rules. The reader checks file identity and size before allocation. A matching name, MIME type and byte count are required. The saved metadata has no digest to distinguish a replacement with the same name, type and size.

Available images regain their original order and host file hints. A cleared image keeps its hint for re-reading. A missing, unsafe or skipped image gets a visibility notice so the model can request the original before describing it. No lookup crosses into another session.

Rejecting the latest prompt drops its references but preserves edits affecting older images. Apply the image count limit after replay because edits distinguish identical images by occurrence. If one of several identical files in the same prompt is already missing, older records cannot reliably identify which copy was cleared. A surviving copy may also be omitted, with a hint for re-reading.

## Bounds and tradeoffs

Resolve newest references first, with up to 64 reads and 64 MiB of decoded files per restore. Each read is bounded by the recorded size, the 8 MiB upload limit and `QWEN_CODE_MAX_INLINE_MEDIA_BYTES`. At `imagePayloadThreshold` (default 20), restore at most `maxRecentImagesToRetain` (default 3). Normal request limits and model modality checks still apply. Images skipped before reading have no new verified path and may require re-upload.

## Acceptance

- Upload four images and then two more. Verify the same six byte sequences in order after idle wake, a paged load and a full restore.
- Remove the third file. Verify five surviving images and an explicit notice on resume. A new upload must still work.
- Check legacy storage, size and MIME mismatches, unsafe paths, queued messages, compression and repeated uploads across a media edit. Verify that the download response exposes no host path.
