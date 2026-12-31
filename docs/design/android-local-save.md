# Saving Web Shell files on Android

[English](android-local-save.md) | [简体中文](android-local-save.zh-CN.md)

## Problem and scope

A WebView Blob URL is local to its renderer. Android cannot retrieve the contents through the system download manager. Support saving workspace files, published HTML, loaded media and Office previews, session HTML and ZIP exports, and workflow history. Keep the browser path for ordinary browsers, desktop hosts and standalone transcripts. Both the APK and the served Web Shell need the new capability. Arbitrary URL downloads, background transfers and managed session exports are outside this change.

## Design

- Web Shell passes the original Blob after the existing workspace, version and linked-source checks. It keeps the Blob until the operation finishes. There is no second request, new credential or change to content security policy.
- In `packages/mobile-shell`, MainActivity registers an AndroidX WebMessage listener for the configured origin. Only the current top frame can start a save. The existing microphone preflight still applies. Android suggests a sanitized name and MIME type in the system Create Document picker. Accept one external content URI with a verified write grant. No broad storage permissions are needed.
- Pick first, then stream. The request contains a random ID, name, MIME type and size up to the existing 100 MiB workspace limit. Android requests one offset at a time. Each ArrayBuffer carries the ID and offset as two big-endian 32-bit integers followed by up to 256 KiB. A background writer checks each frame and requests the next only after writing the previous one. This bounds additional native memory without a second whole-file buffer or temporary file.
- Report success after close. Cancelling the picker transfers no bytes and allows retry. Closing the ZIP export dialog, navigating away or destroying the WebView invalidates the request. Reserve an outstanding picker result across recreation so it cannot target a later save. A stalled write times out after 30 seconds without progress. The picker has no such deadline.

## Constraints and acceptance

A provider can leave an empty or partial document on interruption. A blocking provider may hold the single process writer until it returns. Never retry through a browser link after a native error. Verify empty and multichunk files byte for byte, Unicode names, picker cancellation and retry, bad grants and stale replies. Exercise browser downloads without the bridge. No open protocol questions for this version.
