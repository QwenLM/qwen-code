# Web Shell follow-up list (S2)

[English](2026-12-15-web-shell-followup-list.md) | [简体中文](2026-12-15-web-shell-followup-list.zh-CN.md)

## Problem and scope

The transcript currently sends a two-line suggestion on click. Touch users cannot reliably inspect hidden text first. This change covers `FollowupSuggestions.tsx`, its local messages, the shared composer-fill eligibility helper across suggestion surfaces, line-break-safe composer insertion, collapsed-composer expansion wiring, and component/browser tests. It retains `useFollowupTranscriptTail` and the existing daemon, composer, host and single-suggestion contracts.

## Decisions

- The body fills an empty editor and focuses it. If text exists, explain that the draft was kept instead: even append-mode insertion can replace selected text. Only consume a successful fill. A shared `fillComposerSuggestion` helper owns the shell-mode/draft guards, expands a collapsed composer before writing and refocuses the editor on the next frame after expansion, while each surface keeps its own flow and message. Insert paths preserve attachments and inline tags and block only on existing text; replacement mode also refuses non-text input.
- Composer insertion normalizes CRLF/CR to LF before dispatching into CodeMirror, so the insertion and caret length agree with `Text.of` and interior line breaks do not throw.
- A separate Send control keeps `data-web-shell-followup-chip` and calls `selectFollowupChip` with the original text and acceptance callback. Never submit draft attachments. Guard repeated activation without permanently locking retries: a dispatch is not proof of admission.
- Suggestions may carry a short label and a full prompt. The body shows the label and fills the prompt into the composer; each row also keeps the preview/edit dialog for inspecting and sending an edited prompt without touching the draft.
- Dismiss calls `onCommitFollowup`. Folding and showing full text are reversible local group actions, reset for new content. The full-text toggle swaps its action label without a conflicting `aria-pressed`; `aria-controls` links the disclosure toggle to the always-mounted list region. Pointer focus guards keep composer focus, and focus returns to the editor only when focus was already inside the list.
- Callers that pass no editor reference, such as PR suggestion chips, keep the prior single-click selection contract.
- Use native buttons, semantic colors and local messages for all five languages.

## Acceptance and open questions

Component tests check disabled controls, focus return, retries, localized rendered strings, draft safety, expansion and the shared fill helper. Browser tests cover a live mock turn on desktop CodeMirror and touch textarea backends, narrow layout, 44px targets, full text, fill, draft retention, dismissal and exact send payload. No open protocol questions.
