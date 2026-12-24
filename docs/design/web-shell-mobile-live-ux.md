# Web Shell Mobile Live UX Improvements

[中文](./web-shell-mobile-live-ux.zh-CN.md)

## Background

When Live Voice (`realtime_voice_web` / `realtime_voice`) is enabled on a daemon, mobile Web Shell users previously hit four discoverability and reachability gaps compared with desktop and collapsed-composer modes:

1. **Buried `+` menu entry with no scroll cue (S1)**: In the expanded mobile composer, the Live Voice button was hidden from the toolbar and placed as item #13 inside the `+` drawer (`AddMenu`), after 9 attachment/reference rows plus commands, history, and Shell mode. At 375×667, 390×844, and 430×932 viewports, the entry fell below the visible scroll fold (`75px`–`287px` off-screen). Because iOS hides scrollbars by default and the drawer lacked a bottom overflow indicator, the entry looked missing.
2. **Expanded vs. collapsed asymmetry (S2)**: Collapsing the mobile composer exposed a direct one-tap Live trigger in `CollapsedComposerBar`, while expanding the composer unconditionally hid the inactive inline Live trigger (`hideInactiveLiveTrigger = isMobile && Boolean(showAddMenuAction)`), even on welcome/new-session views (173–228px of unused bottom-row width) and on 390px+/430px+ idle active sessions where a 44×44px button fits without wrapping.
3. **Excessive vertical height in the mobile `+` drawer (S3)**: Four stacked full-width media/file rows (`Photos`, `Take photo`, `Attach files`, `Upload to workspace`) consumed ~224px of vertical space before reference entries and tools.
4. **Deep phone navigation placement (S4)**: On narrow phone viewports (`<= 480px`), `SidebarNavigationSheet` placed `Live` in the third (`tools`) group after `Live monitor` and `Channels`, even when Live Voice was actively enabled on the daemon.

## Design Decisions

### S1 — Top-of-Drawer Live Voice + Scroll Overflow Fade (`AddMenu`)

- Move `Open Live Voice` (`data-testid="composer-add-menu-live-voice"`) to the top of the mobile `+` drawer root list whenever `!disabled && !simpleMode && mobileActions.onLiveVoice`, preserving synchronous `onPrepareLiveVoice()` inside the tap handler for iOS Safari `AudioContext` unlock.
- Wrap the drawer's scrollable body in a relative frame (`mobileScrollFrame`) with a `pointer-events: none` bottom gradient fade (`mobileScrollFade`, fading into `var(--popover)` to match `DrawerContent`) rendered only while `scrollHeight - scrollTop - clientHeight > 2`.
- Keep the `+` menu entry even when the toolbar shows an inline Live trigger so mobile muscle memory and existing touch flows remain consistent.

### S2 — Budget-Aware Mobile Inline Live Trigger (`ChatEditor` + `LiveVoiceButton`)

- Tag the inline Live button in `LiveVoiceButton` with `data-web-shell-live-inline-trigger=""` so `ChatEditor` can measure its footprint without CSS-module substring selectors.
- Relax `hideInactiveLiveTrigger` on mobile when `showAddMenuAction` is true:
  - Always hide during active voice dictation (`mobileVoiceActive`) so the recording bar stays uncluttered.
  - Always show when `showMobileControlsRow` is true (welcome/new-session dedicated controls row), where the bottom row holds only `+`, voice controls, and Send (`>= 129px` spare at 375px).
  - On compact single-row active sessions (`!showMobileControlsRow`), compute `mobileLiveTriggerFits` inside the existing toolbar `ResizeObserver` `useLayoutEffect` (re-running whenever `core.hasContent`, `voiceActive`, `mobileVoiceActive`, `voiceBridge.liveVoiceSupported`, or `voiceBridge.liveVoiceActive` changes):
    - Subtract the inline Live trigger width (`[data-web-shell-live-inline-trigger]`, `liveInlineSpace`) in both idle and active call states, and use the unwrapped sum of other visible right-hand children as a floor when `isMobile && liveVoiceSupported` so transient flex-wrap frames cannot under-report `toolbarRight` width or oscillate, and ending an active call at 390px+ cannot unmount the inline trigger for a frame.
    - Reserve the inline Live action slot (`Math.ceil(46 + rightGap)`) before expanding optional chip text labels whenever Live Voice is enabled and `availableWidth` fits it, so switching between short and long model names never evicts the Live button; when `mobileLiveTriggerFits` is false on narrow screens (e.g. 360px) while an active call force-mounts the trigger, deduct its live width from `labelBudget` so chip labels cannot expand into the active button. When Live Voice is disabled, `0px` is reserved and label expansion is unchanged. When a narrow 360px active toolbar or a running-with-draft `Stop` button drops `availableWidth` below the slot threshold, the inactive inline trigger retreats cleanly back into the `+` menu top.
