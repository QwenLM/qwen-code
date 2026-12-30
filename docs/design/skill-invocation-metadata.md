# Skill invocation metadata

[English](skill-invocation-metadata.md) | [简体中文](skill-invocation-metadata.zh-CN.md)

## Problem and scope

A slash spelling does not identify a skill. Commands can shadow each other and the workspace may change before replay. A terminal also records both a command invocation and the expanded user turn. Preserve one visible input and its identity without changing model traffic, tool results or message renderers.

## Design

- CLI dispatchers tag successful skill expansions from the selected command. `skillActivation.trigger` is `manual`; `source` is `bundled`, `project`, `user` or `extension` only when known. A stack shares a prompt and does not claim one source for multiple skills.
- Core user recording keeps the projection on the existing user turn with its `promptId`. Ink and OpenTUI update the echoed item. On replay only a recorded skill turn with the same prompt ID replaces the unsent invocation and becomes rewindable. The invocation, command result and turn form one deletion group, subject to the normal compression and file history checks. An interrupted invocation stays visible and independently deletable. Portable sessions retain the validated attribution. Headless uses the submitted text. Do not copy arguments, paths or instructions into metadata.
- ACP Session records the resolved input once, preserving pre-action recording for session rotation. Return metadata on the prompt response, not a second user chunk. The bridge restores it from the recorded payload, preferring the daemon prompt ID.
- A `skill` tool request with a nonblank `skill` and no `query` identifies an invocation. For a deferred `tool_call` targeting `skill`, apply the same rule to its `arguments` without unwrapping nested calls. CLI tool projections and ACP start updates use `auto` with the existing call ID and input. The tag records invocation regardless of success. Source is unknown until the separate tool-result integration.

## Risks and acceptance

Check blocked and shadowed commands, repeated inputs, malformed and legacy records, live/replay ID parity and unchanged request counts with an isolated provider. Never infer source from the current registry. No new prompts, extra rows or migration. Per-skill stack details and tool warnings remain outside this change; no open protocol decisions.
