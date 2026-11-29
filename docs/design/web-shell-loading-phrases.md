# Web Shell loading phrase setting (Superseded — Feature Removed)

[English](web-shell-loading-phrases.md) | [简体中文](web-shell-loading-phrases.zh-CN.md)

## Status

**Superseded / Removed.** Rotating witty loading phrases and the corresponding
settings UI row (`ui.accessibility.enableLoadingPhrases` /
`setting:loading-phrases`) have been removed across both the CLI terminal
renderers and Web Shell.

## Problem and scope

The original design exposed `ui.accessibility.enableLoadingPhrases` in Web
Shell so users could hide rotating witty loading phrases during active turns.
Rotating phrases added visual noise across three duplicate phrase lists (CLI
locales, Web Shell, and an unused VS Code companion file) and required an extra
15-second rotation timer and settings row, while Managed Agent sessions and Web
Shell split panes already displayed a clean status line.

## Design

- **Remove rotating loading phrases completely**: Delete the built-in phrase
  lists and 15-second rotation timers from the CLI terminal renderers (Ink and
  OpenTUI), Web Shell, and the unused VS Code companion constant file.
- **Keep functional status indicators decoupled**: Preserve real status text
  (`Waiting for user confirmation...` and the `/btw` tip in the terminal UI;
  background-task labels in Web Shell) alongside the spinner, elapsed time,
  token metrics, optional token rate, and cancel hint.
- **Retire settings cleanly without breaking existing files**: Keep
  `ui.accessibility.enableLoadingPhrases` and `ui.customWittyPhrases` in the
  settings schema marked `Deprecated.` with `showInDialog: false` so existing
  `settings.json` files continue to load without unknown-key warnings while the
  controls are removed from the CLI dialog, daemon settings routes, and Web
  Shell settings UI. Remove the `setting:loading-phrases` presentation alias
  and its unused UI translations.
- **Preserve TypeScript compatibility for Web Shell hosts**: Retain
  `LoadingPhrasesResolver` and `loadingPhrases` as `@deprecated` no-op
  properties on `WebShellProps` and `WebShellCustomization` so external hosts
  do not face an immediate compile-time break.

## Ownership and constraints

No new daemon route is introduced. `/workspace/settings` remains legacy-primary
scoped, and `/workspaces/:workspace/settings` remains selected-runtime scoped.
Because both deprecated keys have `showInDialog: false`, neither route serves
them or accepts writes to them.

## Affected areas

- CLI loading indicator hooks, Ink and OpenTUI renderers, locales, and tests.
- Settings schema, generated VS Code schema, and daemon settings route tests.
- Web Shell streaming status component, deprecated customization types, settings
  aliases/translations, E2E spec, and embedding documentation.

## Validation and acceptance

- CLI unit tests confirm `useLoadingIndicator`, `Composer`, and
  `OpenTuiLoadingIndicator` never emit rotating witty phrases or arm a 15-second
  rotation interval, while continuing to display
  `Waiting for user confirmation...`, elapsed time, token metrics, and cancel
  hints.
- Daemon settings route tests confirm `ui.accessibility.enableLoadingPhrases`
  and `ui.customWittyPhrases` are omitted from `GET /workspace/settings` and
  `GET /workspaces/:workspace/settings` and rejected on `POST`, and the alias
  drift test confirms `SETTING_KEYS` stays in sync with served settings.
- Web Shell unit and Playwright Chromium E2E tests confirm `StreamingStatus`
  renders the spinner, elapsed time, token count, and cancel hint without
  rotating phrases or parentheses (even when legacy settings or the deprecated
  `loadingPhrases` prop are present), while preserving background-task labels
  and theme foreground colors in light and dark themes.

There are no open design questions.
