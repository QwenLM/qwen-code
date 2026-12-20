# Android Blob downloads

[English](android-blob-downloads.md) | [简体中文](android-blob-downloads.zh-CN.md)

## Problem and current state

The Web Shell exports sessions, workflow history, and workspace artifacts through Blob URLs and download anchors. Android WebView cannot hand these renderer-local URLs to DownloadManager. Before this slice, the native shell provided no download destination or byte transport. This implementation supersedes the download exclusion in the [original mobile-shell design](mobile-android-shell.md), builds on the connection-profile slice, and leaves server authentication unchanged.

## Proposed changes

Add an internal Web Shell Blob-saving helper and a native controller. Existing export producers await the helper and surface failures in their existing error UI; preview download links use it only when the native capability is present. Plain browsers and the desktop shell retain their download-anchor behavior: the click stops propagation to host navigation handlers and object URLs are revoked after a one-second grace period so the browser can consume them. Preview-only object URLs are unchanged. Native transport handles already acquired bytes, never authenticated network requests or remote URL fetching.

The standalone transcript build keeps browser saving and source-cancellation checks, but excludes the app-specific native transport at compile time. An exported HTML transcript is a browser document, not the configured interactive Web Shell origin. Its existing download actions do not acquire the native 16 MiB limit, and the unchanged transcript bundle-size gate remains enforced. Interactive and full-library builds retain native saving.

Artifact links pass their original Blob directly; image tabs decode their data URLs locally. The daemon's `connect-src 'self'` policy blocks `fetch(blob:...)` and `fetch(data:...)` in the tested WebView, so the helper never fetches either scheme. A Blob URL without its original bytes produces a visible reopen/browser hint instead of weakening CSP or silently failing.

Android injects `qwenAndroidDownloadV1` before loading the configured origin using AndroidX WebMessageListener. Both `WEB_MESSAGE_LISTENER` and `WEB_MESSAGE_ARRAY_BUFFER` must be supported. The listener validates the actual source origin, main-frame flag, attached WebView, and current document lifetime. Responses use the frame-bound JavaScriptReplyProxy. No wildcard origin or unrestricted JavaScript interface is introduced.

## Protocol and limits

There is one active transfer per native controller, and at most one document-provider writer per app process. A version-1 JSON `begin` message carries a random 32-hex-digit `id`, filename, MIME type, and exact byte size. Metadata is limited to 2 KiB. The sender limits names by Unicode code points rather than splitting UTF-16 pairs. Android replaces path separators, Unicode control/format characters and unpaired surrogates, then bounds the name to 255 UTF-8 bytes without splitting a code point, preserving a final extension of up to 15 UTF-16 units by shortening the stem. Leading whitespace and trailing whitespace/dots are trimmed; leading dots in names such as `.gitignore` and `.env` are retained. Blank or all-dot names use `download`. It validates MIME types and accepts sizes from zero through 16 MiB. This is an explicit native-only limit; the existing 100 MiB workspace-download limit in ordinary browsers is unchanged.

After the `ready` reply, the sender transfers at most 64 KiB per ArrayBuffer message. Each frame starts with the 32 ASCII ID bytes and a four-byte unsigned big-endian offset. Android accepts only the current ID and exact next offset, acknowledges each chunk, and rejects overflow or incomplete transfers. Only one chunk is awaiting acknowledgement at a time. The bridge checks the size and the buffer checks the 16 MiB limit again before allocating.

After the picker returns a valid destination, the writer stages the bytes in 64 KiB AES-GCM chunks under a fresh in-memory key. It unlinks the private cache file before writing any data and clears the transfer buffer before opening the provider. This needs temporary cache space about the size of the file. If staging fails, the writer reports an error without opening the provider. Only one provider writer can run per process.

An exact-length `finish` message opens `ACTION_CREATE_DOCUMENT` with the proposed name and MIME type. The user chooses the destination. A `choosing` acknowledgement ends the transfer timeout; there is no short timeout while the user selects a destination. A final response reports saved, cancelled, or error. Once native saving starts, errors never fall back to an anchor and create a duplicate download. Transfer acknowledgements time out after 30 seconds. An explicit cancel message releases an incomplete transfer.

