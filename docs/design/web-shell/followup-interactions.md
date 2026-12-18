# Web Shell follow-up interactions

[English](followup-interactions.md) | [简体中文](followup-interactions.zh-CN.md)

## Problem and scope

Right can accept a hidden completion. A truncated suggestion or a short PR label can send a longer prompt without a preview. PR actions displace the ranked list but can leave an unrelated inline hint active. This change is limited to the Web Shell client. Generation, settings and the default count are unchanged.

## Decisions

- `useComposerCore` and `ChatEditor`: only accept visible remaining text at the end of the draft with an empty selection. Leave composition and menu navigation alone. On touch, typing hides the bar, so Right resumes caret movement.
- `FollowupSuggestions` and `PrSuggestions` follow the [reply list design](followup-suggestions.md). Selecting text below a reply fills the composer. Only the PR header details keep direct send and a separate preview that does not affect drafts or attachments.
- `StatusTail` and its hosts: when an eligible PR or task action takes precedence, suppress both model surfaces, including shortcut acceptance. Hiding is not acceptance. Do not introduce new task sources.

## Acceptance

Check desktop and touch with matching prefixes, selections and IME. Verify draft insertion without sending below a reply. In PR details, check direct and edited prompt bodies, cancellation, blank input, session changes and draft preservation. Exercise competing suggestions and the absence of a priority action. No open protocol decisions.
