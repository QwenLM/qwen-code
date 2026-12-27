# Web Shell Goal controls

[English](goals-control-center.md) | [简体中文](goals-control-center.zh-CN.md)

## Problem and scope

Creation order hides blocked work. Raw reasons and a generic Resume obscure renewed spending. The session strip competes with chat. Change only the live Goals UI, not history, polling or the protocol.

## Decisions

- G1: Filter GoalsDialog snapshots by workspace, objective/session and status. Count matching groups before status filtering. Put blocked and limited first by default. Keep partial failures visible.
- G2–G3: Lead cards with status and objective, expand long text, separate secondary controls and explain stops. Never infer a budget stop from prose.
- G4: Highlight 80% and 95% usage, not task completion. Confirm clear and renewed budget authorization against the displayed revision; ordinary resume remains direct.
- G7: Collapse GoalStatusStrip details on small and large screens; keep primary actions and access to stages.

## Acceptance

Exercise filters across refresh, missing data, restricted and paused goals, cancel/confirm, changed revisions and keyboard/mobile disclosure. No extra list calls per card. No open protocol questions.