## Ownership, permissions, and failure behavior

Only an external `content:` URI with a returned and effective write grant is accepted. App-owned providers, non-content URIs, and missing grants are rejected. No broad storage permission or persisted URI grant is requested. Writes run off the UI thread and check cancellation before opening the destination. Once it is open, the bounded write finishes even if the page unmounts or the Activity is recreated; cancelled or stale pages receive no saved callback. Provider errors are visible; I/O failure or process death after writing starts can leave a partial destination file. The app does not delete an arbitrary provider URI to hide that failure.

Navigation, profile change, connection error, renderer loss, and Activity destruction invalidate the transfer. Late callbacks cannot attach to a new document or profile. An outstanding system-picker slot remains reserved until its result arrives; only that reservation is serialized for Activity recreation. File bytes, URI and page callbacks are not restored into the new Activity. The writer uses the application context and a weak reference to the controller. After 30 seconds without write progress, the current page gets one error. Cancellation or timeout detaches the page. A blocked provider can still hold the writer slot, URI, anonymous file descriptor, key and a chunk until I/O returns. An already opened write can finish without sending a second reply. A normal trip to the system Save picker does not itself invalidate a text-only connection. Microphone consent is now in main: its preflight cancels Save from a microphone-authorized connection before opening a document picker or creating a destination, and offers explicit reconnection. The microphone background teardown policy remains unchanged.

Connection recovery from main may restore a text-only connection in a fresh WebView after Activity recreation. It does not resume an export: destruction cancels the old transfer while its outstanding picker-result reservation is restored separately. Connection errors and renderer loss use the shared teardown before showing Retry, so the recovered connection does not restore download bytes or attach a stale Save result to the new page.

## Affected files and scope

Native changes are limited to the mobile-shell download controller, Activity wiring, device tests, and README. Web Shell changes are limited to the internal saving helper, session-export producers, workflow-history export, artifact download producers and links, and their tests. No daemon route, SDK authentication contract, server-side credential issuance, background service, public host API, dependency, or workspace membership changes are proposed.

## Validation and acceptance

Before implementation, exercise the parent APK with a real HTML Blob download and confirm that no native destination opens. Global CLI execution cannot exercise Android WebView and is replaced with the parent APK plus a local synthetic fixture; record CLI availability separately.

The APK and Web Shell must both include this protocol. A newer Web Shell on an older APK has no native bridge and may fail silently; upgrade the APK or use a browser. Saved web previews and snapshot cards save the original HTML without fetching a Blob URL. Loaded Word and spreadsheet previews retain their Blob and pass it to the native helper. PDF previews, managed-session exports, and generated UI downloads still use the browser path. If a download reaches WebView's regular download listener, the updated APK directs the user to a browser.

Verify that the constructor rejects negative and oversized lengths before allocation. Pause a provider after its first read, check that the full buffer and destroyed Activity can be collected, and check that timeout produces one error and keeps the writer slot reserved. Verify cancellation after the first provider write preserves every destination byte while suppressing success even when the originating page is still current; cancellation before opening must still perform no write. A successful provider write must report exactly one `saved` terminal reply for the matching transfer and release its slot. Verify ordinary browser fallback, byte-for-byte binary and zero-length exports, filenames including `.gitignore` and `.env`, native size limits, chunk ordering/IDs, busy behavior, timeout and cancellation. Verify all changed H5 producers with focused tests. On emulator APIs 26 and 36, test actual WebMessage transport, the real system Save picker, destination bytes, cancellation followed by retry, hostile frame/origin messages, navigation, recreation, and stale picker results. Build and typecheck the repository, bundle the CLI, and build/lint/test the native package. Record unsupported provider capabilities rather than claiming they passed. Read the entire final diff twice and obtain independent review before publication.

## Open questions

Raising the native 16 MiB limit would require a separately reviewed storage and memory policy. Arbitrary server-provided HTTP downloads and resumable/background downloads remain out of scope. Combining the independently reviewable profile, picker, microphone, and download slices needs an integration pass after maintainer direction; this slice alone does not complete Android Phase 2.
