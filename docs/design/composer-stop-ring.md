# Composer stop ring

[English](composer-stop-ring.md) | [简体中文](composer-stop-ring.zh-CN.md)

## Scope and design

The static square identifies Stop but gives no motion feedback during quiet turns. Reuse the shared `RunningRingIcon` in `components/ui`, centered on the button around the stationary square: a faint full track and a 42% round-capped arc in `currentColor`, 1.5px wide. In the default layout, the SVG box extends 2px past each side of the desktop button and fits within the mobile touch target. The visible stroke stays inside the button fill. Rotate only the ring every 2.2s. Target the icon because loading shares the button style. Hide the ring while Esc confirmation is armed; forced colors keeps it visible with `ButtonText`. Keep cancellation, session state, and other actions unchanged.

## Acceptance

Check desktop (including the VS Code compact composer) and mobile in light and dark themes. The ring must stay centered, must not resize the button, intercept taps, or overlap the Esc countdown. Reduced motion stops the rotation while keeping the static track and arc, and forced colors keeps the ring visible. Esc confirmation hides the activity ring. Stopping with a queued draft must preserve the draft.
