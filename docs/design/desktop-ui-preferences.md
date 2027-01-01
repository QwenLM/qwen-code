# Desktop UI preferences across daemon restarts

[English](desktop-ui-preferences.md) | [简体中文](desktop-ui-preferences.zh-CN.md)

## Problem

Desktop starts its authenticated daemon on a new loopback port. The Web Shell reads **This browser** preferences synchronously from the page origin. A new port therefore resets the visible choices even though the previous origin still holds them. [Issue #23449](https://github.com/QwenLM/qwen-code/issues/23449)

## Storage and startup

Keep the ephemeral port. The standalone desktop Web Shell requests `read_ui_preferences` before React renders. On the first load in each tab and origin, it seeds local storage with the saved choices. A same-tab reload retains full browser state. An unavailable bridge or a read taking longer than 1.5 seconds lets startup continue with the current origin's storage. Older origins cannot be scanned for choices made before this change.

Preference writers update local storage and send ordered `set_ui_preference` calls. The desktop stages changes with zoom and uses the existing flush and exit paths for atomic updates to `desktop-state.json`. A null value clears a preference even when a previously used port has stale data. An abrupt process kill before a flush can lose the latest change.

## Data and access

The desktop accepts exact keys for appearance, typography, chat display, care mode, arrow key history, notification choice, read-aloud preferences, Markdown selection actions, sidebar and panel layout. Simple values are limited to 64 bytes, structured preferences to 64 KiB and the right panel to 256 KiB. The same limits apply when reading the file. The right panel carries workspace paths, session references and restorable file, review, artifact and session tool tabs. Preview URLs, images, terminals, composer draft text, remote connection catalogs and bearer tokens are excluded. Notification permission is still origin-specific.

Tauri grants both commands to the main window at the exact daemon origin. Each invocation checks the matching caller grant and the current top-level runtime origin because a preview frame can use a different port and old grants survive runtime replacement. Regular browsers and embedded hosts keep their existing storage scope.

## Acceptance

Choose Large (115%), wide chat and a different theme, collapse a group and open Files. Quit normally, relaunch on a different port and revisit the same session. The choices and Files tab should return. Reset a choice and repeat. The reset should persist. A preview frame on another port must be denied access to both commands.
