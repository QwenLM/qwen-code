# Web Shell Care Mode (Attribute-Driven Senior-Friendly Preset)

[English](web-shell-care-mode.md) | [简体中文](web-shell-care-mode.zh-CN.md)

Status: Proposed & Implementing (2026-12-14)

## Problem Statement

Web Shell serves dense developer workflows by default: 14px body text, subtle low-contrast secondary labels (`#a3a3a5` on white, ~2.5:1 contrast), whisper-thin 1px borders (`#e3e4e6`), compact icon controls (`24px–32px`), animated shimmer text in thinking headers, and message action toolbars (copy, timestamp, thinking expand/collapse/translate) hidden behind desktop `:hover`.

For older adults and users who need effortless readability, tuning individual font-size, contrast, and spacing controls one by one creates unnecessary friction. They need a **single, reversible toggle ("Care Mode")**—easy for a family member or the user themselves to enable once—that immediately upgrades typography, WCAG AAA-oriented contrast, focus visibility, touch/click hitboxes (`>= 44x44px`), always-visible message actions, and prominent voice input.

## Current State

- Web Shell isolates all styling inside `[data-web-shell-root][data-web-shell-shadcn]` and `[data-web-shell-portal-root][data-web-shell-shadcn]`, both in standalone builds and inside embedded library builds (`vite.lib.config.ts` wraps rules in native `@scope`).
- Theme selection switches `.dark` on both root and portal-root, while `App.tsx`, `ManagedAgentWebShell.tsx`, and `ShadowDomBoundary.tsx` synchronize CSS custom properties and root attributes onto portals and ShadowRoot mounts.
- Browser-local UI preferences (`builtin:chat-width`, `builtin:browser-notifications`, `builtin:arrow-key-history`) live under the `UI` category in `SettingsMessage.tsx` and are searchable via `settings-search.ts`.
- Interactive-only UI copy uses modular message files paired with `.transcript-stub.ts` aliases registered in `vite.lib.config.ts` so `packages/web-templates` document exports stay within their JS runtime byte budget.

## Goals

1. **One-click reversible preset**: Persist Care Mode in `localStorage` under `qwen-code-web-shell-care-mode` (default off), synchronize across browser tabs via `storage` events and within the same window via a custom event, and fail safely when storage is unavailable or throws.
2. **Dual-root attribute synchronization**: Apply `data-web-shell-care-mode="true"` to both `[data-web-shell-root]` and every `[data-web-shell-portal-root]` (standalone, embedded, plugin ShadowRoot mounts, and host navigation slots) when enabled, and cleanly remove the attribute when disabled.
3. **Purely scoped visual overrides (`care-mode.css`)**: Deliver five readability and usability improvements without modifying existing CSS Modules or leaking styles to host pages:
   - **WCAG AAA-oriented contrast & crisp outlines** for both light and dark themes, thick `focus-visible` rings (`>= 2.5px`, rendered at `3px`), clear composer/button borders, and solid static text in thinking headers (disabling low-opacity fades and shimmer gradients).
   - **Senior-friendly typography floor with Slice 1 synergy**: Derive `--web-shell-care-font-scale: max(var(--web-shell-font-scale, 1), 1.2857)` so standalone Care Mode raises message body copy to ~`18px` (`line-height: 1.8`) and scales headings, composer text, sidebar titles, and dialog copy accordingly—while honoring any larger `--web-shell-font-scale` chosen in Slice 1 without overwriting or double-scaling it.
   - **Always-visible actions**: Force message footer bars (copy, timestamp) and thinking expand/collapse/translate controls to `opacity: 1; pointer-events: auto` without requiring hover.
   - **Generous `>= 44x44px` hit targets & mis-tap spacing**: Ensure core controls (send/stop, voice/live triggers, composer toolbar, sidebar rows & nav actions, approval buttons, dialog/settings controls) meet `min-height: 44px` with increased gaps and zero horizontal overflow.
   - **Visual decluttering & prominent voice entry**: Highlight voice/live buttons with stronger outlines and tinting while softening distracting decorative shimmer/pulse animations without hiding critical status (sending, approval, error, context warnings).
4. **Discoverable controls & complete i18n**:
   - Dedicated Settings UI card (`CareModeSettingsRow`) at the top of the `UI` category explaining what Care Mode enables.
   - Lightweight quick toggle (`CareModeQuickToggle`) in the Settings toolbar (when `builtin:care-mode` is visible) and an active status pill in the chat header when Care Mode is on so users can see the mode state and turn it off with one click.
   - Full EN / ZH (`zh-CN`) / ZH_TW (`zh-TW`) / RU / AR localization via `care-mode-messages.ts` + `care-mode-messages.transcript-stub.ts`.

