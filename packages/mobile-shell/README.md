# Qwen Code Mobile Shell (Android)

A development WebView shell around the daemon-served Web Shell. Native connection profiles use a Keystore-encrypted vault and isolated browser profiles. Per-device daemon credential revocation, background SSE and native notifications remain future work. See the [connection-profile design and reviewer test plan](../../docs/design/mobile-connection-profiles.md).

## Build

Use JDK 17 and Android SDK platform/build tools 34. Configure `ANDROID_HOME` or an untracked `local.properties` containing `sdk.dir=/path/to/android-sdk`. From this directory:

```bash
./gradlew :app:testDebugUnitTest :app:assembleDebug
```

On Windows use `gradlew.bat`. The committed wrapper pins Gradle 8.2.1 and verifies its distribution checksum. The debug APK is `app/build/outputs/apk/debug/app-debug.apk`. This native package is excluded from npm and pnpm workspaces.

## Connection Profiles

Open the app and choose **Add connection**. Enter a display name, a daemon origin and its bearer token, then Save and Connect. The native Connections button returns to the profile list. Profiles can be renamed, edited and deleted. Editing an origin requires entering its token again or explicitly deselecting **Keep the saved credential**. A blank token without Keep means no saved credential. Deleting a local profile does not revoke a daemon credential.

Native profile actions include the connection name in their accessibility descriptions. Editor inputs are associated with their visible labels, and validation/storage errors expose polite live-region semantics. The storage recovery page scrolls when enlarged text needs more room. See the [native profile accessibility design](../../docs/design/mobile-profile-accessibility.md) for scope and acceptance requirements.

Native connection data is encrypted with an Android Keystore AES-GCM key and atomically saved in the app's no-backup directory. Token fields do not reveal a previously saved token. A missing key or corrupt vault shows Retry/Reset instead of connecting with different credentials. Reset deletes saved native connections after confirmation; they must then be entered again.

Existing development installations are migrated automatically from the old private `shared_prefs/qwen_profiles.xml` format:

```xml
<?xml version="1.0" encoding="utf-8"?>
<map>
    <string name="daemon_url">https://daemon.example.com</string>
    <string name="daemon_token">YOUR_DEVELOPMENT_TOKEN</string>
</map>
```

Use the native editor for new profiles. Migration encrypts and verifies the new vault before removing the old preferences. If migration fails, connection remains disabled and the old data is retained until recovery succeeds. Use an HTTP(S) origin with an optional trailing slash; paths, query strings, fragments and user information are rejected.

The token is passed to the H5 in an encoded URL fragment, absent from the navigation request. The H5 uses it for authenticated API calls and retains its existing per-tab sessionStorage behavior. Chromium does not guarantee sessionStorage is memory-only: this PR encrypts native saved credentials, not every token copy held by WebView. Backup/device transfer excludes the native vault and browser data. A static `--token` or `QWEN_SERVER_TOKEN` avoids daemon-restart invalidation during development; it is not per-device revocation.

## Runtime Requirements

Android API 26+ and Android System WebView 111+ with the AndroidX `MULTI_PROFILE` capability. New, migrated or recovered browser profiles also require `DELETE_BROWSING_DATA`. Version 111 or `MULTI_PROFILE` alone is insufficient: WebView 124 can reuse old storage for a fresh name after rapid process termination and lacks the complete-clearing capability. Profile management remains usable, but Connect displays an update message when safe initialization is unavailable. There is no shared-profile fallback.

Before first use, the app clears the connection's complete browser storage through the official completion callback and durably records initialization before loading any page or token. Updating from the previous vault format preserves native credentials but clears existing browser sessions/cache once. A name missing from the provider's registry requires another clear even if the native flag was saved. Known initialized profiles retain browser state; changing origin or credential starts with a new uninitialized identity. Returning to Connections or destroying the Activity cancels preparation. See the [initialization guard design](../../docs/design/mobile-profile-initialization.md).

Use HTTPS for remote daemons. Cleartext is disabled except for explicit loopback entries (`localhost`, `127.0.0.1` and IPv6 `::1`, including bracketed URL hosts such as `http://[::1]:4170`); LAN HTTP hosts need explicit network-security configuration. Secure web APIs require HTTPS or a trustworthy loopback origin.

An emulator's localhost is the emulator itself. For a host daemon on port 4170,
run `adb reverse tcp:4170 tcp:4170` and use `http://127.0.0.1:4170` in the
profile. **Never use a token-less daemon through this tunnel on a physical
device:** every app that can reach the device loopback port can then use the
host daemon as you. Start it with bearer authentication, for example
`QWEN_SERVER_TOKEN=$(openssl rand -hex 32) qwen serve --require-auth`, and save
the same value as `daemon_token` in the development profile. The app trusts
system certificate authorities; a host-only or
user-installed development CA is not automatically trusted by this WebView.
Use a certificate chain trusted by the device. Certificate errors are not bypassed.
The first Gradle build needs network access; offline builds require a populated
Gradle and SDK cache.

The H5 loads directly from the daemon, without a local copy. Direct same-origin HTTP API calls need no extra CORS
configuration. Reverse proxies and remote terminal/voice WebSocket connections
retain the daemon's [origin requirements](../../docs/users/qwen-serve-security.md#default-deployment-threat-model). Same-origin navigation compares scheme, host and effective port. Supported external main-frame links open in other apps; file/content and mixed-content access are disabled. Connection failures show a native Retry screen.

