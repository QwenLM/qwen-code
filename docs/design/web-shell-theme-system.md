# Web Shell theme system

[English](web-shell-theme-system.md) | [简体中文](web-shell-theme-system.zh-CN.md)

**Implemented against `main` at `b23b415352` · 2026-12-17.** The checks below are acceptance criteria.

## Motivation

[#20883](https://github.com/QwenLM/qwen-code/pull/20883) improved the distinction between composer, messages and code in [Soft Graphite](web-shell-soft-graphite.md). A single light palette made this change global. People who prefer a white canvas should be able to keep it while others retain the new default. Different surfaces also need independent colors. Changing the focus color of a menu should leave the user bubble alone.

**Mode** chooses light or dark. **Preset** chooses a palette within a mode. **Adjustments** belong to the preset. For example, a browser following the system can use Classic White with a violet accent during the day, switch to Ink Blue in the evening, and recover the exact daytime colors the following morning.

## Settings → UI → Appearance

Place Appearance after **Default color mode** (the existing shared `ui.theme` setting) and before Care Mode in [UI settings](../../packages/web-shell/client/components/messages/SettingsMessage.tsx). Mark the group **This browser only** once. User and workspace tabs share the same local preferences. Search matches the group and field labels. The sidebar and `/theme light` and `/theme dark` keep their mode shortcuts. The `/theme` dialog lists remembered presets and offers the current mode's preset picker.

On narrow screens, give the three previews equal widths and align all five fields in one column. When space runs out, move all controls below their descriptions together. Keep touch targets at least 44 pixels high.

| Control                   | Behavior                                                                                                                                                                                                                                    |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Color mode                | Show a split thumbnail for Follow system and full light and dark previews with text, outline and check mark. When inheriting a mode, mark the effective preview and explain the source. Stack previews below their label on narrow screens. |
| Theme                     | Show `Aa` and presets for the current mode. Light defaults to Soft Graphite (`graphite-light`) and also offers Classic White (`classic-light`). Dark defaults to Qwen Dark (`qwen-dark`) and also offers Ink Blue (`ink-dark`).             |
| Accent color              | Show a swatch with default, blue, violet, green or amber. Change focus and selection independently of status, diff and bubble colors.                                                                                                       |
| Background and foreground | Provide swatches and editable `#RRGGBB` values. Enter or blur confirms a field. Escape cancels a draft. Keep the last readable colors on error and explain the problem beside the field.                                                    |
| Font                      | Choose system, serif or monospace for menus and controls. Preserve conversation, code and terminal fonts and the existing size setting.                                                                                                     |
| Advanced                  | Restore the current preset's adjustments or separately return to the shared mode.                                                                                                                                                           |

## Ownership and compatibility

- Standalone mode precedence is a one-shot `?theme=` link (light or dark), `qwen-code-web-shell-theme` (`light`, `dark` or `system`), the daemon's effective `ui.theme`, then `dark`. With no local choice, pass `undefined` to the shell. A later daemon response can change the initial dark canvas. Only explicit system mode subscribes to `matchMedia('(prefers-color-scheme: dark)')`. System changes preserve the preference and never write to the daemon.
- Store mode-specific IDs and per-preset adjustments in `qwen-code-web-shell-presets`. For example, `{"light":"classic-light","dark":"ink-dark","overrides":{"classic-light":{"accent":"violet"}}}`. Treat malformed JSON as empty, validate each mode independently, drop invalid edits and avoid writes during reads. Blocked storage leaves preferences usable in memory.
- The [theme API](../../packages/web-shell/client/themeContext.ts) keeps `WebShellTheme` and `useTheme()` binary. Keep `onThemeChange` for actions and `onThemeResolved` for passive updates. Shared settings retain the `Qwen Light` and `Qwen Dark` mapping. Browser adjustments do not write `ui.theme`.
- Hosts may supply `themePresets` to `WebShell`, `ManagedAgentWebShell` or `WebShellTranscript`. Missing or incompatible IDs fall back within that mode. Interactive hosts opt in to the picker with `onThemePresetChange(mode, id)` and supply the updated value. Settings visibility uses `builtin:appearance`. The host owns persistence. Only standalone code changes the document and browser chrome.

## Rendering

The [registry](../../packages/web-shell/client/themes/presets.ts) defines IDs, modes, primary colors, syntax and terminal choices. The [build plugin](../../packages/web-shell/theme-build.ts) adds scoped CSS differences from `presetTokens` to the existing light and dark classes. This preserves the dark shadcn cascade, existing host variables and default dialog palettes. Adding a palette requires the registry, localized names and tests. Components consume roles instead of matching preset names.

- `--message-user-bg` falls back to `--accent`, `--code-block-bg` to `--secondary`, and `--composer-idle-border` to `--agent-gray-200`. Soft Graphite keeps its composer shadow and separate `--tool-card-bg`. Classic White restores the light palette from `a7e5abc21f` before #20883, including neutral gray messages and code, an unshadowed composer, the original GitHub syntax colors and the retry page. Use `--interactive-accent` for selection and `--font-ui` for the selected font.
- The root carries `data-web-shell-preset`, the mode class and `color-scheme`. Apply validated local differences, then host styles. Sync variables to the owning portal, plugin shadow mount and managed slots. Customized dialogs inherit their portal colors. [Care Mode](web-shell-care-mode.md) takes precedence over palette changes and restores the chosen colors on exit.
- To keep text readable on fixed cards as well as the canvas, require light background luminance ≥ 0.84, foreground ≤ 0.1 and contrast ≥ 6:1. In dark mode require background ≤ 0.039, foreground ≥ 0.4 and contrast ≥ 4.5:1. Use a stronger muted text color on a custom background.
- The inline script in [index.html](../../packages/web-shell/client/index.html) and [main.tsx](../../packages/web-shell/client/main.tsx) share the resolver for the canvas, foreground and `theme-color`. Preserve default browser colors `#f8f9fb` and `#0d0d0d` from [#20996](https://github.com/QwenLM/qwen-code/pull/20996). A failed module load still shows a readable retry screen.
- Markdown, both sides of Git Diff and the optional `presetId` input to `highlightCode` use the same syntax choice. Include preset identity in the [highlight cache](../../packages/web-shell/client/components/messages/codeHighlighter.ts) and discard stale results. Both terminals update xterm in place. MCP Apps refresh allowed style variables while keeping the binary mode. Pierre and Mermaid keep their light and dark renderers.

## Acceptance and limits

1. Run the [appearance scenarios](../../packages/web-shell/client/e2e/web-shell.appearance.spec.ts) and [existing entry checks](../../packages/web-shell/client/e2e/web-shell.theme-entry-compat.spec.ts). Verify follow-system transitions, two presets within one mode, keyboard selection, invalid color recovery, reload, reset and no shared writes. Inspect the 1280 pixel layout and run the [mobile alignment checks](../../packages/web-shell/client/e2e/web-shell.appearance.mobile.spec.ts) at 320, 390 and 430 pixels.
2. Check simultaneous transcripts, host-provided presets, portal refresh, Care Mode, unchanged terminal connections, highlight cache reuse and pre-paint colors with the main script disabled. Keep the export renderer within the existing size budget.
3. Check [contrast](../../packages/web-shell/client/styles/theme-contrast.test.ts) for every preset. Core text must reach 4.5:1, light muted text on the canvas 6:1 and the Soft Graphite tool card versus nested code surface more than 1.1:1. Classic White uses the original shared fill. Retain the stricter Care Mode checks.

The first version covers built-in palettes and local adjustments. Copying, importing, exporting, arbitrary CSS, a marketplace and cross-device sync are outside scope. To withdraw an optional preset, remove its registration. Saved IDs then fall back to the mode default without changing shared settings.
