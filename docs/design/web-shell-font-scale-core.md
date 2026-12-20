# Web Shell Scoped Font-Scale Core Infrastructure (Slice 1)

Languages: **English** | [简体中文](./web-shell-font-scale-core.zh-CN.md)

- **Status**: Draft (Slice 1 of Web Shell Senior-Friendly & Typography Readability Initiative)
- **Scope**: Scoped typography scaling infrastructure, user-facing font-size controls, and high-frequency reading/editing/navigation/terminal surfaces

## 1. Motivation & Problem Statement

Web Shell currently hardcodes `14px` body copy, `11px–13px` secondary metadata/sidebar text, and uniform `14px` Markdown headings (`h1`–`h6`) across CSS Modules, CodeMirror themes, and xterm options, while Tailwind v4 utilities read `rem` tokens (`--text-xs` through `--text-lg`) relative to the host document's `<html>` font size.

This creates three readability barriers—especially for older users or low-vision readers:

1. **No user-controlled text scaling inside Web Shell**: Browser full-page zoom shrinks usable chat width and breaks dense layouts, whereas CSS `zoom` is non-standard and distorts pointer geometry and overlays.
2. **Split scaling between Tailwind `rem` and CSS Module `px`**: Even when a standalone browser user raises their system/browser default font size, Tailwind utilities scale with `<html>` while CSS Modules, CodeMirror, and xterm stay frozen at `11px–14px`.
3. **Flattened visual hierarchy & clipped controls**: Markdown `h1`–`h6` all render at `14px`, tiny `11px–12px` labels become unreadable without an accelerated floor, and fixed `height` rules in sidebar rows clip enlarged labels.

## 2. Slice Boundaries (Orthogonal to Slices 2 & 3)

This design covers **Slice 1 (PR 1)** only:

- **In scope (Slice 1)**:
  - Scoped font-scale state, persistence, cross-tab synchronization, and non-linear semantic typography token calculation (`packages/web-shell/client/typography/`).
  - Simultaneous token & attribute propagation to `[data-web-shell-root]` and `[data-web-shell-portal-root]` across standalone, embedded, ShadowRoot portal, `ManagedAgentWebShell`, and `ManagedStandaloneApp` trees.
  - Settings UI control (`builtin:font-size`) with a live preview bubble, Settings search support, and a sidebar quick switcher (`FontSizeQuickSwitcher`).
  - Core high-frequency surfaces: `globals.css` / `preflight.css` scoped Tailwind `--text-*` mapping, Markdown (with restored `h1`–`h6` hierarchy), User/Assistant messages, ChatEditor, Sidebar & WorkspaceSection, and `TerminalSurface` (dynamic xterm `fontSize` + `fit()`).
  - Modular i18n with transcript-bundle stubbing so exported HTML stays within the `web-templates` runtime budget.
- **Explicitly out of scope**:
  - Theme contrast palette adjustments in `App.module.css` (`.themeDark` / `.themeLight`) and secondary tool/diff/dialog/artifact/table stylesheets (**Slice 2**).
  - One-click Care Mode toggle, high-contrast borders, universal 44px touch hitboxes, and always-visible hover actions (**Slice 3**).

## 3. Non-Negotiable Constraints

1. **Never use CSS `zoom`**.
2. **Never mutate host `<html>` (`document.documentElement`) `font-size`** or leak global CSS rules outside Web Shell roots.
3. **Embedded safety**: In embedded hosts (`StandaloneContext === false`), the `'system'` preference never reads or modifies host `<html>` and safely falls back to `1.0`.
4. **Standard preset (`1.0`) preserves the existing reading experience at a 16px host root**: with a 16px browser default, body copy, secondary text and every Tailwind utility (`text-xs` = 12px, `text-sm` = 14px, `text-base` = 16px, `text-lg` = 18px, `text-xl` = 20px, `text-2xl` = 24px, `text-3xl` = 30px) keep their pre-change pixel sizes, and each converted line box stays within `0.001px` of its original height. Four deliberate, visible exceptions are part of the feature and are listed in §4.4.
5. **iOS touch anti-zoom compatibility**: The coarse-pointer WebKit input rule becomes `font-size: max(16px, var(--web-shell-text-base, 14px))`, preserving the `16px` floor at `standard` without capping `large`/`xlarge`/`xxlarge` inputs back down to `16px`.
6. **Ratchet discipline**: Keep `ChatEditor.tsx` net line growth at `0`, `App.tsx` `<= 20`, `WebShellSidebar.tsx` `<= 15`, and `SettingsMessage.tsx` `<= 25`.
7. **React 18 & 19 + Portal compatibility**: Any wrapper accepting refs uses `React.forwardRef`; popovers/dialogs continue targeting `useWebShellPortalRoot()`.

