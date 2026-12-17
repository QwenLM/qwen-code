# Web Shell follow-up interactions

[English](followup-interactions.md) | [简体中文](followup-interactions.zh-CN.md)

## Problem and scope

Right can accept a hidden completion. A truncated suggestion or a short PR label can send a longer prompt without a preview. PR actions displace the ranked list but can leave an unrelated inline hint active. Change the Web Shell client only; keep generation, settings, default count and one-click submission unchanged.

## Decisions

- `useComposerCore` and `ChatEditor`: only accept visible remaining text at the end of the draft with an empty selection. Leave composition and menu navigation alone. On touch, typing hides the bar, so Right resumes caret movement.
- `FollowupSuggestions` and `PrSuggestions`: keep the original send target. Offer a separate control on the same row to inspect and edit the actual prompt without replacing a draft or attaching its files. Submit through the existing guarded path, not a second request mechanism.
- `StatusTail` and its hosts: when an eligible PR or task action takes precedence, suppress both model surfaces, including shortcut acceptance. Hiding is not acceptance. Do not introduce new task sources.

## Acceptance

Check desktop and touch with matching prefixes, selections and IME. Verify direct and edited prompt bodies, cancellation, blank input, session changes and draft preservation. Exercise competing suggestions and the absence of a priority action. No open protocol decisions.
