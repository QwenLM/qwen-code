# Web Shell analysis report publication: Phase 1

[English](web-shell-analysis-report-publication-phase-1.md) | [简体中文](web-shell-analysis-report-publication-phase-1.zh-CN.md)

Status: proposal (2026-12-29). These are requirements, not implemented behavior or measured results.

## Goals and boundaries

W12 local analysis reports are limited to one panel. Preserve their offline preview and download path without artifact registration. Activate the new flow only when the user explicitly adds content to a session report or opens the report. Explain before the first save that the session's server will store the snapshot.

Users can combine charts, tables and selected conclusions across turns in one session, reorder and retitle blocks, recover a draft, review it and download or publish a static report. Phase 1 excludes automatic generation, live queries, scheduled refresh, cross-session collection, a version center and custom access control.

## R1.0: zero added model context (P0)

**Web Shell and Serve perform deterministic operations. Reports may consume existing model output but must never feed back into model context automatically.** This blocks both waves across all slices; it is not a deferred performance optimization.

- Do not change default system instructions, tool lists or schemas, skill discovery descriptions or cache prefixes. Add no model tools and never ask the model to call `artifact`.
- Adding, editing, saving, previewing, downloading, checking, publishing and registering artifacts trigger zero model calls. Publish via Web Shell → Serve → `ArtifactPublisher`. Register assets separately without synthetic messages, tool calls or results. If registration writes model history, isolate that path first.
- Never automatically include drafts, images, summaries, links or publication events in later requests, compression inputs, restored history, automatic memory, forks or subagent context. Neither remove nor reinsert existing conversation content. Report-attributable input token growth must remain zero even when coding resumes after publication.
- Load the editor on demand. Startup, listing and switching ordinary sessions must not read drafts, create directories, initialize publishers or add report requests, polling, event subscriptions or background tasks. Do not embed reports in general session responses.
- Future AI editing requires a separate design, explicit user activation and bounded inputs without expanding default context.

## Snapshots and drafts

Keep one `schemaVersion: 1` draft per session with `id`, `revision`, title, description, timestamps and ordered `blocks`. Capture only selected plain `text`, visible columns and cells for `table`, and frozen PNG images for `chart`. Recheck source permissions and selection before capture. Source changes do not refresh snapshots. Charts exclude backing tables. Never automatically collect SQL, paths, credentials, hidden fields or full conversations.

Record source kind, selection or filter scope, capture time, captured dimensions, known available dimensions, sampling and truncation per data block. Show scope on each block, mark unknown totals and never present returned results or samples as the full dataset.

Require a nonblank display label for each column and nonblank alternative text for each chart. Keep column keys out of the HTML. Display missing cells as `∅ NULL` and leave empty strings blank.

Limit each report to 30 blocks, each table to 100 rows × 20 columns and each text field to 4,000 Unicode code points, including individual string cells and metadata. PNG images have a separate 512 KiB limit per image before base64 encoding. Limit drafts to 5 MiB and rendered HTML to 8 MiB. Respect lower host limits. Reject excess explicitly without clipping. For an oversized cell, identify the block, row and column, counting each from 1.

## Session API and isolation

Serve exposes GET, PUT and DELETE at `/session/:id/report` and POST at `/session/:id/report/preview`. The publication phase adds the routes below. Resolve the session owner's runtime and check identity, workspace, trust and operation permissions on each request. Reject unknown or unavailable targets without falling back to the primary workspace. Read-only hosts cannot write or publish.

Save drafts atomically in session runtime storage, not the project tree or persistent browser storage. Debounce text edits by 500 ms and save structural changes immediately. Check `expectedRevision` on writes and deletes; return 409 on conflict and preserve unsaved edits. An explicit `DELETE` body `{discard: true}` can clear a recoverable unreadable draft. The server saves an empty record with the next revision, or starts at a fresh opaque numeric revision when the previous counter cannot be read or incremented. Readable drafts require their revision. Future schema versions, drafts above the read limit and unreadable storage that cannot be safely replaced return 500. Clear the view and isolate late responses on session switches. Delete drafts with sessions without promising recall of distributed files.

Keep unsaved edits in memory while the same trusted workspace and session reload their transcript. Pause writes during recovery. While project hooks await approval, hide the dialog so the approval card remains usable, then restore the draft without fetching it again. Discard the in-memory state and cancel outstanding requests if the API client, workspace or session changes, or access is lost.

Let the input method handle Escape during composition. An ordinary close must confirm any unsaved additions, including those awaiting legacy recovery, and return keyboard focus to the opener if available. Verify both flows with a pending approval and a peer message deletion, then check that an explicit save still uses the original revision.

Core locks the owning project's draft before removing the transcript, even when the draft directory does not exist yet. It removes the draft after successful transcript removal, including direct CLI and ACP deletion. If draft cleanup fails after transcript removal, finish metadata cleanup and surface the draft error. A report DELETE retains its revision with a null document. A workspace move across storage roots locks both endpoints against writers and carries that revision with the transcript. A retry can reuse a matching empty revision staged in a destination with no transcript. Other destination state and source draft content block the move. On partial failure retain the revision wherever the transcript remains. Writers recheck ownership under the lock. A daemon-to-daemon transfer rejects sessions with any saved report state, including an empty revision.

## Preview and publication