## 4. Font-Scale Model & Non-Linear Semantic Tokens

### 4.1 Preferences & Persistence

- Storage key: `qwen-code-web-shell-font-scale` in `localStorage` (falls back to `'standard'` on invalid data or unavailable/throwing storage).
- Synchronization: listens to `window` `storage` events (including `event.key === null` on `localStorage.clear()`) for cross-tab sync, plus an in-module listener registry for multi-instance tabs.
- Five preferences (`FontScalePreference`):

| Preference             | Nominal Scale        | Behavior                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `'system'`             | Dynamic `[1.0, 1.6]` | Standalone only: reads `parseFloat(getComputedStyle(document.documentElement).fontSize) / 16` clamped to `[1, 1.6]` (fallback `1` if invalid), and re-reads it on `resize`, `focus`, and whenever a hidden `1rem` probe box resizes (`ResizeObserver`), so a mid-session browser default-font-size change applies immediately. Embedded hosts always resolve to `1.0`. |
| `'standard'` (default) | `1.0`                | Existing baseline (`14px` body).                                                                                                                                                                                                                                                                                                                                       |
| `'large'`              | `1.15`               | Comfortable reading (~`16px` body).                                                                                                                                                                                                                                                                                                                                    |
| `'xlarge'`             | `1.3`                | Large reading (~`18px` body).                                                                                                                                                                                                                                                                                                                                          |
| `'xxlarge'`            | `1.5`                | Extra-large reading (`21px` body).                                                                                                                                                                                                                                                                                                                                     |

### 4.2 Non-Linear Floor Semantic Tokens

For resolved scale $s \in [1.0, 1.6]$ with $\Delta = s - 1$, tokens accelerate small metadata upward so tiny `10px–12px` labels reach readable senior-friendly sizes while restraining larger titles from overflowing headers:

| CSS Variable                | Formula                    | `1.0`  | `1.15`   | `1.3`    | `1.5`    | `1.6`    |
| --------------------------- | -------------------------- | ------ | -------- | -------- | -------- | -------- |
| `--web-shell-font-scale`    | `s`                        | `1`    | `1.15`   | `1.3`    | `1.5`    | `1.6`    |
| `--web-shell-text-3xs`      | `10 * (1 + Δ * 1.24)`      | `10px` | `11.9px` | `13.7px` | `16.2px` | `17.4px` |
| `--web-shell-text-2xs`      | `11 * (1 + Δ * 1.18)`      | `11px` | `12.9px` | `14.9px` | `17.5px` | `18.8px` |
| `--web-shell-text-xs`       | `12 * (1 + Δ * 1.12)`      | `12px` | `14px`   | `16px`   | `18.7px` | `20.1px` |
| `--web-shell-text-sm`       | `13 * (1 + Δ * 1.05)`      | `13px` | `15px`   | `17.1px` | `19.8px` | `21.2px` |
| `--web-shell-text-base`     | `14 * s`                   | `14px` | `16.1px` | `18.2px` | `21px`   | `22.4px` |
| `--web-shell-text-md`       | `15 * (1 + Δ * 0.90)`      | `15px` | `17px`   | `19.1px` | `21.8px` | `23.1px` |
| `--web-shell-text-lg`       | `16 * (1 + Δ * 0.80)`      | `16px` | `17.9px` | `19.8px` | `22.4px` | `23.7px` |
| `--web-shell-text-code`     | `13 * (1 + Δ * 0.96)`      | `13px` | `14.9px` | `16.7px` | `19.2px` | `20.5px` |
| `--web-shell-leading-body`  | `min(1.8, 1.6 + Δ * 0.36)` | `1.6`  | `1.65`   | `1.71`   | `1.78`   | `1.8`    |
| `--web-shell-leading-scale` | `leading-body / 1.6`       | `1`    | `1.0313` | `1.0688` | `1.1125` | `1.125`  |

