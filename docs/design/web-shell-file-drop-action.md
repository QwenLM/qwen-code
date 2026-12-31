# Default file drop action

[English](web-shell-file-drop-action.md) | [简体中文](web-shell-file-drop-action.zh-CN.md)

WebShell and its shared customization context expose `fileDropAction?: 'upload' | 'attach'` for both main and split composers. Ordinary Daemon composers default to attaching and retain the sole available destination as a fallback. Neither destination available means no ingestion.

A Managed drop may write to the workspace only when the user chooses upload or the host explicitly configures `upload`. With no preference, ask when both destinations are available. If only upload is available, still ask and disable the attachment option. An unavailable `attach` preference must not trigger an automatic upload either. When only attachments are available, keep the attachment path.

A running turn in an existing Managed session does not revoke `inputAttachments`. Keep drafts and attachments intact. On send, sessions with queue support can submit validated inline UTF-8 text files. Images still require idle delivery; unsupported files and EXTERNAL attachments must not enter the queue. Rejection must not clear the draft.

Workspace uploads still require capability, workspace and trust checks. `attachmentsEnabled` governs attachments consistently across the add menu and drag-and-drop. `fileUploadEnabled=false` disables only uploads. Cancel a pending choice if availability, default action, session or workspace changes; never apply an old drop to a new target.

Reuse existing upload and attachment ingestion callbacks. Preserve batch filtering, drop cancellation, disabled behavior, image paste and upload directory handling. Cover the routing matrix and public props/context with component tests. Simulate browser drops to check zero writes before selection, explicit upload, queue payloads and draft retention across state changes.
