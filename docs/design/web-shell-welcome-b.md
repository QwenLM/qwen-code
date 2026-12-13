# Web Shell: task-first welcome composer

[English](web-shell-welcome-b.md) | [简体中文](web-shell-welcome-b.zh-CN.md)

## Problem and scope

The default new session repeats its invitation above the prompt. On a 390 px phone the empty editor takes about 196 px. Keep the brand and workspace visible. Leave existing sessions, Managed home and custom welcome headers unchanged.

## Design

App selects a brand-only WelcomeHeader and a localized task hint. Host overrides and processing text take priority. ChatEditor keeps the focus border but drops the decorative glow. On phones, show editing keys below the input during editing. Fit the existing controls between Add and Send when space permits. Keep separate rows for extra actions and small widths. Do not remount controls on focus or change submission logic.

## Tablet and control refinement

At medium touch widths the workspace name can shrink to one letter. Reuse one 44 px row below the toolbar. Show names and tail actions at rest. While editing, keep workspace and Git shortcuts alongside the editing keys. Do not stack another row. Soften the welcome focus border. Share the [conversation editor](chat-composer-p0.md) label contrast and round Send button with its 36 px face and 44 px touch target.

## Validation

Check light and dark themes on desktop and touch. At 390 px the ordinary idle surface should be at most 128 px tall. Verify 44 px targets, both labels, shortcut access, first-tap sending, long drafts and narrow fallback. Check that focus changes do not swallow taps. No open questions.