Monotonic ordering `3xs < 2xs < xs < sm < base < md < lg` holds across the entire `[1.0, 1.6]` domain.

`--web-shell-leading-body` is the absolute body leading and is used by surfaces whose baseline leading already was `1.6` (Markdown prose, composer). Surfaces with a different baseline leading (`1.5` user bubble and thinking text, `1.55` scheduled-task prompt and translation pane) instead use `calc(<baseline> * var(--web-shell-leading-scale, 1))`, so they relax by the same proportion at larger presets while their standard-preset line box is unchanged.

### 4.3 Scoped Tailwind v4 Mapping (`globals.css`)

Inside `:is([data-web-shell-root]:where([data-web-shell-shadcn]), [data-web-shell-portal-root]:where([data-web-shell-shadcn]))`:

```css
--text-xs: var(--web-shell-text-xs, 12px);
--text-sm: var(--web-shell-text-base, 14px);
--text-base: var(--web-shell-text-lg, 16px);
--text-lg: calc(var(--web-shell-text-lg, 16px) * 1.125);
--text-xl: calc(var(--web-shell-text-lg, 16px) * 1.25);
--text-2xl: calc(var(--web-shell-text-lg, 16px) * 1.5);
--text-3xl: calc(var(--web-shell-text-lg, 16px) * 1.875);
```

This matches Tailwind's default `0.75rem / 0.875rem / 1rem / 1.125rem / 1.25rem / 1.5rem / 1.875rem` (`12 / 14 / 16 / 18 / 20 / 24 / 30px`) exactly at `scale = 1.0`, while binding every Tailwind text utility to the Web Shell scale instead of host `<html>` `rem`. `build-artifact.test.ts` pins that each text-size token the theme declares is re-bound inside the WebShell scope.

### 4.4 Deliberate Standard-Preset Deviations

Constraint §3.4 is about not silently restyling the shell. Four changes are intentional and visible at `standard`, and are the point of the slice rather than accidents:

