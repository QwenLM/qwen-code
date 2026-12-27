# Web Shell S1: readable automatic recap

[English](web-shell-recap-s1.md) | [简体中文](web-shell-recap-s1.zh-CN.md)

## Problem and scope

`AutoRecapHint` truncates the recap to one line and relies on hover for the rest. Touch and keyboard users need a way to read and copy it without leaving the composer. Automatic recap remains opt-in. No trigger, setting value, history, API or manual message rendering changes. The shared wrapper also presents Managed automatic recaps as the same expandable/copy/dismiss card (without Regenerate unless the caller supplies it); Managed trigger and storage behavior are unchanged. Setting description copy is updated to describe the two-line expandable card.

## Design

In `packages/web-shell/client/components/composer`, keep the nullable wrapper and its DOM marker. Extract `RecapCard` with plain text `recap`, `onDismiss`, optional `onRegenerate` and `regenerateDisabled`. No store or transport: Managed can provide its own callbacks. Reset presentation (expanded state, copy feedback and scroll position) on text replacement without remounting the card. Use a native disclosure button with a two-line preview; when open, bound the body by the visual viewport with a two-line minimum readable floor while reserving header and composer space, and allow scrolling by pointer, touch or Arrow/Page/Home/End keys. Keep live regions outside the button for the recap text and copy result. Keep actions separate so copying the original text via the shared clipboard helper never toggles disclosure or starts generation; repeated copies restart the feedback window and stale results are ignored. Localize action names in all catalogs. `App.tsx` passes `runVisibleRecap` and disables regeneration while the composer is disabled or session writes are blocked: only an explicit request replaces the hint with the usual local manual result.

## Acceptance and risks

Test null, replacement (including scroll reset and ignoring an in-flight copy), clipboard success/failure and repeated-copy timing, dismissal, disabled regeneration, keyboard scrolling and manual delegation. Verify Enter, Space and touch, 44 px touch targets, long unbroken text, dark mode and enlarged text in a browser. Expansion must not cover the editor or push controls off screen, including when the visual viewport shrinks; when the visible height is too short for both, the two-line floor takes precedence over the reserved-space bound. Automatic text never enters the transcript. No open questions.
