# Dismissing Web Shell follow-up suggestions

[English](web-shell-followup-dismissal.md) | [简体中文](web-shell-followup-dismissal.zh-CN.md)

## Problem

A single close button beside the first suggestion clears the whole group. Users cannot discard one option while keeping the others.

## Behavior and scope

Give each model suggestion a trailing close button and place a separate group action at the upper end of the list. Reveal actions on hover or keyboard focus. Keep touch controls visible and preserve the compact collapsed row. Use one action when only one suggestion remains.

Update the current turn's cached suggestions before deriving the inline completion. This keeps dismissed text out of both the list and the editor when the draft changes. Dismissing the last option uses the existing group dismissal path. Curated prompts and the daemon protocol stay unchanged.

## Verification

Check desktop and touch in Web Shell. Removing an option preserves the remaining order, draft and applicable inline completion. Group dismissal clears all options. Neither action submits a prompt. A new turn can suggest the same text again.
