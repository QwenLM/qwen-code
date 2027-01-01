# Web Shell task rings

[English](web-shell-task-rings.md) | [简体中文](web-shell-task-rings.zh-CN.md)

## Problem and scope

CSS borders and loader glyphs depict the same running state with different speeds and reduced-motion behavior. Reuse `RunningRingIcon` at ten sites under `packages/web-shell/client/components` without changing the primitive, state resolution or ordinary loaders. `OverviewMobileList` keeps its 12px muted running cue and status hook at 390px; the refresh `Spinner` is unchanged.

## Decisions

- `OverviewProgressBadges` keeps both muted 12px slots, the loading hook on a wrapper and retry precedence. `LiveMonitorCardItem` retains its 12px running badge icon.
- `ManagedFleetSection` depended on the overview stylesheet through `panelStyles.loading`. Render the muted 12px ring directly while running so removing that class cannot hide the cue. Keep the status text and replace the ring with the shield when approval is needed.
- `UserShellMessage` passes its translated status label to the 10px warning ring. The other rings remain decorative to avoid duplicate announcements.
- `EnvironmentPanel` and `SubSessionFleetPanel` use existing row sizing and colors. `ComposerTaskChips` changes only the running Fleet row and moving fallback. Waiting and single-task kind icons still take precedence.
- Remove obsolete border animations and panel keyframes. Keep the separate stop-request animation and existing controls.

## Risks and acceptance

Retry precedence applies to the desktop overview (`OverviewProgressBadges`). Mobile overview retry labels and cues remain unchanged from the baseline and are a follow-up. Check for clipping, CSS overriding reduced motion and stale rings after transitions. Run component tests and inspect Chromium with synthetic daemon data in light, dark and narrow layouts. Running rings must stop rotating under reduced motion without disappearing. Verify build, typecheck and bundle without changing export budgets.

## Open questions

None.