## Scope Boundaries

- **Included**:
  - New self-contained module `packages/web-shell/client/care-mode/` (`care-mode.ts`, `useCareMode.ts`, `care-mode.css`, `CareModeSettingsRow.tsx`, `CareModeQuickToggle.tsx`, `care-mode-messages.ts`, `care-mode-messages.transcript-stub.ts`, `index.ts`, and collocated unit tests).
  - Minimal wiring in `settings.ts` (`builtin:care-mode`), `settings-search.ts`, `SettingsMessage.tsx` (net delta `<= 15` lines), `App.tsx` (net delta `<= 15` lines), `ManagedAgentWebShell.tsx`, `ShadowDomBoundary.tsx`, `vite.lib.config.ts`, and the five `i18n*.ts(x)` catalog files.
- **Explicitly Excluded (Orthogonal to Slices 1 & 2)**:
  - No edits to `App.module.css`, `globals.css`, `Markdown.module.css`, `UserMessage.module.css`, `AssistantMessage.module.css`, `ChatEditor.tsx`, `ChatEditor.module.css`, `WebShellSidebar.module.css`, `WorkspaceSection.module.css`, `ToolChrome.module.css`, `DiffView.module.css`, `DialogPrimitives.module.css`, `EnhancedMarkdownTable.module.css`, `terminal-surface.ts`, `WebShellTranscript.tsx` (no caller passes a Care Mode prop, and leaving the transcript entry untouched protects the document-export JS budget), `VoiceButton.module.css` (owns `.iconBtn`), or `LiveVoiceButton.module.css` (owns `.trigger`).
  - No server-side persistence or daemon API changes (Care Mode is browser-local and works offline or before daemon settings load).

## Proposed Solution

### 1. Persistence & Synchronization (`care-mode.ts`, `useCareMode.ts`)

- `readCareMode(storage?)` returns `true` only when `storage.getItem('qwen-code-web-shell-care-mode')` is `'true'` or `'1'`, catching `SecurityError` / storage exceptions and defaulting to `false`.
- `writeCareMode(enabled, storage?)` writes `'true'` when enabled, removes the key when disabled (`removeItem`), and dispatches `CustomEvent('qwen-web-shell-care-mode-change')` on `window` so co-mounted components (`App`, `SettingsMessage`, `CareModeQuickToggle`, `ManagedAgentWebShell`) update synchronously in the same tab.
- `subscribeCareMode(listener)` listens to both same-tab custom events and cross-tab `storage` events (handling both targeted key changes and `event.key === null` from `localStorage.clear()`).
- `applyCareModeAttribute(elements, enabled)` sets `data-web-shell-care-mode="true"` when enabled and removes the attribute when disabled.
- `useCareMode({ override })` exposes `{ enabled, setEnabled, toggle }`; when `override` is a boolean, it honors host control while still allowing default browser-local behavior when omitted.

### 2. Scoped CSS Architecture (`care-mode.css`)

Every rule is anchored on:

```css
:is(
  [data-web-shell-root]:where([data-web-shell-shadcn]),
  [data-web-shell-portal-root]:where([data-web-shell-shadcn])
)[data-web-shell-care-mode='true']
```

- In **standalone Vite builds** (`vite.config.ts`), this selector directly targets any Web Shell root or portal-root with `data-web-shell-care-mode="true"` at specificity `(0, 2, 0)`, safely outranking `.themeLight` / `.themeDark` `(0, 1, 0)` without `!important` on custom properties.
- In **embedded library builds** (`vite.lib.config.ts`), `scopeComponentCss` recognizes the exact root-scope pattern (`COMPONENT_ROOT_SCOPE_RE`) and compiles it to `:scope[data-web-shell-care-mode='true']` inside `@scope ([data-web-shell-root][data-web-shell-shadcn], [data-web-shell-portal-root][data-web-shell-shadcn])`. Nothing leaks outside Web Shell roots or portals, and ShadowRoot portals work identically. Care token blocks also declare their values on `[data-web-shell-dialog]` / `[role='dialog']` / `[role='alertdialog']` so DialogShell's own theme token block cannot shadow them; the dialog rule leaves width caps to DialogShell (`sm:max-w-[420px]` etc.) instead of setting an unlayered `max-width`.
- Font scaling uses `--web-shell-care-font-scale: max(var(--web-shell-font-scale, 1), 1.2857)` to avoid CSS custom-property cycles and compose cleanly with Slice 1.

### 3. UI Entry Points & Searchability

