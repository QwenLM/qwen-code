# Keep new session rows stable

[English](sidebar-creation-continuity.md) | [简体中文](sidebar-creation-continuity.zh-CN.md)

## Problem

The temporary voice layout shifts the title and changes row height when the daemon assigns an ID. A spinner flashes even for quick requests.

## Design

Use the shared `SessionRow` and `SessionTitle` for workspace creations. Render a non-interactive status with the same status and metadata slots. Apply the sidebar's compact or detailed layout, including touch sizing. Reserve the second line only when the new session will show secondary metadata such as a worktree label, without inventing data. Show the title immediately and delay only the spinner by 250 ms. Respect reduced motion. In `App.tsx`, tie the highlight to the current submission, not the newest row or its text. Navigation must not move focus back.

## Scope and acceptance

Keep the catalog lifecycle, voice behavior and polling unchanged. No insertion animation or new setting. Compare title position and height before and after allocation on desktop and touch. Verify fast creation, failure and navigation. No open design questions.
