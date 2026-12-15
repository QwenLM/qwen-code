# Model Picker Desktop Fit

[English](model-picker-desktop-fit.md) | [简体中文](model-picker-desktop-fit.zh-CN.md)

Status: implemented and verified locally, pending review. Date: 2026-12-16.

## Problem

On a desktop Web Shell window the model picker wraps a large share of its rows
onto two or three lines. On `main` (which also renders a 32px favorite toggle on
each row and inline reasoning effort controls at the bottom), measured in
Chromium at 1440×900 with a visible 10px scrollbar against a 26-model
multi-provider catalogue (25 provider-prefixed names plus one 60-character dated
snapshot):

| Observation                      | Value                                       |
| -------------------------------- | ------------------------------------------- |
| Picker width                     | 280px (fixed)                               |
| Label column width               | 182px (row icon, 32px star, 10px scrollbar) |
| Regular rows wrapped (of 25)     | 16 of 25 (34px, 56px, and 78px mixed)       |
| List viewport                    | 232px, 3 full rows visible (~4.6 average)   |
| Widest provider-prefixed example | `[OpenRouter] DeepSeek/deepseek-v4.1-flash` |

Earlier baseline measurements against a live `qwen serve` daemon (v0.30.2,
before favorite star buttons were added) showed the same root cause: 14 of 33
rows wrapped in a 214px label column (~5.3 rows visible), while the composer's
own model chip stayed single-line at 301×28px. The wrapping is entirely inside
the dropdown.

Headless Chromium hides scrollbars by default, which understates the problem:
with `--hide-scrollbars` the 10px scrollbar is absent, so fewer rows wrap than
a desktop user actually sees.

## Current state

Three rules in `packages/web-shell/client/components/ChatEditor.module.css`
produce the behavior:

- `[data-web-shell-toolbar-popover][data-web-shell-model-picker] { width: 280px }`
  — a fixed floor. The generic toolbar popover is `width: max-content`; the model
  picker overrides it.
- `.dropdownCheck .dropdownItemLabel { overflow-wrap: anywhere; white-space: normal }`
  — wrapping instead of truncation, chosen deliberately so dated snapshots that
  share a long prefix stay distinguishable. Pinned by the
  `ChatEditor.css.test.ts` case
  `wraps long model names so distinguishing suffixes remain visible` and by
  `web-shell.compact-model-labels.spec.ts`.
- `[data-web-shell-model-picker] .dropdownCheck { max-height: 232px }`.

`data-web-shell-model-picker` is only set on the anchored `PopoverContent`. The
phone picker is a `Drawer` carrying `data-web-shell-model-sheet`, so neither
rule reaches it.

Wrapping is therefore not the defect. The defect is that the width is fixed
while the desktop window has room to spare.

## Goals

- Let the anchored desktop picker size itself to its widest row, within a cap.
- Let the anchored list use the height Radix reports above the trigger.
- Keep the wrap fallback for names beyond the cap.

## Non-goals

- No change to the compact overlay picker (`data-web-shell-compact-overlay`),
  which the VS Code companion always renders and whose shared-prefix rows are
  meant to wrap.
- No change to the phone sheet.
- No change to the wrap rule, the model chip in the toolbar, or the reasoning
  effort controls.
- No ellipsis, and no splitting of the provider prefix out of the model name.

## Proposed solution

Two rules, both scoped to the anchored non-compact picker:

```css
:global(
  [data-web-shell-toolbar-popover][data-web-shell-model-picker]:not(
      [data-web-shell-compact-overlay]
    )
) {
  width: max-content;
  min-width: 280px;
  max-width: min(
    420px,
    var(--radix-popover-content-available-width, 420px),
    calc(100vw - 16px)
  );
}
```

```css
:global(
    [data-web-shell-toolbar-popover][data-web-shell-model-picker]:not(
        [data-web-shell-compact-overlay]
      )
  )
  .dropdownCheck {
  max-height: min(420px, var(--radix-popover-content-available-height, 420px));
}
```

The `:not()` guard raises specificity above the fixed-floor rule, so source
order does not decide the outcome, and the compact path keeps its 280px floor.

Both Radix custom properties carry a `, 420px` fallback. On the first mount
frame, `onOpenAutoFocus` calls `revealDesktopModel()` before Radix writes
`--radix-popover-content-available-height` and
`--radix-popover-content-available-width`. Without a fallback, `min(420px, var(...))`
is invalid at computed-value time and falls back to `none`, leaving the list
unconstrained so `revealDesktopModel()` sees the active row inside the list
bounds and skips scrolling to it.

## Design decisions and rationale

- **`max-content` rather than a larger constant.** The catalogue is user
  configuration; no single constant fits both a two-model setup and a
  multi-provider one. `max-content` also counts the list's scrollbar and row
  favorite button, which the fixed floor did not.
- **`min-width: 280px`.** Short names keep today's width, so the picker does not
  shrink below the size the search field and effort controls were laid out for.
- **`420px` cap.** Gives enough room for provider-prefixed names alongside the
  32px favorite toggle and 10px scrollbar while staying under half of a 1024px
  window. Radix's available width and `100vw - 16px` still bound it on narrow
  windows.
- **`min(420px, available-height)` with a `420px` fallback for the list.** 232px
  showed only 3–5 rows. The 420px cap keeps the popover from dominating the
  screen, Radix's available height keeps it above the trigger, and the fallback
  keeps mount-frame active-model scrolling working.
- **Wrapping stays.** Past the cap a name still wraps, so a distinguishing
  suffix is never lost. The existing CSS gate and compact E2E keep passing
  unchanged.
