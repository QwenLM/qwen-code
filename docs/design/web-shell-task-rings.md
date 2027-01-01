# Web Shell task rings

[English](web-shell-task-rings.md) | [简体中文](web-shell-task-rings.zh-CN.md)

## Problem and scope

CSS borders and loader glyphs depict the same running state with different speeds and reduced-motion behavior. Reuse `RunningRingIcon` across the ten affected indicators without changing the primitive, session model or ordinary loaders. At 390px, the mobile list keeps its 12px muted running cue and status hooks. Refresh keeps its own `Spinner`.

## Decisions

- Desktop and mobile overview rows share a status cue. During retry backoff, both show an amber dot and a localized retry label. Pending approval or a question takes precedence, and normal execution restores the ring. The desktop status cell keeps its loading hook on a wrapper. `LiveMonitorCardItem` retains its 12px running badge icon.
- `ManagedFleetSection` depended on the overview stylesheet through `panelStyles.loading`. Render the muted 12px ring directly while running so removing that class cannot hide the cue. Keep the status text and replace the ring with the shield when approval is needed.
- `UserShellMessage` passes its translated status label to the 10px warning ring. The other rings remain decorative to avoid duplicate announcements.
- `EnvironmentPanel` and `SubSessionFleetPanel` use existing row sizing and colors. `ComposerTaskChips` changes only the running Fleet row and moving fallback. Waiting and single-task kind icons still take precedence.
- Remove obsolete border animations and panel keyframes. Keep the separate stop-request animation and existing controls.

## Risks and acceptance

Check the same retrying session on desktop and at 390px. Its cue and status label must agree across both layouts, and the session must stay in the running filter. Check for clipping, CSS overriding reduced motion and stale rings after transitions. Run component tests and inspect Chromium with synthetic daemon data in light, dark and narrow layouts. Running rings must stop rotating under reduced motion without disappearing. Verify build, typecheck and bundle without changing export budgets.

## Open questions

None.
