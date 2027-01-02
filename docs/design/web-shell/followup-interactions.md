# Web Shell follow-up interactions

[English](followup-interactions.md) | [简体中文](followup-interactions.zh-CN.md)

## Problem and scope

Status actions used to hide the single completion even though the composer has room for it. Keep the completion independent of the reply list. This change is limited to the Web Shell client. Generation, settings and the default count are unchanged.

## Decisions

- `useComposerCore` and `ChatEditor`: only accept visible remaining text at the end of the draft with an empty selection. Leave composition and menu navigation alone. On touch, typing hides the bar, so Right resumes caret movement.
- `FollowupSuggestions` and `PrSuggestions` follow the [reply list design](followup-suggestions.md). Selecting text below a reply fills the composer. Only the PR header details keep direct send and a separate preview that does not affect drafts or attachments.
- In `App`, [status actions](status-actions.md) replace only the model list under the reply. The single suggestion stays available in the composer, including the touch suggestion bar. Approval, retry and failed-prompt states still hide both. Dismissing the group leaves the completion alone. Accepting it fills the draft and preserves eligible navigation actions.

## Acceptance

Check desktop and touch with matching prefixes, selections and IME. Verify draft insertion without sending below a reply. In PR details, check direct and edited prompt bodies, cancellation, blank input, session changes and draft preservation. Exercise competing suggestions and the absence of a priority action. No open protocol decisions.