1. After saving, Serve validates structure, limits, PNG format and dimensions, escapes text and deterministically renders self-contained HTML. Block scripts and external requests and sandbox the preview. Preview, download and publication use the same final document.
2. Show content, scope, potentially sensitive fields, destination and visibility. Warnings do not guarantee redaction. Block detected credentials, invalid content and unauthorized targets. Bind a short-lived `publicationId` to the user, session, revision, final content digest, destination, visibility and checks. Changes or expiry require fresh preview and confirmation.
3. `publish` accepts only `publicationId`, `revision` and explicit confirmation, never arbitrary HTML, paths, commands or destinations. Recheck authorization and bindings. Support local artifacts; OSS additionally requires trusted host authorization and explicit user confirmation. Highlight public reads. Do not expose direct `host` commands. Keep downloads available without remote publishing; `file://` is not a share link.
4. Give each new publication a distinct ID and deduplicate the same operation by ID. Never automatically retry unknown outcomes. Preserve the link and report separate statuses if upload succeeds but registration fails. Cancellation does not revoke an upload.

### Publication checks

Serve checks report text, scope labels, table headers and cells, and chart alt text. Normalize text only for matching. Bind and return the original rendered HTML. Reuse the shared credential scanner and block explicit assignments without echoing values. A usage note such as `输出 Token：128`, a price such as `Cost per token: $0.0001`, or a numeric `Token` column may trigger a warning. Each must remain confirmable with the original content, including when the editor prefixes a column label with its letter. Credential-like words that describe metadata, such as password policy or token lifetime, remain publishable with a warning in table headers and in prose assignments. Recognisable credential formats, passphrase-like phrases and long random-looking values still block publication under those labels.

When a link has a caption or an image has alternative text, treat a versioned asset filename ending in an extension, such as `auth.v2.csv`, as a reference. A dotted field name whose version is not a file extension, such as `password.v2.1`, still identifies a column; a versioned filename that names a credential field, such as `password.v2.csv`, is treated as a reference and only warns, so review the cell values. Help instructions and asset references that mention credentials trigger a warning and checks for recognizable values in the cells. Ordinary text can still appear in those cells, so review it before confirming.

For matching, decode HTML entities and common log escapes until the text stabilizes. Reject text that still needs decoding after eight passes. Block detected assignments, including multi-word passwords. Allow abbreviated usage counts with a warning.

After an unquoted colon, recognized English policy statements may pass with a warning. Check each labeled statement separately and require every continuation line to be a recognized instruction. Two policy notes on separate lines can pass. An instruction supplying a specific value or followed by an unexplained line must fail. When the wording is ambiguous, keep publication blocked. For ordinary prose, write a full sentence such as “Passwords must rotate every 90 days.” These checks are heuristic. Reviewers must check the content before confirming.

Keep PNG structure and dimension validation for drafts. At publication, allow image data and known non-text PNG chunks only, and verify each chunk length against the PNG specification. Reject text, EXIF, embedded ICC profiles and unknown chunks as invalid images, even for benign metadata. Stripping chunks would change the reviewed image. Reviewers must inspect the visible chart because the text scan does not read pixels.

The host must use the same preflight instance for preparation and confirmation. Each instance holds up to 256 pending confirmations for five minutes. Callers sharing that instance also share its capacity. At capacity, reject new preparations and preserve existing confirmations.

### R4b host boundary

Serve and the TypeScript SDK use POST `report/prepare` with `expectedRevision` and POST `report/publish` with the confirmation above. Both require an authenticated OAuth subject, a live owner with an internal artifact registrar and explicit writable publication authorization injected by the host for that subject, workspace and session. Shared tokens, loopback and client IDs are insufficient. Default CLI deployments remain disabled until a host provides policy. Only a private runtime directory or a host-selected OSS bucket with explicit ACL is eligible. Cancellation before handoff does not publish; after handoff a lost result is unknown. Registration uses the client-initiated source with server-only published storage, no turn and no tool. Local and OSS registrations are live-only to prevent durable artifact events from being copied into forked history. Test all destinations offline.

### Publication outcomes

Use the live owner's environment for OSS. Only a runtime in parent-process mode can inherit process defaults. Recheck the owner and grant immediately before delivery. A missing destination or an explicit rejection is a failed publication. If the upload may have completed but its response was lost, keep the outcome unknown and show the exact object path without offering a share link.

Keep each attempt in memory for the current Web Shell session, keyed by publication ID. A new attempt has a different destination path even for the same draft revision. Editing, replacing or deleting a draft cannot revoke an earlier copy. Verify that after deleting and reopening the draft, users can still find both an uncertain attempt and a successful link whose registration failed.

## Delivery and acceptance

- Wave 1: R1.1 protocol and rendering, R1.2 drafts and concurrency, R1.3 multi-result editing, R1.4 preview and download. Verify multi-source composition on desktop and mobile, reload recovery, conflicts, workspace isolation, offline reading and absence of unselected data in HTML.
- Wave 2: R1.5 checks and confirmation, R1.6 publishing and registration, R1.7 sharing UI and end-to-end acceptance. Use a controlled destination to verify zero uploads on cancellation before confirmation, expiry, duplicate clicks, partial success and unchanged old links after edits.

### Mandatory R1.0 comparison for both waves

Fix the model, configuration, workspace inputs, history and user messages. Compare actual outbound model requests between baseline and candidate. Cover ordinary CLI and Web Shell coding, coding with a draft, coding after publishing a multi-chart report and coding after session restoration. Run the publication case in Wave 2 when available. Also inspect compression, memory, fork and subagent inputs.

Exclude only nonsemantic noise such as request IDs and timestamps. Compare system instructions, skill descriptions, tool definitions and message contents and order. Require identical semantic payloads and 0 additional input tokens from reports; UI estimates alone do not suffice. Separately count model requests during report operations and require 0. Check for leakage with a draft-only marker and verify no report requests, disk writes or background work in ordinary sessions. Block delivery until discrepancies are explained and eliminated.