## Microphone

Existing Web Shell dictation and Qwen Live browser audio can request audio capture from its connected daemon origin. A native prompt names that origin and asks for explicit consent before Android recording permission. Camera, mixed audio/video, unknown permissions and requests from other origins are denied. Permission is not requested on startup; denying it leaves text chat available. A compatible daemon with voice configured and a secure web context are still required.

A microphone-enabled connection closes whenever the Activity stops, including an active Qwen Live call, even if dictation already stopped. This happens when the app becomes fully hidden and when a system setting change recreates the Activity while it remains visible. Returning does not automatically resume Live audio. This also applies when another full-screen app opens. In split-screen or a translucent overlay, losing focus alone does not stop the still-visible connection. Unsent page state may be lost; the prompt explains this before consent. Returning from an ordinary stop offers manual reconnection; Activity recreation returns to Connections without retaining the closed-connection notice. Document Open and Save requests use the microphone preflight before launching the chooser: keep editing the current page, or reconnect explicitly and retry the file operation. A blocked Save does not create a destination. Text-only connections survive an ordinary stop; their existing recreation behavior is unchanged. The authorized WebView is destroyed on stop, while visible split-screen capture can continue without focus. See the [microphone design](../../docs/design/mobile-microphone-permission.md).

## Downloads

With a matching Web Shell, Android's **Save as** picker opens for session transcripts (including **Download transcript** on the recovery card), portable session ZIPs, workflow history and supported artifacts such as saved web pages and loaded Word and spreadsheet previews. Choose a document provider and destination. If you cancel, you can retry. **History exported** appears only after Android confirms the ZIP was saved. Native saving supports one file at a time up to **16 MiB**, including empty files. Larger files must be saved from a browser; the browser's existing workspace download limit is unchanged. Android System WebView must expose both AndroidX `WEB_MESSAGE_LISTENER` and `WEB_MESSAGE_ARRAY_BUFFER`. This requires both the updated APK and Web Shell. An older APK has no native bridge and can fail silently even with a newer Web Shell; upgrade the APK or use a browser. PDF previews, managed-session exports, and generated UI downloads still need a browser. If a download reaches WebView's regular download listener, the updated APK directs the user to a browser.

Artifact links provide the original Blob; image data URLs are decoded locally without changing the daemon's content security policy. A Blob URL whose original bytes are unavailable shows a reopen/browser hint.

The controller accepts bytes only from the current connection's main frame. It never forwards the daemon credential to DownloadManager or a document provider, fetches remote URLs, requests broad storage access, or retains a destination grant. Navigation, disconnection, errors, and Activity destruction cancel the export; returning an old picker result cannot save into a new connection. Cancellation before the destination is opened prevents writing. Once the destination is open, the bounded write completes even if the page is dismissed or the Activity is recreated; no success callback is delivered to a cancelled or stale page. Provider errors or process death can still leave an empty or partial file. Saving needs about one file's worth of temporary cache space. The writer unlinks the temporary file before storing encrypted chunks and releases the full buffer before contacting the provider. After 30 seconds without progress, the page reports a timeout. The provider may still finish the write and keeps the save slot until it returns. Check the destination before retrying.

This download slice builds on connection profiles and includes file selection and microphone consent from main. Opening Save from a microphone-authorized connection is cancelled by the preflight before a destination is created; reconnect explicitly and retry. See the [download design](../../docs/design/android-blob-downloads.md) for the contract and acceptance boundaries.

## Limitations

Android Activity recreation restores the selected text-only connection and supported session/workspace route in a fresh WebView. A microphone-authorized connection is not saved for automatic recovery and returns to Connections on recreation. Renderer failure keeps an explicit Retry screen, including if that screen is recreated. Credentials are read from the encrypted profile store; saved instance state contains only profile/browser IDs, validated navigation IDs and a retry flag. Deleting a profile or changing its origin/token invalidates restoration. Cold launches without saved state, unsent text and pending native operations are not resumed. See the [recovery design](../../docs/design/mobile-connection-recovery.md).

On connections without a prior microphone grant, existing Web Shell file inputs open Android's document picker for single or multiple files (up to 100). Otherwise, the microphone preflight cancels the request before opening a picker and offers explicit reconnection. Only readable `content://` selections from external providers are returned; app-private paths, ungranted URIs and mixed unsafe results are rejected. No broad storage/media permission or persistent URI grant is requested. Cancel, microphone preflight, navigation, switching connections or destroying the Activity cancels the pending callback; an old picker result cannot complete a newer request. MIME filters are hints; the H5 retains its own upload limits, capability and workspace checks. Camera capture and directory selection are not implemented. See the [file-selection design](../../docs/design/mobile-file-selection.md).

This is not a released production mobile client. New-window handling still needs native integration. Full Web Shell, font-scale, pinch-zoom and TalkBack acceptance remain follow-ups. Renderer failure offers an explicit Retry in a fresh WebView. No foreground service runs. The Web Shell probes its existing capabilities on each fresh connection; this slice adds no native workspace cache or native REST client. Phase 2 still requires maintainer-provided per-device revocation, background SSE, notification permissions and a stronger H5 token-persistence contract.

JVM tests and APK compilation are separate from emulator/physical-device acceptance. Consult the PR verification report for actual completed checks; source presence does not establish device validation.
