# Web preview versions (S11)

[English](web-preview-versions.md) | [简体中文](web-preview-versions.zh-CN.md)

## Problem and scope

The saved header can truncate its timestamp and label together. A live frame relies on longer help text. Make the source clear without changing navigation, empty states, tab reuse, capture status or toolbar layout. Comparison belongs to S8.

## Design

- `PreviewVersion` labels the validated URL in `WebPreviewPanel` and the snapshot in `SavedWebPreview`, independently of S3 `PreviewStatus`. Live identifies the source, not successful loading. Wrap saved controls and keep the existing saved label on transcript cards.
- Show local time only for valid `createdAt` and a turn ID only for unambiguous attribution. Prefer recorded attributions over legacy `turnId`; never infer an ordinal from partial history.
- The Artifact tool passes the publication URL to `saveArtifactSnapshot`. Only use that snapshot's `metadata.publishedUrl` for published HTML from this tool, checked by `parseWebPreviewUrl` against shell and daemon. Never infer from file URLs, titles or other tabs. `ArtifactPanel` forwards an optional action from `App` when web preview is enabled. Explicit activation focuses a live preview with the same workspace, source session and URL or opens a separate tab if none exists. No automatic requests, availability guarantee or replacement of missing content. Standalone library details have no tab opener.

## Acceptance and open questions

Unit and Chromium tests must distinguish both sources, hide unsafe or absent targets, and preserve isolation, download and missing-content recovery. Check narrow and desktop layouts. No protocol changes or open questions.
