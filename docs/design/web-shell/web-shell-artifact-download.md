# Web Shell artifact downloads

[English](web-shell-artifact-download.md) | [简体中文](web-shell-artifact-download.zh-CN.md)

## Goal

Ensure users can consistently download every artifact type that already exposes
safe, readable bytes in Web Shell — from transcript cards, the side preview
panel, and the workspace artifact library — as well as bounded Managed tool
outputs in browsers that do not implement `showSaveFilePicker`.

## Scope and boundaries

### Supported

1. **Workspace artifacts (`storage === 'workspace'`, status `available` or `changed`)**
   - Transcript `TurnOutputs` cards, side-panel artifact detail tabs, standalone
     file preview tabs, and the `WorkspaceArtifactLibraryPage` detail pane all
     provide a download action.
   - Previews that lacked a download button — `HtmlArtifactPreview`,
     `MarkdownArtifactPreview`, `FileArtifactPreview`, `CodeReviewArtifactDetail`
     (both the `.json` artifact and its linked Markdown report), and the
     range-paged `WorkspacePdfRangePreview` (`>= 4 MiB`) — now expose a single
     download control without duplicating the built-in download buttons already
     rendered by `DocxPreview`, `SpreadsheetPreview`, `PdfAttachmentPreview`, or
     `ImageArtifactPreview`.
   - `ReviewChanges` keeps the existing HTML/Markdown download button beside
     preview; arbitrary workspace files remain downloadable from the workspace
     file browser.
2. **Saved webpage snapshots (`storage === 'published'`, `status === 'available'`, `metadata.artifactType === 'web_preview_snapshot'`)**
   - Downloadable directly from `SavedWebPreview` (using the raw fetched HTML
     rather than the sandboxed preview iframe wrapper) and from transcript
     `TurnOutputs` cards when a live `sourceSessionId` and
     `readSessionArtifactContent` client are available.
   - Download filenames are sanitized from `artifact.title` and fall back to
     `saved-webpage.html`, matching the server header.
3. **Managed tool-result artifacts (`ManagedToolResultPanel` & `ManagedArtifactLibraryPage`)**
   - Hosts supplying `saveArtifact` and browsers supporting
     `window.showSaveFilePicker` keep unbounded streaming downloads with full
     backpressure (`maxDownloadBytes === undefined`).
   - Browsers without `showSaveFilePicker` and without a custom `saveArtifact`
     (Safari, Firefox, mobile browsers, non-secure HTTP contexts) fall back to a
     bounded in-memory Blob download capped at `16 MiB`
     (`MAX_MANAGED_BROWSER_BLOB_DOWNLOAD_BYTES`), preserving `If-Match`,
     revision, exact byte-length verification, `application/octet-stream` MIME
     isolation, and `AbortSignal` cancellation.
   - Artifacts larger than `maxDownloadBytes` hide the Download button and
     display a localized explanation that streaming download support is
     required, while keeping bounded page-by-page reading available.

### Intentionally unsupported

- `storage === 'external_url'` and non-snapshot `storage === 'published'` URLs
  (cross-origin remote URLs and untrusted `file://` locators).
- Metadata-only daemon `storage === 'managed'` records without readable byte
  payloads.
- Missing workspace files (`status === 'missing'`), directories, and workspace
  files exceeding the 100 MiB `MAX_WORKSPACE_FILE_BLOB_BYTES` limit.
- Read-only offline `/export html` transcripts (`import.meta.env.MODE === 'transcript'`),
  which also tree-shake snapshot download code and interactive-only copy so the
  document export renderer JS byte budget is preserved.

## Design decisions

- **Single shared download hook & frame (`WorkspaceFileDownloadBar.tsx`)**:
  Centralizes concurrency locking, unmount/path-switch cancellation, and error
  clearing while keeping `ArtifactPanel.tsx` below its TS file-size ratchet
  ceiling.
- **No extra list-row chrome**: List rows in `ArtifactsListPanel`,
  `EnvironmentPanel`, and `WorkspaceArtifactLibraryPage` remain uncluttered;
  the download action lives in the opened preview/detail bar.
- **No duplicate preview bars**: `WorkspaceFileDownloadFrame` wraps only
  `HtmlArtifactPreview`, `MarkdownArtifactPreview`, and `FileArtifactPreview`
  when `showDownloadBar && !previewOnly`, preventing duplicate bars on nested
  `LargeDocumentPreview` source views, `SourceDetail`, and Office/PDF/image
  previews.

## Acceptance criteria

- HTML, Markdown, source/JSON/CSV, Code Review (`.json` + `.md` report), and
  range-paged `>= 4 MiB` PDF workspace artifacts can each be downloaded from the
  side preview panel and workspace artifact library with a single download
  button, and missing files omit the bar.
- Saved webpage snapshots (`web_preview_snapshot`) download raw HTML with a
  sanitized `.html` filename from both `SavedWebPreview` and `TurnOutputs`
  cards; non-snapshot published links do not gain a download button.
- Managed tool outputs `<= 16 MiB` download in browsers without
  `showSaveFilePicker`; outputs `> 16 MiB` refuse before opening a stream and
  show `managed.result.downloadTooLarge`; streaming `showSaveFilePicker` and
  host `saveArtifact` paths remain unbounded with zero Blob buffering.
- TS file-size ratchet, `@qwen-code/web-templates` export renderer byte budget,
  and all focused unit/E2E checks pass.
