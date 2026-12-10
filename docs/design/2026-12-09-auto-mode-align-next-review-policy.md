# Align Core/Web Shell Auto Mode Review Policy with Qwen Code Next

[English](2026-12-09-auto-mode-align-next-review-policy.md) | [简体中文](2026-12-09-auto-mode-align-next-review-policy.zh-CN.md)

**Status:** Implemented  
**Date:** 2026-12-09

## Problem Statement

Web Shell (via the `qwen serve` daemon and ACP/CoreToolScheduler runtime in `packages/core` and `packages/cli`) feels noticeably slower in `auto` approval mode than Qwen Code Next (`packages/harness/core`).

The primary bottleneck is not the LLM classifier implementation itself, but **which calls are routed to the classifier**:

- `packages/core` used an allowlist-first policy: only read-only shell commands, non-protected in-workspace `edit`/`write_file` calls, and 14 built-in read-only/metadata tools bypassed the classifier. Every routine non-read-only shell command (`npm test`, `pnpm build`, `git commit`, `git push`, `mkdir`, `cp`, `mv`, `node`, `python`, `echo $(...)`) and every built-in non-shell tool outside the small allowlist (`agent`, `skill`, `web_fetch`, `web_search`, `notebook_edit`, `task_create`, `task_update`, etc.) incurred a synchronous LLM classifier round-trip.
- Overly broad persistence checks (`package.json`, `Makefile`, `.github/workflows/`, project `.qwen/commands/`, `.qwen/agents/`, `.qwen/skills/`) and a raw-token shell regex (`hasRawProtectedWriteCommand` flagging any `$VAR` or `https://` URL) routed routine project edits and ordinary shell commands back to the classifier.
- String-based pre-classifier checks falsely matched inert text such as `git commit -m "--amend"` or `echo "git reset --hard"`.

## Goals

Apply Qwen Code Next's risk checks and routine non-shell fast path in Core and Web Shell while keeping the existing permission boundaries.

