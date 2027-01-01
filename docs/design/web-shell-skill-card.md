# Compact Skill calls

[English](web-shell-skill-card.md) | [简体中文](web-shell-skill-card.zh-CN.md)

## Problem and scope

ToolGroup can print model instructions from content or fall back to titles containing arguments. Limit the change to message rendering, not stored records, debug inspectors, ACP or model traffic.

## Decision

Interactive and read-only history share an identifier and a bounded one-line summary from the display channel. Screen names and descriptions after Unicode normalization and before clipping for provider and auth-scheme credentials (including `<prefix>_live_`/`_test_` tokens and long auth tokens), OTP/TOTP/2FA/MFA and authenticator/verification codes (including Chinese code terms and compact/hyphen/underscore spellings), PINs, seed/recovery phrases, separator-grouped secrets and SSNs; apply the same category rules to identifiers without the long-alphanumeric-run heuristic. Preserve benign dates, timestamps, ticket numbers, ordinary pass/PIN/OTP prose and year-bearing policy titles. Bound valid names to 128 code points. Allow safe single-line MCP command names containing spaces, `/` or `+`; reject traversal, leading `/`, quotes and control characters. Reject paths, bracketed quoted spans and normalized argument echoes, including exact short echoes and compatibility forms. Preserve the original spelling for display. These checks can omit legitimate descriptions and cannot certify arbitrary producer prose.

In document mode, including portable HTML, the SDK can derive a result preview from model instructions. Clear results for recognized Skill previews and unresolved `tool_call` envelopes, and take the `skill` row from the `key_value` input preview. Recognize a Skill block from its resolved tool name, preview Skill name or `key_value` `skill` row, or structured `arguments.skill`, including a block without a tool name. A deferred `tool_call` envelope uses only its inner `arguments.skill`; a native Skill tool may use its top-level `skill`. Validate that value, including when the preview is absent or unrelated; without it, show no identifier. Never fall back to arbitrary raw input, titles or content. This limits what the card renders and leaves the underlying records and export payload unchanged.

Failed calls remain expandable and show a screened failure feedback fallback. Pending and cancelled calls retain their feedback.

## Information density

ToolGroup keeps the status and name ahead of the summary. ToolChrome uses the available message width for single-line ellipsis and wraps expanded values beside their labels. Move the summary into indented, unboxed details on expansion rather than repeating it. Keep short, terminal calls without additional details on one line. Preserve disclosure for long values, delayed details and grouped thoughts. Omit empty input or result sections when the other value is available. Keep one fallback for empty records, preserve pending and cancelled feedback and retain touch targets. Compare three consecutive calls at 390, 768, 1280 and 1920 px. No new data or settings.

## Acceptance and follow-up

Test missing and malformed input, private text and long names. Replay a command-backed Skill with different instructions and display text. Collapsed and expanded documents and portable HTML should show only the valid identifier. Read-only history should retain the display summary. Verify keyboard toggling and touch in desktop and narrow Chromium. Activation semantics need separate producer evidence.
