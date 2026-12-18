# Web Shell follow-up interactions

[English](followup-interactions.md) | [简体中文](followup-interactions.zh-CN.md)

## Problem and scope

Right can accept a hidden completion. A truncated suggestion or a short PR label can send a longer prompt without a preview. PR actions displace the ranked list but can leave an unrelated inline hint active. This change is limited to the Web Shell client. Generation, settings and the default count are unchanged.

## Decisions

- `useComposerCore` and `ChatEditor`: only accept visible remaining text at the end of the draft with an empty selection. Leave composition and menu navigation alone. On touch, typing hides the bar, so Right resumes caret movement.
- `FollowupSuggestions` and `PrSuggestions` follow the [reply list design](followup-suggestions.md) while rendering each suggestion row flush-left with subtle border and surface affordance so rows align cleanly with the transcript text above them on both light and dark themes. Below a reply, selecting a suggestion fills the composer without sending (using a leading speech-bubble icon on model suggestions and compact bordered pills under a single deduplicated header on PR suggestions) while tightening outer spacing and visual row height and preserving non-overlapping `>= 44px` coarse-pointer hit targets via negative vertical margin and inset pseudo-element fills. Where send controls are shown (such as PR header details or explicit `showSendControls` mode), attach `FollowupEditor` behind a hairline divider in a consistent inline-end slot without floating gaps and submit through the existing guarded path without affecting drafts or attachments.
- `StatusTail` and its hosts: when an eligible PR or task action takes precedence, suppress both model surfaces, including shortcut acceptance. Hiding is not acceptance. Do not introduce new task sources.

## Acceptance

Check desktop and touch with matching prefixes, selections and IME. Verify flush-left row alignment against the assistant reply, compact mobile row height with non-overlapping `>= 44px` coarse-pointer hit boxes, and draft insertion without sending below a reply. In PR details and `showSendControls` mode, check aligned attached edit triggers without floating gaps, direct and edited prompt bodies, cancellation, blank input, session changes and draft preservation. Exercise competing suggestions and the absence of a priority action. No open protocol decisions.
