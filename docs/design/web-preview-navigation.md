# Web preview navigation and recovery

[English](web-preview-navigation.md) | [简体中文](web-preview-navigation.zh-CN.md)

## Problem and scope

`WebPreviewPanel` currently refreshes the entry URL even when the bridge reports another route. Direct previews use a nested sandbox: a load event cannot prove the application rendered. Keep the sandbox, no-referrer policy, desktop registration, tabs, viewport, diagnostics list and empty state unchanged.

## Decisions

- S2: `PreviewAddress` owns an editable draft until submit or Escape. Expand only explicit loopback `host:port` input (such as `localhost:4000` or `127.0.0.1:4000`) before `parseWebPreviewUrl`. Copy, refresh and external open use the validated preview address, never an unfinished draft. Keep the focused field mounted and pre-mount the copy status region. Label the initial address when tracking is unavailable, including a standing hint that a blank preview may be blocking framing and can be opened externally. A composing IME Escape skips both preventDefault and draft reset; a plain Escape returns the draft first, then yields to closer consumers (open overlays/tooltips and higher overlay-stack layers; editable or keyboard-scoped controls get a macrotask) before armed Inspect cancels from remaining host focus and calls preventDefault, outranking an enclosing floating drawer and App escape intents; hidden preview tabs are inactive. Refreshing the direct fallback clears an abandoned capture-failure alert while retaining tracked routes for a later retry.
- Only accept routes from the active bridge window, origin and nonce, and navigation reports only while ready. Treat reports as untrusted: require the proxy origin, map to the original origin and validate again. Replay a bounded, in-memory list of distinct consecutive reported addresses via fresh bridge sessions. Keep history controls mounted while capture is enabled so stepping preserves keyboard focus, and move the history cursor together with the replay target. This is not browser history: the protocol cannot distinguish push from replace. Never traverse host history or persist reported URLs. Stop returns to the entry address; capture failure keeps tracked routes for retry. Diagnostics are capture-scoped and reset when capture stops or replays a different route.
- S3: show pending direct loads and bridge waits separately. After load or a slow direct request, stay neutral about reachability. Collapse the neutral status line when no load or wait is pending, and clear the slow-load hint once the frame loads. Bound bridge creation and handshake waits, revoke on failure, restore direct mode and offer explicit retry and external open. Never display raw service errors. Explain local-only capture and reloads before switching modes.

## Acceptance and limits

Run panel tests and Chromium with a local server. Check editing during SPA navigation, query/hash replay, rejected URLs, copy, host URL stability, timeout, retry, stop, remote restrictions and narrow layouts. A reported route is not proof of application health; replay reloads the page and cannot restore form state. No daemon protocol change or open decision.
