# Web Shell follow-up interactions

[English](followup-interactions.md) | [简体中文](followup-interactions.zh-CN.md)

## Problem and scope

Right can accept a hidden completion. A truncated suggestion or a short PR label can send a longer prompt without a preview. PR actions displace the ranked list but can leave an unrelated inline hint active. Change the Web Shell client only; keep generation, settings, default count and one-click submission unchanged.

## Decisions

- `useComposerCore` and `ChatEditor`: only accept visible remaining text at the end of the draft with an empty selection. Leave composition and menu navigation alone. On touch, typing hides the bar, so Right resumes caret movement.
- `FollowupSuggestions` and `PrSuggestions`: render each suggestion as a flush-left full-width split row with subtle surface/border affordance so rows align with the transcript text above them on both light and dark themes. Keep the original send target on the primary side (`text + arrow`) and attach `FollowupEditor` cleanly behind a hairline divider in a consistent inline-end column so the edit trigger never floats at ragged horizontal positions or leaves an awkward gap. Tighten outer spacing and visual row height while expanding coarse-pointer hit areas via negative vertical margin and inset pseudo-element fills so both send and edit controls keep non-overlapping `>= 44px` touch targets without stacking excess height. Submit edited prompts through the existing guarded path, not a second request mechanism, without replacing a draft or attaching its files.
- `StatusTail` and its hosts: when an eligible PR or task action takes precedence, suppress both model surfaces, including shortcut acceptance. Hiding is not acceptance. Do not introduce new task sources.

## Acceptance

Check desktop and touch with matching prefixes, selections and IME. Verify flush-left row alignment against the assistant reply, aligned attached edit triggers without floating gaps, compact mobile row height with non-overlapping `>= 44px` coarse-pointer hit boxes, direct and edited prompt bodies, cancellation, blank input, session changes and draft preservation. Exercise competing suggestions and the absence of a priority action. No open protocol decisions.