1. **Markdown heading hierarchy restored.** `h1`–`h6` were all flattened to `14px`; they now step `1.45 / 1.25 / 1.12 / 1.05em` off the body size. This is the readability fix the PR exists for, so headings deliberately differ from the old flat baseline.
2. **Fixed `px` line heights became unitless ratios.** A fixed `20px` line box clips `19.8px` text at `xlarge`, so line heights had to become proportional. Each ratio is derived from the original pair (`original line box / font size`, rounded up to 5 decimals), which keeps every converted line box within `0.001px` of its previous height at `standard` and prevents 1/64px layout-unit rounding from dropping a line box below its original height. Existing unitless line heights are left untouched.
3. **Two one-off sizes folded onto the scale.** The archived-card title moves `13.5px → 14px` (`+0.5px`, onto the body token) and Markdown inline code moves `0.9em → var(--web-shell-text-code)` (`12.6px → 13px` at body size, and now consistent inside headings instead of tracking each heading's size). Everything else that was `10px` or `11px` keeps its exact baseline through `--web-shell-text-3xs` / `--web-shell-text-2xs`.
4. **Tailwind utilities no longer track a non-16px host root.** Before this slice `--text-xs`…`--text-lg` were `rem`-based, so a standalone user with a 20px browser default saw `text-sm` at 17.5px. They are now bound to the shell tokens, so at `standard` they resolve against a 16px baseline regardless of the host root (a 20px root gives `text-sm` = 14px here, not 17.5px). A user who wants browser-sized text picks the `system` preset instead, which scales the shell tokens from the root size.

## 5. Scoped Synchronization & Component Architecture

### 5.1 Provider & Target Sync (`typography/font-scale-context.ts`, `typography/useFontScale.ts`)

- `FontScaleProvider` reads `StandaloneContext` (unless explicitly overridden via `standalone` prop), tracks the stored preference and resolved scale, and exposes `{ preference, scale, standalone, setPreference, step, cycle, canDecrease, canIncrease }`.
- Nested `FontScaleProvider` instances inherit parent state when `standalone` matches, avoiding duplicate listeners when `ManagedStandaloneApp` wraps `App`.
- `useSyncFontScaleToElements` / `FontScaleRootSync` and `applyFontScaleToElement(el, preference, scale)` write `data-web-shell-font-scale` and every `--web-shell-*` typography custom property onto both `[data-web-shell-root]` and `[data-web-shell-portal-root]` (including ShadowRoot portals in `App.tsx` and `ManagedAgentWebShell.tsx`).

### 5.2 User Controls

1. **`FontSizeSettingsControl.tsx` (`builtin:font-size`)**:
   - Mounted in the Settings UI category right beside `builtin:chat-width` (controlled by `WEB_SHELL_SETTING_ITEM_IDS` and searchable via `settings-search.ts`).
   - Renders the 5 preset options with WAI-ARIA radio-group keyboard arrow navigation; in embedded mode, selecting `'system'` shows an explicit hint that the host page's root size is not read and resolves to `100%`.
   - Includes a live **preview bubble** displaying a sample heading, body paragraph, and helper caption scaled dynamically by the active tokens so users can immediately evaluate readability while switching presets.
2. **`FontSizeQuickSwitcher.tsx`**:
   - Exposed in the sidebar via footer item `'fontScale'` (included in `DEFAULT_FOOTER_ITEMS`, while respecting explicit host `footer.items` overrides and `footer={false}`).
   - In rail layout (both expanded and collapsed desktop sidebars, as well as the phone navigation drawer), rendered inside the `More` menu / `SidebarFooter` alongside theme switching rather than pinning a persistent card below the session list. In plain (`single`) layout, rendered inside `SidebarFooter` (automatically collapsing to the compact `Aa` cycler in narrow or `56px` collapsed sidebars so it never overflows sidebar width bounds).
   - In `ManagedStandaloneSidebar`, exposed as a compact `Aa` header action when expanded (and in the collapsed strip footer when folded) so it does not consume vertical space beneath the session list.

### 5.3 Core High-Frequency Surface Adoption

- **`Markdown.module.css`**: Body (`.content`, `.table`) uses `var(--web-shell-text-base, 14px)` and `var(--web-shell-leading-body, 1.6)`; headings restore visual hierarchy (`h1: 1.45em`, `h2: 1.25em`, `h3: 1.12em`, `h4–h6: 1.05em`); inline code and code blocks bind to `--web-shell-text-code`; code-block labels and image fallbacks bind to `--web-shell-text-xs`, and the code-block copy button to `--web-shell-text-2xs`.
- **`UserMessage.module.css` & `AssistantMessage.module.css`**: Message prose, thought blocks, timestamps, author labels, and metadata badges bind to semantic typography tokens.
- **`ChatEditor.tsx` & `ChatEditor.module.css`**: `CHAT_EDITOR_THEME` replaces literal `'14px'` with `'var(--web-shell-text-base, 14px)'` and `'1.6'` with `'var(--web-shell-leading-body, 1.6)'` in-place (zero net lines added to `ChatEditor.tsx`); editor area, mobile textarea (`max(16px, var(--web-shell-text-base, 14px))`), slash menu, toolbar chips, and attachment cards adopt semantic tokens and `min-height` to prevent clipping.
- **`WebShellSidebar.module.css` & `WorkspaceSection.module.css`**: Session titles, group headers, workspace names, search snippets, and action buttons adopt semantic tokens, replacing fixed `height` on text-bearing rows with `min-height` so scaled text never clips vertically.
- **`terminal-surface.ts`**: Computes xterm `fontSize = Math.max(10, Math.round(13 * scale))` from the container's enclosing `--web-shell-font-scale` (and watches the enclosing `[data-web-shell-root]`/`[data-web-shell-portal-root]` via `MutationObserver` plus post-DOM-write notifications via `subscribeFontScaleDomApplied`) to dynamically update `terminal.options.fontSize` and invoke `fit()` + `sendResize()` without reconnecting the WebSocket.

### 5.4 Modular i18n & Transcript Stubbing

- New dictionary `packages/web-shell/client/typography/font-scale-messages.ts` carries `EN`, `ZH`, `ZH_TW`, `RU`, and `AR` translations for all `fontScale.*` and `settings.*.ui.fontSize` keys.
- `packages/web-shell/client/typography/font-scale-messages.transcript-stub.ts` exports empty maps and is registered in `vite.lib.config.ts` `TRANSCRIPT_STUBS` so read-only HTML exports (`@qwen-code/web-shell/transcript`) carry zero extra interactive copy bytes.

## 6. Acceptance Criteria & Verification Plan

1. **Unit tests**:
   - `font-scale.ts`: all 5 presets, `'system'` standalone measurement + `[1, 1.6]` clamping, embedded `'system'` fallback to `1.0` without touching `document.documentElement`, `localStorage` read/write/error resilience, cross-tab `storage` event sync, non-linear floor monotonicity and `1.0` baseline exactness, step up/down transitions.
   - `FontSizeSettingsControl.test.tsx`: renders all options, switches preference, updates live preview bubble tokens, renders localized non-English (`zh-CN`) copy, and enforces per-locale key parity across `en`, `zh-CN`, `zh-TW` (no simplified-only glyphs), `ru`, and `ar`.
   - `FontSizeQuickSwitcher.test.tsx`: `A-` / `A+` stepping, boundary disablement, compact `Aa` cycling, localized labels.
   - `SettingsMessage` & `settings.test.ts`: `builtin:font-size` allowlist/exclusion, search matching (`font size` / `字号`), rendering inside UI category.
   - `terminal-surface.test.ts`: initial scaled `fontSize`, dynamic update on `--web-shell-font-scale` / preference change triggering `fit()` and `sendResize()`, cleanup on `dispose()`.
   - `standard-line-box.test.ts`: the §3.4 invariant — every fixed-`px` line height converted to a ratio stays within `0.001px` of its original line box at `standard` and never rounds below it, and `.sessionDetailsTitle` declares its own leading instead of inheriting the tooltip ratio.
   - Stylesheet contract tests (`Markdown.css.test.ts`, `WebShellSidebar.css.test.ts`, `ChatEditor.css.test.ts`): per-level heading sizes with a size-less shared block, `min-height` on the pill and more-menu rows, the base toggle `min-height`, the `max(16px, …)` floor on both composer textareas, the scaled attachments cap on `.container`, and the bounded upload caption inside the scaled thumbnail.
2. **Build & static gates**:
   - `npm run build`, `npm run typecheck`, `build-artifact.test.ts` (including updated iOS `max(16px, ...)` rule check, the Tailwind text-size token binding check, and transcript stub exclusion check), `scripts/tests/ts-file-size-ratchet.test.js`, `npm run lint` on modified files, and `packages/web-templates` build/budget check.
3. **Real browser visual verification**:
   - `client/e2e/web-shell.font-scale.spec.ts` (standard-baseline and quick-switcher cases tagged `@smoke` for the pull-request lane) runs the real app against the mock daemon in Chromium: standard baseline, 100 → 150% scaling, `system` following a real browser default-font-size change via CDP, reload/cross-tab sync, Settings live preview, and the 48px detailed-row height at `standard`.
   - Playwright / Headless Chromium screenshots comparing `standard (100%)` vs `xlarge (130%)` and `xxlarge (150%)` across Markdown headings & body, ChatEditor input, Sidebar with quick switcher, and Settings live preview, asserting computed `fontSize` values directly from the rendered DOM.
