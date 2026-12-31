# Composer model and effort shortcuts

[English](composer-quick-effort.md) | [简体中文](composer-quick-effort.zh-CN.md)

## Problem and design

Splitting the desktop trigger or keeping inline effort controls below the desktop model list adds toolbar clutter and steals vertical space, while also colliding with host-provided per-row hover cards. Restore a single clean model trigger button on both desktop and mobile (`Model · Effort`).

On desktop, clicking a model row applies the model and dismisses the popover immediately. Inside the picker list, each available model with thinking enabled shows its localized active or previewed effort level inline beside the model name (`Low`/`Medium`/`High`/`Extra High`/`Max`, or `Thinking` for toggle-only models) in muted text; a model with thinking off has no inline effort label, including in recent combinations. Recent combinations retain the off state in their accessible name to distinguish them from ordinary model rows. Hovering or focusing an enabled model row opens a unified side hover card (`ModelHoverCard`) with a safe-triangle aiming corridor (`isMovingTowardCard`) so moving diagonally from a row into the card does not accidentally switch rows. The lower zone renders a dashed divider (when upper details exist) and an inline effort strip (`Off` leftmost when thinking can be disabled, `Low`/`Medium`/`High`/`Extra High`/`Max`, or `Off`/`On` for toggle-only models) with a dot indicator for the active selection. Clicking an effort tier on any hovered model — including a non-current model — switches the model first if needed, confirms capabilities, applies the chosen effort, and dismisses the picker.

On mobile (`mobileSheet`), keep the bottom drawer open when tapping a model row so users can inspect or adjust reasoning immediately below, and replace the separate thinking switch + effort pills with a single discrete step slider (`Off` leftmost when disableable) plus clickable stop labels and a full-width `Done` button. Keep all touch-floor sizing rules (`44px` minimum) gated behind `@media (hover: none) and (pointer: coarse)` so narrow mouse-driven windows stay compact. Do not change global defaults or add settings.

## Host compatibility (`modelPicker`)

To support custom model catalogs such as `opencode` with minimal host changes:

- `WebShellModelPickerOptions.mountItemDetails` lets the host mount custom upper-card details into WebShell's unified desktop hover card using `WebShellModelPickerItemDetailsContext` (`hasReasoningControls` indicates whether WebShell renders the effort section below). Returning `null`/`undefined` or throwing falls back to native details.
- `WebShellModelPickerItemContext.hoverCardManaged` is `true` on desktop when `mountItemDetails` is provided, so hosts can skip mounting their legacy desktop tooltip while preserving mobile long-press behavior (`hoverCardManaged` is omitted on mobile).
- `WebShellModelPickerItemContext.reasoningLabel` passes the localized current reasoning effort label for available rows with thinking enabled so custom host rows can display the at-rest inline effort tag next to the model name; it is omitted when thinking is off.
- Unmodified hosts that only provide `displayContentByModelId` and mount their own overlay in `overlayContainer` remain non-overlapping: `ModelHoverCard` checks visible host overlays in `overlayRoot` and flips or stacks cleanly away from them.

## State and acceptance

Preserve per-model `reasoningPreview` and `description` when session context updates or refreshes (`mergeModelMetadata` across provider and session snapshots). Show up to three recent combinations per daemon and workspace, identified by exact model ID and effort; omit unavailable models and the active combination. In `App` and `ChatPane`, confirm the model and validate its capabilities before restoring effort, stopping on failure or owner change without rolling back a successful model switch. Drafts use preview capabilities. Verify single trigger button, desktop click-to-close, desktop hover-card effort switch (same-model and cross-model), safe-triangle diagonal movement, `mountItemDetails` + `hoverCardManaged` integration, legacy host overlay avoidance, and mobile discrete slider with `Done`.
