# Reusing integration type information and overlapping static checks

[English](2026-12-13-ci-static-checks.md) | [简体中文](2026-12-13-ci-static-checks.zh-CN.md)

## Motivation

In [one full run](https://github.com/QwenLM/qwen-code/actions/runs/49009344576/job/150745985053), desktop isolation, TUI dependency direction and the serve boundary took 4, 9 and 14 seconds in sequence. ShellCheck and yamllint took another 10 and 4 seconds. Those timings identify independent work that can overlap. Savings still need measurement on CI.

The first no-AK shard also checks the integration project on each revision. It emits no JavaScript or declarations, so it can reuse TypeScript's incremental state without restoring package outputs.

## Execution and cache scope

- Run the serve check alongside desktop followed by TUI. Run ShellCheck alongside yamllint after tool setup. Each group waits for both paths and fails on any error. ESLint, Prettier and the helper test pool retain their own steps to limit peak concurrency.
- Only shard 1 of a full same-repository pull request with a successful build uses the remote cache. The cache holds only `node_modules/.cache/ci-integration.tsbuildinfo`. Keys separate OS, PR number, dependency lockfile, root manifest and both TypeScript configurations (omitting `runner.arch` because the compiler metadata is architecture-independent and the self-hosted pool mixes x64 and ARM64 hosts). The head SHA distinguishes immutable entries. A matching prefix lets a newer revision reuse earlier metadata.
- Always run the typecheck with `--noEmit --incremental`, including on an exact hit. TypeScript checks changed inputs. A cache miss or service failure leaves the gate enabled. Forks and merge groups still run their applicable checks without this remote cache. Emitting package builds retain their clean-build rules.

In [a later static job](https://github.com/QwenLM/qwen-code/actions/runs/49014799786/job/150770485345), isolated home cleanup spent 67 seconds finding no leftover processes. The same scan also ran in a 105-second helper test. The scan now reads NUL-delimited environment and command-line records directly in Bash. It scans the environment once, giving the helper marker priority even when it follows a matching home. It still checks exact paths and descendants, excludes ancestors and checks the working directory if needed. Signal handling and removal are unchanged.

## Lint gate freshness

After the squash merge of [#20178](https://github.com/QwenLM/qwen-code/pull/20178), [an older run](https://github.com/QwenLM/qwen-code/actions/runs/49009065360/job/150745148005) flagged an identical core barrel allowlist as stale. For every gate file, an ancestry mismatch that is not already cleared by a file-specific semantic narrower now falls back to comparing recursive tree entries at the base change and PR head. Both must be regular files with matching mode (`100644` or `100755`) and the same blob SHA. A differing, missing, truncated or unreadable entry keeps the stale verdict.

## Verification and rollback

Exercise each parallel command failing alone and confirm every sibling finishes. Check a cold typecheck, an unchanged rerun and a type error introduced after the cache is populated. Confirm that only compiler metadata is written. Check equal and differing allowlist blobs and missing or nonregular entries. Compare subsequent CI timings with the serial baseline. If transfer costs exceed the savings, remove the cache step independently of the required typecheck.