- Desktop layout (`!isMobile`) is untouched.

### S3 — Compact 2-Column Media/File Quick Grid (`AddMenu`)

- Group the mobile file/media actions (`Photos`, `Take photo`, `Attach files`, `Upload to workspace`) into a 2-column grid (`mobileQuickGrid`, `gap: 6px`) with `min-height: 52px` touch targets (matching the mobile drawer's uniform 52px row floor), `.mobileQuickTile .actionLabel { overflow-wrap: anywhere; }` so long non-English words (such as Cyrillic at 150% Care Mode) wrap without horizontal overflow, and `:last-child:nth-child(odd) { grid-column: 1 / -1; }` so 1-, 3-, and 4-item sets remain balanced and legible across long locales (EN, ZH, RU, AR).
- Reduces root drawer height by ~100–110px while preserving every button's accessible text label and click behavior.

### S4 — Promote `Live` in Phone Navigation Sheet When Enabled (`SidebarRail` + `WebShellSidebar`)

- Derive `liveVoiceEnabled` in `WebShellSidebar` from either `workspace.capabilities.features` or the daemon-level `connection.capabilities?.features` (`realtime_voice` or `realtime_voice_web`) so multi-workspace daemons that advertise Live only at connection scope still promote the entry, and pass `promoteLive={liveVoiceEnabled}` to `<Navigation />`.
- Only `SidebarNavigationSheet` (phone nav, `<= 480px`) consumes `promoteLive`: when `promoteLive && remaining.has('live')`, `Live` moves into the first (`work`) group right after `Home` / `Session Overview` and before `Live monitor` (and before `Event Inbox` when present), while `Plugins` and `Agents` pair in the `tools` group—keeping total row count unchanged.
- Desktop `SidebarRail` and disabled-Live layouts remain unchanged.

## Non-Goals / Constraints

- Do not force a permanent 7th `44px` button onto 360px active-session toolbars or 390px running-with-draft toolbars (which would wrap or violate the 44px touch target floor).
- Do not place Live triggers into the session header or the mobile editing strip (`mobileEditingKeys`).
- Do not modify desktop toolbar, desktop `+` dropdown, or desktop sidebar rail order.

## Acceptance Criteria

1. At 375×667, 390×844, and 430×932, `Open Live Voice` is the first button in the mobile `+` drawer and is fully visible inside the scroll viewport with 0px scroll.
2. Media/upload actions in the mobile `+` drawer render in a 2-column grid with every tile height `>= 44px` (43.5px WebKit tolerance).
3. The bottom scroll-overflow fade renders when drawer content overflows and clears once scrolled to the bottom.
4. Mobile welcome composer exposes the inline Live trigger (`>= 44×44px`) at 375px without wrapping; active sessions expose it when toolbar width fits (e.g. 375px and 390px idle with 12px gutters) and hide it cleanly when space is tight (e.g. 360px idle or running with draft + Stop button), with zero oscillation and zero horizontal overflow.
5. In the phone navigation sheet, `Live` appears before `Live monitor` and `Channels` when Live is enabled in capabilities, and stays in its default `tools` position when disabled.
