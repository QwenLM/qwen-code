# Skill call evidence

[English](web-shell-skill-call-states.md) | [简体中文](web-shell-skill-call-states.zh-CN.md)

## Problem and scope

A completed Skill call is not evidence of task completion. The message has arguments, transport status and cancellation but no reliable distinction between new activation, reuse and command delegation. Do not infer it from prose, repeated names or generic tool kind.

## Decision

Use the same localized label in ToolGroup rows and single summaries. Prefer cancellation and failure, then accept nonempty query with no skill and no nonempty arguments. Otherwise keep Skill neutral. Preserve the compact card. In document mode, retain only a local query marker when structured input confirms query mode and matches the sole Query preview row. Portable HTML carries this as a non-sensitive `skillQuery` marker and redacts the Query preview value instead of serializing the query text. Preview rows alone are ambiguous (pattern and search use the same label). Minimized shares without this evidence stay neutral. Never copy query text into the projected arguments. No protocol changes, extra prompts or requests.

## Acceptance and follow-up

Test malformed inputs, failure, cancellation and misleading display strings. Compare desktop and mobile replay with the `stack/skills/card` parent branch. For `skill`, both live ACP result paths and record replay mark cancellation with the existing `_meta.wasCancelled` flag on the failed frame. Only a true flag distinguishes cancellation from failure; never infer it from output. Other tools keep their existing behavior. A follow-up can extend the label selection after skillActivation.kind (query, loaded, reused, command) reaches messages. Verify new activation as loaded, never task done, then test all four kinds through history and export.