- `settings.ts` registers `'builtin:care-mode'` in the module-private `BUILTIN_IDS` array, which is published through `WEB_SHELL_SETTING_ITEM_IDS`.
- `settings-search.ts` indexes Care Mode under the `UI` category with localized title, description, key (`ui.careMode`, `builtin:care-mode`), and accessibility/senior keywords (`care mode`, `关怀模式`, `老年`, `大字`, `高对比`, `accessibility`, `senior`, `elderly`, `high contrast`) so families can locate it immediately from the Settings search box.
- `CareModeSettingsRow` (`React.forwardRef`) renders at the top of the `UI` settings group with clear status badge, feature chips, description, and an accessible `Switch`.
- `CareModeQuickToggle` (`React.forwardRef`) renders in the Settings filter bar (respecting `presentation` visibility rules) and, with `showWhenOff={false}`, in `App.tsx`'s default chat header whenever Care Mode is active.

### 4. React 18/19 & Document Export Compatibility

- Both `CareModeSettingsRow` and `CareModeQuickToggle` use `React.forwardRef` so React 18 and 19 hosts can attach refs safely.
- `care-mode-messages.ts` is aliased to `care-mode-messages.transcript-stub.ts` in `vite.lib.config.ts` transcript mode so `@qwen-code/web-templates` HTML export bundles incur zero interactive copy overhead.
- `WebShellTranscript` is intentionally untouched: no in-repo consumer sets a Care Mode prop, so adding one would ship dead behavior and bytes into every exported HTML document. Its transcript entry does not import `care-mode.css` (only the interactive shell and managed host do), so exported HTML documents carry no unused Care Mode CSS or Care Mode code.

## Design Decisions and Rationale

1. **Attribute-driven single stylesheet instead of editing 100+ CSS Modules**: Editing individual CSS Modules would create heavy merge conflicts with concurrent Slices 1 and 2 and scatter accessibility rules across dozens of files. Anchoring all overrides on `[data-web-shell-care-mode='true']` keeps Care Mode completely self-contained, zero-cost when off, and trivially reversible.
2. **Derived `--web-shell-care-font-scale` via `max()`**: Computing `max(var(--web-shell-font-scale, 1), 1.2857)` prevents cyclic custom-property invalidation, ensures standalone Care Mode delivers ~18px body text immediately, and lets Slice 1 users scale even larger without Care Mode fighting or multiplying their choice.
3. **Header quick toggle hidden when off (`showWhenOff={false}`)**: Keeping the chat header uncluttered in default mode avoids regressing existing dense developer layouts and tests, while surfacing an unmistakable, always-reachable exit button the moment Care Mode is turned on.
4. **Stable attribute hooks instead of hashed CSS-Module names**: Message footers, timestamps, thinking chevrons/translate and the sub-agent expand toggle carry dedicated `data-web-shell-*` attributes, so Care Mode never depends on a Vite-generated class name. No CSS Module is edited. The only remaining substring hooks are owned by `VoiceButton.module.css` (`.iconBtn`) and `LiveVoiceButton.module.css` (`.trigger`); renaming either class requires updating `care-mode.css` and the build-artifact gate. The gate parses the stylesheet with PostCSS/selector-parser, verifies each selector arm carries the attribute as a positive node in its leading compound, and matches every `data-*` hook against actual JSX attributes in non-test production components via a TypeScript AST scan (comments and string literals do not count).

## Constraints and Risks

- **File-size guard**: `scripts/ts-file-size-ratchet.mjs` enforces `HARD_LIMIT_LINES = 5000` with `HARD_MAX_NET_GROWTH = 30` (no static manifest). This change's net deltas are +15 lines for `App.tsx` and +14 for `SettingsMessage.tsx`, staying inside the 30-line growth cap.
- **CSS Module class naming**: The two composer substring hooks still rely on Vite's local class name preservation. Mitigated by a build-artifact test that pins both names in `dist/` and by live Chromium computed-style assertions. The turn expand/collapse row is a `div[role=button]`, not a `<button>`, so it has its own hit-target rule.
- **Horizontal overflow at larger text sizes**: Enlarging typography and button targets to `>= 44px` can cause overflow in narrow sidebars or mobile viewports. Mitigated by bounding widths (`max-width: 100%; min-width: 0; overflow-wrap: break-word`) and verifying `scrollWidth <= clientWidth` in Chromium.

## Validation Plan

