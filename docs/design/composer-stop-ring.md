# Composer stop ring

[English](composer-stop-ring.md) | [简体中文](composer-stop-ring.zh-CN.md)

## Scope and design

The static square identifies Stop but gives no motion feedback during quiet turns. In `ChatEditor.module.css`, draw a non-interactive 1.5px ring inside the button around the stationary square. Fade from transparent to `currentColor` over 55% of the circumference. Rotate only the ring every 2.2s. Target the icon because loading shares the button style. Hide the ring while Esc confirmation is armed; forced colors paints a static `ButtonText` ring. Keep cancellation, session state, and other actions unchanged.

## Acceptance

Check desktop and mobile in light and dark themes. The ring must not resize the button, intercept taps, or overlap the Esc countdown. Reduced motion shows a static ring, and forced colors keeps the ring visible. Esc confirmation hides the activity ring. Stopping with a queued draft must preserve the draft.
