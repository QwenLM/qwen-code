# Parallel PreToolUse for tool batches

[English](parallel-pre-tool-use.md) | [简体中文](parallel-pre-tool-use.zh-CN.md)

The shared tool scheduler waits for each `PreToolUse` hook during batch preparation. When the model requests several reads together, hook latency adds up even though the tools can run concurrently.

Group adjacent calls after resolving aliases and bridge targets. Calls qualify when the existing scheduler can run them concurrently regardless of their arguments. Shell, writes, Skill, and calls with unresolved tool identity retain serial hook preparation. Each qualifying call passes the existing tool identity and availability checks before the group's hooks start.

Dispatch the group's hooks concurrently, bounded by `QWEN_CODE_MAX_TOOL_CONCURRENCY` (default 10). Each call fires one event with its own ID. `sequential: true` orders the hooks within one event. Apply the results in request order before input validation and permission checks. The existing execution partition still uses final arguments and keeps the session hook registration check at launch. Cancellation prevents new hook dispatch and drains hooks already started through the existing abort signal.

Verify that six read calls whose hooks each wait 250 ms all start their hooks before the first finishes. Compare the interval between the first and second model requests against the PR parent, with one-call and hook-disabled controls. Cover order, cancellation, the concurrency limit, and existing hook decisions.
