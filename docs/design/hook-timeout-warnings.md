# Startup warnings for command hook timeouts

[English](hook-timeout-warnings.md) | [简体中文](hook-timeout-warnings.zh-CN.md)

## Problem

Command hooks accept seconds. For compatibility, `timeout: 10000` still means 10 seconds. Users currently have to run the hook with debug logging enabled to discover the legacy value. [#11675](https://github.com/QwenLM/qwen-code/issues/11675) asks for a migration hint at startup.

## Decision

Collect warnings in `packages/settings/src/config/settings.ts` alongside the existing settings diagnostics. Inspect each loaded user, workspace, system and system-defaults file separately so each hint points to the exact setting to edit. Keep the existing key diagnostics limited to their current scopes.

- Read each file after environment substitution, as the hook runner does. Skip malformed argument lists and blank exec-form executables. Leave the file and any placeholders intact.
- Use the command runner's timeout description. Suggest dividing milliseconds by 1000 only when the resulting seconds are below the legacy threshold. At `1000000` ms and above, the new value would itself be read as milliseconds.
- Give the file path and zero-based position, for example `hooks.PreToolUse[0].hooks[1].timeout`. Only known event names, indices and parsed numbers appear alongside the sanitized path. Never echo a hook name, command or matcher. Startup diagnostics go directly to the terminal.
- Write each warning to stderr once across the early settings check, startup and late initialization. The parent reports migrations before a relaunch. The final process prints repeatable settings diagnostics and keeps the full set available to the terminal UI. This includes early exits for extension listing, piped interactive input and sandbox authentication errors. Before launching Docker or Podman, the host also reports hook timeouts in its system and system-defaults files because the container cannot read them.
- Describe what the value would mean if the hook ran. Startup cannot infer whether a hook will run from settings alone. Trust, safe mode and policy can all prevent execution.

## Scope and verification

Keep execution, trust, file contents and debug logging unchanged. Check the user guide in `docs/users/features/hooks.md` against the warning. Load real files at all four scopes, including managed settings in an untrusted folder. Verify environment placeholders, invalid arguments, Unicode line and paragraph separators, numeric strings, fractional seconds, both boundaries, named HTTP hooks, malformed entries and control characters. Compare stderr before and after with `qwen --list-extensions` in an isolated workspace. No model request or hook execution is needed.
