# Web Shell S1: readable automatic recap

[English](web-shell-recap-s1.md) | [简体中文](web-shell-recap-s1.zh-CN.md)

## Problem and scope

`AutoRecapHint` truncates the recap to one line and relies on hover for the rest. Touch and keyboard users need a way to read and copy it without leaving the composer. Automatic recap remains opt-in. No trigger, settings, history, API, manual message rendering or Managed integration changes.

## Design

In `packages/web-shell/client/components/composer`, keep the nullable wrapper and its DOM marker. Extract `RecapCard` with plain text `recap`, `onDismiss` and optional `onRegenerate`. No store or transport: Managed can provide its own callbacks. Reset presentation on text replacement. Use a native disclosure button with a two-line preview and bounded scrolling when open. Keep actions separate so copying the original text via the shared clipboard helper never toggles disclosure or starts generation. Localize action names in all catalogs. `App.tsx` passes `runVisibleRecap` directly: only an explicit request replaces the hint with the usual local manual result.

## Acceptance and risks

Test null, replacement, clipboard success and failure, dismissal and manual delegation. Verify Enter, Space and touch, 44 px touch targets, long unbroken text, dark mode and enlarged text in a browser. Expansion must not cover the editor or push controls off screen. Automatic text never enters the transcript. No open questions.
