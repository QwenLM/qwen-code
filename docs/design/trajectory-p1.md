# Trajectory P1: readable records and overview

[English](trajectory-p1.md) | [简体中文](trajectory-p1.zh-CN.md)

## Problem and scope

Expanded turns repeat the user prompt. Tool titles can repeat their badge.
Empty metrics add noise. The waterfall uses the outer panel width even when
side details leave too little space for duration and first-token time.
P1 changes Web Shell presentation only. Statistics scope belongs to P2;
trend views and transcript changes are out of scope.

## Design

- In `TrajectoryPanel.tsx`, preview the prompt when the user row is hidden.
  Keep the user record, keys, search, detail selection and 34px virtual rows.
  Suppress redundant tool text without losing failure labels or distinct titles.
- In `TrajectoryPanel.module.css`, query the list width for the 760px waterfall
  threshold. Reserve space for timing at 11px or larger. Keep secondary values
  available without adding a dash to untimed records.
- In `TrajectoryOverview.tsx` and its CSS module, show the third lane only for
  plotted subagent spans. Keep the strip height stable to prevent scroll jumps.
  Give zoom buttons separate targets of at least 24px.

## Validation and acceptance

Component tests cover duplicate labels, missing timing and both lane states.
Chromium must show unclipped timing at 320px and at 960px with side details.
Check waterfall visibility before and after splitting, zoom, search, folding
and keyboard navigation. There are no open questions.