1. **Unit tests (Vitest / jsdom)**:
   - `care-mode.test.tsx`: persistence, default-off behavior, malformed/throwing storage fallback, removal on disable, same-tab custom event, cross-tab `storage` event (including `clear()`), `applyCareModeAttribute` sync/cleanup, and multi-consumer apply/clear through the production `applyTo` path.
   - `care-mode-messages.test.ts`: exact key parity across EN / ZH / ZH_TW / RU / AR, non-empty values, no Simplified-only characters in `zh-TW`, and stub export parity.
   - `CareModeComponents.test.tsx`: `CareModeSettingsRow` and `CareModeQuickToggle` rendering, accessible-name/state behavior, controlled vs uncontrolled cells, ref forwarding, `showWhenOff`, non-English (`zh-CN`) localization, and `ShadowDomBoundary` plugin mount sync across recreation (including an explicit `careMode={false}` override that leaves storage untouched); the transcript bundle carries no Care Mode CSS (`--web-shell-care-font-scale` absent).
   - `care-mode-settings.test.tsx` & `settings.test.ts`: `builtin:care-mode` registration, `UI` category rendering, `includeItems`/`excludeItems` respect, and EN/ZH search queries (`Care mode`, `关怀模式`, `老年`, `accessibility`).
   - `care-mode-managed-sync.test.tsx`, `care-mode-build-artifact.test.ts`, and `build-artifact.test.ts`: `ManagedAgentWebShell` root + host-slot portal sync, plus `@scope` selector rewriting and transcript stub checks in `dist/`.
2. **Real-browser verification (Playwright / Headless Chromium on an isolated port)**:
   - Measure rendered box heights (`getBoundingClientRect().height >= 43.5`) for core controls (send, voice, sidebar row, settings controls, approval buttons).
   - Verify message footer and thinking expand/collapse actions have `opacity === '1'` and `pointerEvents !== 'none'` without hovering.
   - Verify computed font-size (`>= 18px`) and line-height increase on message body and composer, and verify synergy with `--web-shell-font-scale: 1.5` (`21px`, no double scaling).
   - Verify zero horizontal overflow (`scrollWidth <= clientWidth`) in both chat and settings views.
   - Measure the keyboard `:focus-visible` ring width (`>= 2.5px`) by driving real Tab presses.
   - Measure WCAG text contrast (`>= 7:1`, AAA) for body copy and the footer timestamp in both light and dark themes.
   - Cover dark theme and RTL Arabic (`dir=rtl`), including checked-vs-unchecked switch-thumb travel direction on a live settings switch.
   - Expand the collapsed turn row (`div[role=button]`) and verify its own `>= 43.5px` hit target plus the revealed thinking chevron opacity.
   - Verify DialogShell `size="sm"` stays capped (`<= 440px`), carries Care Mode border/token values inside its own theme block (description colour `rgb(43, 49, 61)` and `>= 7:1` contrast), and lifts every dialog action button to a `>= 43.5px` box.
   - Verify timestamp opacity is `'1'` before measuring its contrast, compositing opacity and parsing modern color spaces through a canvas; verify context usage keeps `error`/`warning` at opacity 1 while `normal` dims; verify composer glow nodes are hidden, `FieldLabel` grows, voice controls render unconditionally with `voice_transcribe`, icon-size buttons, compact composer controls and navigation-rail controls reach `>= 43.5px`, and state colours (active footer mark, danger mode, disabled voice opacity) survive Care Mode.
   - Tag every test in the Care Mode spec `@smoke` so CI's web-shell E2E job (`--grep @smoke`) re-executes this evidence on every later change.
   - Capture before/after screenshots (normal vs Care Mode in light theme for chat + always-visible actions + settings UI).
3. **Repository gates**: `npm run build`, `npm run typecheck`, `scripts/tests/ts-file-size-ratchet.test.js`, `npm run lint`, and `@qwen-code/web-templates` export/budget tests.

## Acceptance Criteria

- Enabling Care Mode from Settings immediately sets `data-web-shell-care-mode="true"` on both `[data-web-shell-root]` and `[data-web-shell-portal-root]` and persists across reloads and tabs; disabling removes the attribute and storage key.
- In real Chromium with Care Mode enabled: message body font size is `~18px` (line-height `1.8`), non-hovered message footer opacity is `'1'`, core interactive buttons render at `>= 43.5px` height, `--web-shell-font-scale: 1.5` composes cleanly without double scaling, and no horizontal overflow occurs.
- All five locale catalogs contain complete, parity-checked Care Mode copy, and transcript builds stub out interactive copy without blowing the `web-templates` JS budget.
- Zero changes to any forbidden orthogonal files; `App.tsx` and `SettingsMessage.tsx` net additions are each `<= 15` lines.
- All unit tests, build-artifact scoping checks, ratchet checks, lint, typecheck, and real-browser Playwright assertions pass.
