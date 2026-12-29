# Skill call evidence

[English](web-shell-skill-call-states.md) | [简体中文](web-shell-skill-call-states.zh-CN.md)

## Problem and scope

A completed Skill call is not evidence of task completion. The message has arguments, transport status and cancellation but no reliable distinction between new activation, reuse and command delegation. Do not infer it from prose, repeated names or generic tool kind.

## Decision

Use the same localized label in ToolGroup rows and single summaries. Prefer cancellation and failure, then accept nonempty query with no skill and no nonempty arguments. Otherwise keep Skill neutral. Preserve the compact card and document fallback. No protocol changes, extra prompts or requests.

## Acceptance and follow-up

Test malformed inputs, failure, cancellation and misleading display strings. Compare desktop and mobile replay with the parent. D can extend the label selection after skillActivation.kind (query, loaded, reused, command) reaches messages. Verify new activation as loaded, never task done, then test all four kinds through history and export.
