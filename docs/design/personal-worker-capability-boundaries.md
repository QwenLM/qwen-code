# C1: Personal Worker capability boundary tests

[English](personal-worker-capability-boundaries.md) | [简体中文](personal-worker-capability-boundaries.zh-CN.md)

## Scope

This is a test-only baseline. Worker registration describes services for the control plane, not the tool list for a model. The execution guard in #23657 does not activate the [proposed grep capability](external-workspace-grep-search.md). These tests do not connect the gateway or Java control plane.

## Acceptance criteria

- Inspect `hello` and `heartbeat` from a real agent on loopback. Both modes advertise `files/1`, `files/list-dir/1` and `workspace/git/1`. Only `allowShell` adds `fg-shell/1` and `terminal/1`. Check the no-Shell poll body too. With the ripgrep probe pinned to unavailable, neither mode may advertise `files/grep/1`. The only optional addition is the loopback preview service `workspace/files/1` proposed in #23633, and only if declared before startup. Frames must match that declaration. Non-loopback HTTP must omit preview even before connecting. The current agent has no startup probe; the mock fixes the input for a future probe, not evidence of activation.
- Capture model declarations on creation, during `auto-edit` and after reconnect with the pinned definition and no skills. External files offers `read_file`, `write_file`, `edit` and `glob`. External Shell adds only foreground `run_shell_command`, not a terminal or Git tool. Keep local profile expectations separate.
- On both external `/1` and local files and Shell `/4` profiles, verify that `glob` is present but `grep_search` is absent. A model call with a valid pattern must fail before Broker acquisition, preparation or execution. Revisit these negative cases when capability negotiation ships.
