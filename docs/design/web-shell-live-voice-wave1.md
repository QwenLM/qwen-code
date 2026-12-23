# Web Shell Live Voice: call controls and feedback

[English](web-shell-live-voice-wave1.md) | [简体中文](web-shell-live-voice-wave1.zh-CN.md)

## Problem and scope

In the browser, a slow status read disables call controls. Audio can continue
until a mute or stop reaches the daemon. A remote end can leave the microphone
open; dismissing a pending start can let a hidden call begin. Setup changes
leave the old entry points in place. A missing browser host looks like an
error, microphone guidance is in English, captions are absent, and an idle
visible tab reads status every second.

Keep the existing single host, routes, permission checks, and call history.
The change is limited to Live and its translations in `packages/web-shell/client/`.
It does not bind project chats, change server ownership, automatically
reconnect, or change dictation.

## Decisions

- **Media and controls.** In `useLiveBrowserHost`, gate outgoing audio and
  mute the player synchronously on local mute. A stale status must not undo
  the user's choice. Keep this tab muted even if the request fails or another
  controller unmutes the daemon. Only a confirmed local unmute or release of
  the browser host clears that protection. In `useLiveVoice` and
  `LiveVoiceButton`, keep controls usable during reads, allow stop to take
  priority over a pending action, and release local media without waiting for
  HTTP. Do not let late results revive a stopped call. Only the owning tab
  has local media to release.
- **Lifetime.** Dismissing the owner's pending start cancels it. Closing the
  dialog during an established call only minimizes it. Distinguish the initial
  idle handshake from a terminal state after a call. Release the microphone,
  playback, and screen on end or failure even when the socket stays open.
  Inspecting another endpoint's call is not permission to stop it.
- **Settings and readiness.** After an enable/disable save, refresh the
  workspace capabilities in `useLiveVoiceSetup` without reloading the page.
  A follow-up read failure is not a failed save. A browser waiting for its
  host is a normal entry point, not a red error. A known provider configuration
  blocker must not prompt for microphone access. Keep the audio setup in the
  user gesture and localize actionable microphone guidance in `messages.ts`.
- **Captions.** Offer an opt-in toggle in the active dialog. Render the latest
  `transcript` and `caption` separately from `statusText`, as text, without a
  second transcript store. Constrain long text on small screens. No blank
  panel when disabled or empty, no captions from an earlier call.
- **Polling.** Use a slow fallback for idle tabs and socket-driven calls,
  fast polling for transitions and remote calls. Refresh immediately on
  open, focus, and visibility recovery. Keep offline, hidden, deduplication,
  and stale-response guards. A new remote call can take up to one idle
  interval to discover without an interaction.

## Acceptance

Use delayed HTTP and synthetic media in Chromium plus focused hook and
component tests. After local mute or hangup, no new frames leave the tab;
only confirmed unmute restores audio. Pending cancellation, remote end, and
failure release tracks; minimize does not. Save toggles the entry in place.
A known invalid configuration makes no capture request. Verify localized
errors, caption replacement and clearing, and reachable controls at desktop
and phone widths in both themes. Reduce steady idle reads by at least 90%
from one per second without delaying an explicit refresh.
