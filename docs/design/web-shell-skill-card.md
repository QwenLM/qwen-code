# Compact Skill calls

[English](web-shell-skill-card.md) | [简体中文](web-shell-skill-card.zh-CN.md)

## Problem and scope

ToolGroup can print model instructions from content or fall back to titles containing arguments. Limit the change to message rendering, not stored records, debug inspectors, ACP or model traffic.

## Decision

Share an identifier-only input and bounded one-line display summary in toolFormatting. Only consider string rawOutput from the display channel, not arbitrary content, failures or free-form parameters. Screen names and descriptions for provider and auth-scheme credentials before clipping. Bound valid names to 128 code points. Reject paths and Unicode-normalized argument echoes, including exact short echoes and compatibility forms. Portable HTML omits free-form Skill results because they are not certified for sharing. This trades detail for privacy; heuristics cannot certify arbitrary producer prose. Reuse the existing disclosure and localized argument/result sections for history and documents.

## Information density

ToolGroup keeps the status and name ahead of the summary. ToolChrome uses the available message width for single-line ellipsis and wraps expanded values beside their labels. Avoid a second title and omit empty input or result sections when the other value is available. Keep one fallback for empty records, preserve pending and cancelled feedback and retain touch targets. Compare three consecutive calls at 390, 768, 1280 and 1920 px. No new data or settings.

## Acceptance and follow-up

Test missing and malformed input, private text, long names and document mode. Replay fixtures in desktop and narrow Chromium and verify keyboard toggling. Activation semantics need separate producer evidence.