- **No ellipsis.** Keeping 280px and switching to `white-space: nowrap` clips
  dated snapshot suffixes such as `-1214` in
  `[DashScope] deepseek-v4.1-flash-1214` — exactly the part that tells two dated
  snapshots apart.
- **No provider-prefix badge.** The daemon's model entries carry
  `key/authType/modelId/name/baseUrl/envKey/...` and no structured provider
  display name. A `[Provider]` prefix is free text inside `name`, so splitting
  it would be a heuristic over user configuration, and it would collide with
  host-supplied row content (`modelPicker.displayContentByModelId`).

## Constraints

- The compact overlay and the phone sheet must render byte-identically to today.
- The picker must not overflow the viewport or the Radix collision boundary.
- Active-model scroll reveal on open and hover preview must stay intact.
- The wrap rule and its CSS gate stay as they are.

## Risks

- A very wide catalogue row pushes the picker to the 420px cap; names beyond it
  wrap, which is the intended fallback rather than a regression.
- `max-content` sizing depends on the scrollbar being counted. Verified in
  Chromium with scrollbars visible and hidden; both give zero wrapped rows for
  provider-prefixed names within the cap.

## Validation plan

- `ChatEditor.css.test.ts`: three new cases pin the width rule, the list-height
  rule (including the `, 420px` mount-frame fallbacks), and the invariant that
  any `width: max-content` rule on the picker carries the
  `:not([data-web-shell-compact-overlay])` guard while the base rule keeps
  `width: 280px`.
- `web-shell.model-picker-fit.spec.ts` (desktop Chromium): provider-prefixed
  names render on one line with no clipping and the picker grows past the floor;
  a name past the cap still wraps; the list shows more fully visible rows than
  the 232px floor fits.
- `web-shell.model-picker-fit.mobile.spec.ts` (mobile WebKit and Chromium): the
  sheet is used, no anchored picker exists, every long name stays readable with
  no clipping, and the 60-character name still wraps and scrolls into view.
- Existing `web-shell.compact-model-labels.spec.ts`,
  `web-shell.model-picker-content.spec.ts`, `web-shell.composer-effort.spec.ts`,
  `web-shell.composer-hover.spec.ts`, `web-shell.model-shortcuts.spec.ts`, and
  `web-shell.model-shortcuts.mobile.spec.ts` must stay green unchanged.
- Production-bundle two-arm comparison before and after at 1440×900 (visible
  scrollbars) and 390×844 (mobile sheet).

### Verified results

Production-bundle two-arm comparison on this machine (base CSS from `main` vs
this branch, identical 26-model catalogue including 25 provider-prefixed names
and one 60-character past-cap snapshot, with favorite star buttons and inline
reasoning effort controls), Chromium with visible 10px scrollbars:

| Observation                                | Before (`main`)        | After (this branch)     |
| ------------------------------------------ | ---------------------- | ----------------------- |
| Served CSS carries guarded width + height  | no                     | yes                     |
| Desktop (1440×900) picker width            | 280px                  | 420px                   |
| Desktop label column width                 | 182px                  | 322px                   |
| Desktop wrapped regular rows (of 25)       | 16 of 25 (34/56/78px)  | 0 of 25 (all 34px)      |
| Desktop 60-char past-cap snapshot          | 3 lines (78px, 0 clip) | 2 lines (56px, 0 clip)  |
| Desktop list viewport / full rows visible  | 232px / 3 full (~4.6)  | 382px / 10 full (~11.0) |
| Mobile (390×844) sheet size / clipped rows | 390×717 / 0 clipped    | 390×717 / 0 clipped     |

- Unit: 26/26 in `ChatEditor.css.test.ts`; 400/400 across `ChatEditor.test.tsx`,
  `toolbarDropdown.test.ts` and `ChatEditor.css.test.ts`.
- E2E: 34/34 across `web-shell.model-picker-fit.spec.ts`,
  `web-shell.model-picker-fit.mobile.spec.ts`,
  `web-shell.compact-model-labels.spec.ts`,
  `web-shell.model-picker-content.spec.ts`, `web-shell.composer-effort.spec.ts`,
  `web-shell.composer-hover.spec.ts`, `web-shell.model-shortcuts.spec.ts`, and
  `web-shell.model-shortcuts.mobile.spec.ts` (desktop Chromium + mobile Pixel 7
  Chromium).
- Mutation witnesses: reverting the width rule, reverting the list height, and
  dropping the `:not()` guard turn `ChatEditor.css.test.ts` red; running the new
  desktop spec against the base CSS fails the width and list-height cases while
  the mobile spec passes on both arms.
- `@qwen-code/web-shell` production build, `web-shell` typecheck, ESLint, and
  Prettier pass on the final commit.

`mobile-webkit` could not launch on this host: WebKit's shared libraries
(`libenchant-2`, `libwoff2dec`, `libmanette-0.2`, `libhyphen`, `libGLESv2`,
`libx264`, `libwayland-client`) are absent. Mobile coverage here is Chromium
(Pixel 7); CI runs the WebKit project.

## Acceptance criteria

- Provider-prefixed names within the 420px cap render on one line with zero
  horizontal clipping in the desktop picker.
- The desktop list shows more rows per screen than the 232px floor while
  preserving active-model scroll reveal on open and hover preview.
- Compact overlay and phone sheet behavior is unchanged.
- Names longer than the cap still wrap, with no horizontal clipping.

## Open questions

None. Raising the cap or making it configurable is deliberately out of scope.
