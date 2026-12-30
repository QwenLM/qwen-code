# One Settings entry per sidebar

[English](sidebar-settings-s71.md) | [简体中文](sidebar-settings-s71.zh-CN.md)

## Decision

The gear and More currently invoke the same handler. Let the rail own Settings in both widths, including the expanded host dock and the phone navigation sheet. This removes the More entry retained by [sidebar-resource-dock](sidebar-resource-dock.md). Keep the footer entry in non-rail layouts and respect host overrides and exclusions. An update contributes to More only while its control is actually visible. When More is hidden, trigger-only host slots render as static content rather than a bare element or an empty menu. The Settings gear then carries the disconnected status ring and accessible description when shown; otherwise static footer content carries them. A custom primary slot still replaces visible status content as documented, while the More trigger exposes the disconnected description. No configuration or routing changes.

With no gear or More, an enabled footer shows a static brand mark with a red dot and screen-reader text during disconnection. Reconnecting removes the fallback. Numeric host content, including `0`, remains visible. When `moreExtra` is the only possible footer item in More, keep one mounted copy and observe its output so the menu can follow a component that alternates between an action and `null`. Overflow navigation remains independent.

## Acceptance

Settings alone must not create a More trigger. Keep other menu content, host extras and overflow navigation accessible. Verify a single gear in expanded and collapsed rails, activation by keyboard, Escape focus restoration, the phone entry and the disabled case.

Check disconnect and reconnect with only an unavailable update. Check zero counts in both widths. Dismiss the last host action with More open and verify that the empty menu closes and focus returns to the gear when available.
