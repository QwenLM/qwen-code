# Composer model shortcuts

[English](composer-model-shortcuts.md) | [简体中文](composer-model-shortcuts.zh-CN.md)

## Problem and scope

The Web Shell composer requires a catalog search on every switch. Reuse ChatEditor’s desktop popover and mobile bottom sheet, including search, host labels and unavailable rows. Do not change switch policy, default persistence, busy handling or previous-model behavior.

## Design

- Group each available model row once: favorites in pin order, then recent successful switches (last four distinct IDs), then the catalog in server order. Keep recent model+effort presets in the same “Recently used” group above the model-level recent rows, after favorites, so a pinned favorite always stays first. Keep unavailable entries at the end without stars. Ignore missing entries. Never merge labels.
- Show up to four shortcut slots total below the desktop toolbar in the composer: favorites first, recents fill the remaining slots. Use sibling star buttons and native Tab, Enter and Space instead of global shortcuts. Place the strip after the toolbar in DOM order, and let the editor Tab keymap fall through to native focus navigation when no completion, menu or follow-up owns Tab, so both a fresh session and a shortcut selection can reach the toolbar and strip by Tab. Shift+Tab remains the global mode cycle. Reuse the existing selection and focus paths, including the mobile sheet’s explicit dismissal.
- Record acknowledged selections from App, ChatPane and capable ManagedSessionsPage only. Do not count initial state, welcome preselection, subscription activation, denied or failed requests. Use the original workspace and daemon endpoint or Managed provider identity. Without a known scope omit shortcuts.
- Store only SHA-256 digests of scope and exact model IDs (including daemon auth type, endpoint without query or fragment and environment variable name when supplied) in browser local storage, never labels, URLs or credentials. Upstream composer-effort recent presets shown in the same group keep their own existing workspace/endpoint-keyed store. Refresh other panes on changes. Blocked storage must not block selection. A backend reusing the same opaque ID in the same scope cannot be distinguished without new metadata. If a pinned route changes under the same ID, its digest stops matching and the entry drops from shortcuts instead of selecting a different service.

## Acceptance

Verify stable pins across reload and catalog reorder, same-label routes, MRU and failures, workspace and provider separation, disabled controls and retained draft. Verify keyboard-only Tab from the editor reaches the toolbar and shortcut strip and that favorites stay above recent presets in one “Recently used” group. Compare isolated global and bundled daemons on desktop and touch Chromium. Exercise Managed capability gates in component tests. No protocol changes or open decisions.
