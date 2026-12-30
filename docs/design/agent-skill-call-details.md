# Recorded skill requests in Agent details

[English](agent-skill-call-details.md) | [简体中文](agent-skill-call-details.zh-CN.md)

## Problem and scope

The Agent detail panel reports task status and tool metrics, but not which skills the Agent requested. [Direct call evidence](agent-invoked-skills.md) proves neither activation nor task ownership. A historical summary retains at most 32 pairs and may be absent.

## Design

In `SubagentDetail.tsx`, pass only the panel's session-scoped `rootTool` to `agentSkillCalls`. Show distinct names in first-seen order under a localized recorded-request label, separate from status. Omit the row when empty. Do not infer from neighbors, count calls, display IDs or arguments, or cache across parents. Bound the row height and wrap long names for touch screens.

Keep this in the interactive panel, outside the static renderer. No new requests, polling, model calls, changes to recording, metrics or serialization. No open protocol questions.

## Acceptance

Exercise concurrent parents with reused child IDs, duplicate names, failed requests, legacy records and bounded summary replay. Verify desktop and touch Chromium, keyboard access to overflow, no detail in static HTML and the existing document budget.
