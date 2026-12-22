# Web Shell: Soft Graphite Light

[English](web-shell-soft-graphite.md) | [简体中文](web-shell-soft-graphite.zh-CN.md)

## Problem and scope

The light canvas and composer are both white. Selection, messages and code share a gray fill, and ordinary keywords look like errors. Improve the existing light theme without changing layout, brand, dark mode, settings or interactions. No separate redesign of menus or artifacts; the Git diff viewer reuses the shared syntax palette.

## Decisions

- In `App.module.css`, separate the cool canvas, sidebar, selection, message and code surfaces using existing tokens. Mirror shared colors in `DialogShell.module.css` and align standalone browser chrome with the canvas.
- Keep the composer white with a subtle light-only shadow in `ChatEditor.module.css`. Retain its focus and drag states.
- Use Shiki color replacements in `codeHighlighter.ts` for the shared light transcript, preview and Git diff tokenization. Keep grammar, cache keys and plain text fallback unchanged. Numbers and constants sharing a token color stay grouped.
- Match the light boot-failure fallback to the canvas and foreground palette, with a cool neutral reload-button outline and fill.

## Second batch review

Re-reviewed the light theme on real desktop (1280x800) and phone (390x844) renders of a sanitized mock-daemon conversation: model picker and phone model sheet, model dialog, slash menu, approval cards with an edit diff, expanded tool cards, settings, session overview, workspace sidebar, artifact detail and the environment panel. A computed-style sweep of every visible text-bearing element found no foreground/background pair below 4.5:1, and the other surfaces above already separate cleanly on the cool canvas.

One real defect remained: an expanded tool card fills with `--secondary`, the same token as the payload code block nested inside it, so the nested surface had a hairline border but no fill of its own (measured: card and inner `pre` both `#eef1f5`).

- Add `--tool-card-bg` to the light token blocks of `App.module.css` and `DialogShell.module.css`, resolving to `--card`, and consume it in `ToolChrome.module.css` as `var(--tool-card-bg, var(--secondary))`. The card then steps against its nested code block the way a transcript code block steps against the canvas, and matches the white approval card. Dark defines no such token, so the fallback keeps its render unchanged: dark captures before and after differ only by the same <=1/255 antialiasing noise floor measured between two renders of a single build. Care mode resolves the token through its own `--card`.

Nothing else changes: no layout, spacing, interaction, dark, care-mode or dependency changes, and surfaces without an evidenced defect keep their colors.

## Risks and acceptance

Shared colors affect other controls, and the shared syntax replacements reach both transcript and diff tokens. Check approvals and theme switching, retain the existing contrast gates including 6:1 for muted text on the canvas, and compare desktop and phone renders of the same conversation. The composer must remain distinct without changing size, keywords should be purple, and dark renders should match the baseline. The second batch additionally pins the light card/code fill step, the dialog mirror and the dark fallback in `theme-contrast.test.ts`, and requires the dark captures to stay unchanged across the change within that noise floor.

## Open questions

None.
