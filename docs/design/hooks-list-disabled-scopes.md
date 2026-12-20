# Show which settings disable a hook

[English](hooks-list-disabled-scopes.md) | [简体中文](hooks-list-disabled-scopes.zh-CN.md)

## Problem

A workspace hook can be disabled by a user setting. The first column of `qwen hooks list` identifies the definition, while `disabled (hooks.disabled)` leaves the matching settings files unknown. Users need to know which settings to inspect before making edits.

## Proposal

In the human-readable listing, show a state such as `disabled (hooks.disabled in user, workspace)`. Keep the definition scope in its current position. In `commands/hooks/list.ts` and `common.ts` under `packages/cli/src`, use the same settings snapshot and the existing `scopesStillDisabling` lookup used by `enable`. Show each matching scope once, distinguishing `systemDefaults` from `system`. Only resolve sources for rows whose displayed reason is `hooks.disabled`.

## Boundaries and verification

As discussed in [#21575](https://github.com/QwenLM/qwen-code/issues/21575#issuecomment-7881215889), only the human-readable output of `qwen hooks list` changes. Global disable and workspace trust take precedence. Hook execution, settings writes, JSON, `hooks doctor` and interactive views remain unchanged. A workspace entry must never disable a user hook. Verify key and name matches, overlapping scopes, and unchanged output for unaffected rows in `list.test.ts` and isolated CLI runs.