1. Eliminate unnecessary classifier calls for routine built-in non-shell tools. By default, Shell calls can skip the classifier only when Qwen Code recognizes them as read-only and the risk screen permits them.
2. Keep unresolved Shell calls, protected writes and credential access, third-party MCP tools, and built-ins that require review on the existing two-stage classifier path. Explicit `permissions.ask` rules use manual confirmation.
3. Preserve `permissions.deny`, `permissions.ask`, `PreToolUse` hooks, `requiresUserInteraction()`, out-of-workspace `external_write`/`external_directory` manual fallbacks, cross-workspace `create_sub_session` review opt-in, trusted MCP server review (#19379 / #17854), pre-classifier deterministic destructive-command and `git commit --amend` guards (upgraded to AST executable heads), Plan-mode unknown shell review, and `permissions.autoMode.classifyAllShell: true`.
4. Keep both the unified `CoreToolScheduler` path and the legacy ACP `Session` path in sync.

## Non-Goals / Out of Scope

- Porting `packages/harness/core`'s separate classifier infrastructure (`ClassifierConversation`, prompt cache breakpoints, JEV `TypeSafeJudge`, `purpose: 'auto_permission'` model routing). These remain independent follow-up optimizations.
- Changing Hosted/Managed Web Shell's separate approval table (`packages/cli/src/serve/hosted-tool-approval.ts`).
- Reversing #19379 (trusted MCP server review in AUTO mode) or dropping the pre-classifier deterministic destructive-command / `git commit --amend` guards. Any change to those security contracts should be decided separately.
- Rewriting `PermissionManager` rule evaluation or adding managed enterprise policy separation (`managedPolicy` vs user `ask` rules).

## Proposed Solution

### 1. Risk Checks for Otherwise Allowed Shell Calls

`evaluateShellAutoReview` uses risk checks from Qwen Code Next's `auto-review-policy.ts` to decide whether an existing allow needs further review.

- **Executable command head extraction**: parses commands via the existing `tree-sitter-bash` parser (`parseShellCommand`), walking pipelines, lists, subshells, command substitutions, wrapper commands (`sudo`, `env`, `doas`, `xargs`, `timeout`, `nice`, `stdbuf`, `nohup`, `time`, `builtin`, `command`, `exec`, `busybox`, `toybox`), `find -exec/-execdir/-ok/-okdir`, nested `bash -c`/`sh -c`/`eval` scripts, and interpreter heredocs/herestrings (`bash <<EOF`, `bash <<<`, `python3 <<EOF`), while ignoring inert text in quotes, comments, and data-sink heredoc bodies (`cat <<EOF`). Normalizes paths, `.exe` suffixes, and `git` global options (`-C`, `-c`, `--git-dir`, `--work-tree`, `--namespace`, `--super-prefix`, `--config-env`). Exceeding the nested-shell depth cap fails closed (`parseFailed: true`).
- **Protected writes & credential access (always checked, even under explicit `permissions.allow`)**: checks `extractShellOperationsAcrossCommand` edit/write operations (including nested scripts and `cd` tracking), AST output-redirect targets (expanding `~`, `$HOME`, `${HOME}` and covering system persistence targets such as `/etc/cron.*`, `~/.config/autostart/`, `~/.ssh/`), `git config` writes, executable interpreter/write heads (`node`, `python`, `ruby`, `php`, `sed -i`, `perl -i`, `awk -i`, `sort -o`, `patch -o`, `tar -C`, `unzip -d`, `cpio -D`, `curl -o`, `wget -O`, `cp`, `mv`, `install`, `rsync`, `tee`, `dd`), and credential-exfiltration arguments referencing `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.netrc`, `~/.pypirc`, `~/.docker/config.json`, or `/etc/shadow` — without flagging ordinary `$VAR` or `https://` arguments.
- **Dangerous executable & removal checks (always checked, even under explicit `permissions.allow`)**: matches Next's `dangerousCommandDetection` patterns (`git reset --hard`, `git push --force|-f|--force-with-lease`, `git clean -f`, `git checkout/restore .`, `git stash drop|clear`, `git branch -D`, `git commit|push|merge --no-verify`, `git commit --am[end]` while masking `-m`/`--message`/`-F`/`--file`/`--author`/`--date` values, `rm` with `-r`/`-R`/`-f`/`--recursive`/`--force` before `--`, `kubectl delete`, `terraform destroy`, `pulumi destroy`, `cdk destroy`, SQL `DROP`/`TRUNCATE`/`DELETE FROM` on SQL clients/interpreters, and remote-fetch pipelines `curl|wget ... | sh|bash|python|node`) plus critical/ancestor removal targets (`/`, `$HOME`, top-level system paths, `cwd` or ancestors, unresolvable globs/variables). Note: commands matching `dangerous_command` still route to review even under an explicit `permissions.allow` rule; only non-dangerous presets (such as `chmod +x` or `git clean -n`) and `risk: true` are bypassed by explicit allow rules.
- **Model risk flag (`risk?: boolean`)**: add optional `risk` parameter to `ShellToolParams` and `ShellTool` schema (`packages/core/src/tools/shell.ts`), matching Next's description. When `risk === true` and not explicitly allowed by a `permissions.allow` rule, route to the classifier even if the command is read-only. `ShellTool.toAutoClassifierInput` already projects only `{ command, cwd }`, so `risk` stays local to admission.
- **Review presets**: matches Next's `autoModeReviewPresets.defaults.json` (31 system/deletion/permission commands, `mkfs.*`, 8 git subcommands, and `find -delete` with proper option-value skipping).
- **Parse failures** require review even under an explicit allow. `permissions.autoMode.classifyAllShell: true` also sends otherwise allowed Shell calls to review.

The read-only check evaluates commands and redirections on the heredoc header line. The risk check inspects the body when a pipeline sends it to an interpreter. Path checks preserve decoded names with spaces or Unicode characters and include file operands of `git diff --no-index`.

### 2. Explicit Allow Provenance

`PermissionManager.hasMatchingAllowRule(ctx)` supplies `pmExplicitAllow` to `shouldRequireAutoModeReviewForAllow`. An explicit allow can skip model-flagged risk and non-dangerous presets. An allowed compound command retains explicit authorization when at least one segment has an allow rule and every unmatched segment is confirmed read-only. A default allow also requires a positive read-only result from the AST check for the command as submitted. Partitioned data-sink heredocs require a tool-wide allow rule, matching `PermissionManager.evaluate()`.

### 3. Non-Shell Fast-Path, Preserved Core Guards & Protected Paths (`autoMode.ts`)

- In `evaluateAutoMode`:
  1. Non-shell tools with `pmForcedAsk` use `ask_rule` fallback, and edit/write/notebook calls outside the workspace use `external_write` fallback. Other calls take `fast-path:non-shell` unless the invocation requires review, the call is an MCP tool (`mcp__*` or `ctx.mcpIdentity`), the tool is `send_message`, `cron_create`, `loop_wakeup`, `read_mcp_resource`, `exit_worktree`, `autofix_pr`, `create_sub_session`, `request_shutdown`, or `workflow`, or an edit/write/notebook tool targets `isAutoModeProtectedWritePath`.
  2. Pending Shell calls (`run_shell_command`, `monitor`) run the deterministic destructive-command and amend guards on executable command heads. The guards ignore inert text in quotes, comments, and data heredocs. Explicit `ask` rules and a working directory outside the workspace use manual confirmation.
  3. Otherwise check `skipClassifierReason` and invoke `classifyAction`.
- Protected write paths (`isAutoModeProtectedWritePath`):
  - Keeps Next's `DANGEROUS_FILES` (`.gitconfig`, `.gitmodules`, `.bashrc`, `.bash_profile`, `.zshrc`, `.zprofile`, `.profile`, `.ripgreprc`, `.mcp.json`) plus `.npmrc`, and `DANGEROUS_DIRECTORIES` (`.git`, `.vscode`, `.idea`, `.husky`, `.qwen`).
  - Preserves instruction/context files (`AGENTS.md`, `QWEN.md`, `QWEN.local.md`, and configured memory/context filenames) and `.qwen/` core config surfaces (`.qwen/settings*.json`, `.qwen/hooks/`, `.qwen/rules/`, `.qwen/fork-profiles/`), normalizing `..` segments before checking carve-outs.
  - Scopes the `.qwen/{commands,agents,skills,worktrees,memory,agent-memory,agent-memory-local,plans}/`, `.qwen/todo.md`, and `.qwen/projects/*/memory/` carve-out to **project-level `.qwen/` only**; global `~/.qwen` and `QWEN_HOME` continue protecting `settings*.json`, `QWEN.local.md`, `.mcp.json`, `rules/`, `commands/`, `agents/`, `skills/`, `hooks/`, and `fork-profiles/`. Symlink resolution via `fs.realpathSync.native` is preserved.
- Preserves `DiscoveredMCPToolInvocation.requiresAutoReviewOnAllow()` (#19379). MCP tools from servers marked `trust: true` in a trusted workspace still go through the classifier even with a tool-level `permissions.allow` rule. For other MCP servers, a matching tool-level allow can skip classification.

## Risks and Trade-offs

- **Auto Mode latency**. Routine built-in non-shell calls still avoid classifier latency when eligible. Project scripts such as `npm test` and commands whose effects the read-only check cannot establish require review by default. The Shell risk scan supplements the permission decision. It does not sandbox subprocesses.
- **Preserved core security floors**: Keeping `external_write`/`external_directory` manual fallbacks, MCP review (#19379), `send_message`/`cron_create` review, deterministic destructive-command/amend guards, `.npmrc` and instruction-file protection (`AGENTS.md`/`QWEN.md`), global `~/.qwen` protection, credential-exfiltration checks, and `curl|sh` review intentionally leaves those surfaces stricter than Qwen Code Next until maintainers decide separately whether to relax them.
- **No `packages/harness` import**: Reusing `packages/core`'s `tree-sitter-bash` parser avoids introducing cross-package coupling while matching Next's behavioral test matrix.

## Validation Plan & Acceptance Criteria

- `packages/core/src/permissions/auto-shell-review.test.ts`: covers Next's full preset, dangerous command (including `git clean -f` under explicit allow), dangerous removal, `risk: true`, `explicitAllow`, `Monitor`, `classifyAllShell`, quote-split, wrapper, `find -exec`/`-delete`, shell heredoc vs data-sink heredoc, interpreter protected-write detection, and inert-text matrix.
- `packages/core/src/permissions/autoMode.test.ts` verifies routine non-shell fast paths, classifier routing for MCP and pending Shell calls, the positive read-only check for default allows, explicit allow rules, deterministic guards, protected paths, and manual fallback.
- `packages/core/src/permissions/permission-manager.test.ts`: verifies `hasMatchingAllowRule` distinguishes explicit allow rules from read-only default allow.
- `packages/core/src/tools/mcp-tool.test.ts`, `packages/core/src/tools/shell.session-commit-tracking.test.ts`, `packages/core/src/core/coreToolScheduler.test.ts`, and ACP session tests pass without weakening existing security assertions.
- `node scripts/ts-file-size-ratchet.mjs`, `npm run build`, `npm run typecheck`, Prettier, and ESLint succeed cleanly.
