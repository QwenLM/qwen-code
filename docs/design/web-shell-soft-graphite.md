# Web Shell: Soft Graphite Light

[English](web-shell-soft-graphite.md) | [简体中文](web-shell-soft-graphite.zh-CN.md)

## Problem and scope

The light canvas and composer are both white. Selection, messages and code share a gray fill, and ordinary keywords look like errors. Improve the existing light theme without changing layout, brand, dark mode, settings or interactions. No separate redesign of menus or artifacts; the Git diff viewer reuses the shared syntax palette.

## Decisions

- In `App.module.css`, separate the cool canvas, sidebar, selection, message and code surfaces using existing tokens. Mirror shared colors in `DialogShell.module.css` and align standalone browser chrome with the canvas.
- Keep the composer white with a subtle light-only shadow in `ChatEditor.module.css`. Retain its focus and drag states.
- Use Shiki color replacements in `codeHighlighter.ts` for the shared light transcript, preview and Git diff tokenization. Keep grammar, cache keys and plain text fallback unchanged. Numbers and constants sharing a token color stay grouped.
- Match the light boot-failure fallback to the canvas and foreground palette, with a cool neutral reload-button outline and fill.

## Risks and acceptance

Shared colors affect other controls, and the shared syntax replacements reach both transcript and diff tokens. Check approvals and theme switching, retain the existing contrast gates including 6:1 for muted text on the canvas, and compare desktop and phone renders of the same conversation. The composer must remain distinct without changing size, keywords should be purple, and dark renders should match the baseline.

## Open questions

None.
