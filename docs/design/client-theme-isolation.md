# Independent terminal and browser themes

[English](client-theme-isolation.md) | [简体中文](client-theme-isolation.zh-CN.md)

## Problem

An explicit CLI theme skips terminal detection. Ink can paint a light panel behind native light text when the desktop is light and the terminal is dark. A standalone Web Shell sidebar toggle can also change the workspace CLI theme.

## Design

- In the existing interactive startup window in `packages/cli/src/llm.tsx`, check the terminal even for fixed themes. Use `COLORFGBG` or an OSC 11 reply as evidence. Use the OS fallback only to choose an automatic palette or contrast for the cursor.
- Resolve an interactive palette in `ThemeManager` for both Ink and OpenTUI. Keep the selected name and original definitions. On a conflicting background use the corresponding built-in variant (Qwen if unpaired). Leave dialog, user and code surfaces transparent on conflict or timeout. On timeout Ink uses native body text and keeps syntax accents. Diff markers and selection pairs remain distinct. Keep custom themes, NO_COLOR and external ANSI output independent.
- In standalone Web Shell, use the existing browser mode in `client/themes` and follow the browser color scheme by default, including first paint. On the first settings load, import a saved light or dark preference once if there is no browser choice. Ignore schema defaults. A one-shot URL must not replace saved preferences. Reset returns to system mode.
- In `client/App.tsx`, keep sidebar toggles local. Keep the scoped CLI control and label its effect. Preserve presets, SDK hosts, custom themes and CLI configuration files. No new server setting or automatic file rewrite.

## Verification

Check both terminal polarities, timeout, manual preservation and noninteractive output. Check pending and completed code, theme previews, diffs, selections, thought labels, stats and the exit row. Test migration, reset, reload, live browser changes and sidebar writes. A CLI change after migration must not change browser mode. Storage failures must leave the page usable.

## Open questions

None.
