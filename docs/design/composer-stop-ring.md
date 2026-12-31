# Composer stop ring

[English](composer-stop-ring.md) | [简体中文](composer-stop-ring.zh-CN.md)

## Scope and design

The static square identifies Stop but gives no motion feedback during quiet turns. Reuse the sidebar running-status `RunningRingIcon` inside the button, centered on the stationary square: a faint full track and a 42% round-capped arc in `currentColor`, 1.5px wide. Rotate only the ring every 2.2s. Target the icon because loading shares the button style. Hide the ring while Esc confirmation is armed; forced colors keeps it visible with `ButtonText`. Keep cancellation, session state, and other actions unchanged.

## Acceptance

Check desktop and mobile in light and dark themes. The ring must not resize the button, intercept taps, or overlap the Esc countdown. Reduced motion stops the rotation while keeping the static track and arc, and forced colors keeps the ring visible. Esc confirmation hides the activity ring. Stopping with a queued draft must preserve the draft.
