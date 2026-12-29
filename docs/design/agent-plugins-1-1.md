# Agent Plugins 1.1.0 draft support

[English](agent-plugins-1-1.md) | [简体中文](agent-plugins-1-1.zh-CN.md)

## Problem and scope

The local extension loader recognizes only 1.0.0. Authors targeting the [1.1.0 working draft](https://github.com/agentplugins/agent-plugins-spec/blob/01193ad39587f071ecb811f0b472c8a22c0fb840/spec/1.1.0.md) cannot ship portable hooks to Qwen Code. A plugin can also ship native hooks for other clients. Loading those files automatically would change the behavior of installed 1.0.0 packages.

## Design

- In `extension/agent-plugins-v1`, select the format by the exact manifest schema. Keep the package version independent. Accept the draft metadata and require the matching schema for each component. Only 1.1.0 discovers root `hooks.json`. Isolate invalid components, events and handlers so siblings still work.
- Register each handler through `extensionManager.ts` as an extension command. Use the hook registry, lifecycle, cancellation, output limits and disable controls. Run direct argv in the resolved plugin directory, check executable containment at launch, and expand plugin variables once in arguments. Create the same persistent data directory used by stdio MCP.
- In the hook event handler and runner, send only draft fields. Keep the original prompt isolated across handlers. Check user submissions in the terminal's subagent tabs before delivery and leave internal delegation alone. Apply native tool input replacements before portable checks. Use native tool inputs and results without inferring optional tool profiles from names. Map completed failures to `PostToolUse` and omit interrupted calls.
- Translate valid context, denial and continuation results into existing aggregation and turn handling. A failed process or invalid output contributes no decision. A portable allow is limited to the current call's discretionary prompt in the scheduler and ACP. Preserve explicit policy, required interaction, other denials and native hook semantics.

## Boundaries and risks

The draft may change. Pin the accepted schema and revisit the contract on publication. Keep the managed server's independent package and execution protocol unchanged. This change does not load client-specific hook directories, convert installed plugins, display icons or implement optional tool profiles. Hooks execute local code, so the existing extension trust and consent boundary matters.

## Verification and acceptance

Test both versions, mismatched schemas, escaping paths, duplicate handlers, literal arguments, disabled extensions, invalid output and nonzero exits. Use a headless CLI with a local model fixture to observe one root `SessionStart`, `UserPromptSubmit` context and denial, matched `PreToolUse` and `PostToolUse` identifiers, and a bounded `Stop` continuation. A denied prompt must stay out of model input. An explicit permission rule must win over a portable grant. Legacy packages must never execute these hooks.
