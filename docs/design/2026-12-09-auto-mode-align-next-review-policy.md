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

Align the `packages/core` / Web Shell `auto` review-gating layer with Qwen Code Next's `risk_blacklist_v1` policy while keeping core's established security boundaries intact:

1. Eliminate unnecessary classifier calls for routine built-in non-shell tools (`non_shell` fast-path) and unmatched shell commands (`shell-no-match` fast-path).
2. Keep high-risk shell commands (including remote-pipe execution such as `curl | sh` and credential exfiltration from `~/.ssh`/`~/.aws`/`~/.gnupg`), protected-path writes, third-party MCP tools, `send_message`/`cron_create`, explicit `permissions.ask` rules, and model-flagged `risk: true` shell calls gated through the existing two-stage LLM classifier.
3. Preserve `permissions.deny`, `permissions.ask`, `PreToolUse` hooks, `requiresUserInteraction()`, out-of-workspace `external_write`/`external_directory` manual fallbacks, cross-workspace `create_sub_session` review opt-in, trusted MCP server review (#19379 / #17854), pre-classifier deterministic destructive-command and `git commit --amend` guards (upgraded to AST executable heads), Plan-mode unknown shell review, and `permissions.autoMode.classifyAllShell: true`.
4. Keep both the unified `CoreToolScheduler` path and the legacy ACP `Session` path in sync.

## Non-Goals / Out of Scope

- Porting `packages/harness/core`'s separate classifier infrastructure (`ClassifierConversation`, prompt cache breakpoints, JEV `TypeSafeJudge`, `purpose: 'auto_permission'` model routing). These remain independent follow-up optimizations.
- Changing Hosted/Managed Web Shell's separate approval table (`packages/cli/src/serve/hosted-tool-approval.ts`).
- Reversing #19379 (trusted MCP server review in AUTO mode) or dropping the pre-classifier deterministic destructive-command / `git commit --amend` guards. Any change to those security contracts should be decided separately.
- Rewriting `PermissionManager` rule evaluation or adding managed enterprise policy separation (`managedPolicy` vs user `ask` rules).

## Proposed Solution

### 1. Shell Risk-Blacklist Screening (`auto-shell-review.ts`)

Introduce `evaluateShellAutoReview` in `packages/core/src/permissions/auto-shell-review.ts`, matching Qwen Code Next's `auto-review-policy.ts`:

- **Executable command head extraction**: parses commands via the existing `tree-sitter-bash` parser (`parseShellCommand`), walking pipelines, lists, subshells, command substitutions, wrapper commands (`sudo`, `env`, `doas`, `xargs`, `timeout`, `nice`, `stdbuf`, `nohup`, `time`, `builtin`, `command`, `exec`, `busybox`, `toybox`), `find -exec/-execdir/-ok/-okdir`, nested `bash -c`/`sh -c`/`eval` scripts, and interpreter heredocs/herestrings (`bash <<EOF`, `bash <<<`, `python3 <<EOF`), while ignoring inert text in quotes, comments, and data-sink heredoc bodies (`cat <<EOF`). Normalizes paths, `.exe` suffixes, and `git` global options (`-C`, `-c`, `--git-dir`, `--work-tree`, `--namespace`, `--super-prefix`, `--config-env`). Exceeding the nested-shell depth cap fails closed (`parseFailed: true`).
- **Protected writes & credential access (always checked, even under explicit `permissions.allow`)**: checks `extractShellOperationsAcrossCommand` edit/write operations (including nested scripts and `cd` tracking), AST output-redirect targets (expanding `~`, `$HOME`, `${HOME}` and covering system persistence targets such as `/etc/cron.*`, `~/.config/autostart/`, `~/.ssh/`), `git config` writes, executable interpreter/write heads (`node`, `python`, `ruby`, `php`, `sed -i`, `perl -i`, `awk -i`, `sort -o`, `patch -o`, `tar -C`, `unzip -d`, `cpio -D`, `curl -o`, `wget -O`, `cp`, `mv`, `install`, `rsync`, `tee`, `dd`), and credential-exfiltration arguments referencing `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.netrc`, `~/.pypirc`, `~/.docker/config.json`, or `/etc/shadow` — without flagging ordinary `$VAR` or `https://` arguments.
- **Dangerous executable & removal checks (always checked, even under explicit `permissions.allow`)**: matches Next's `dangerousCommandDetection` patterns (`git reset --hard`, `git push --force|-f|--force-with-lease`, `git clean -f`, `git checkout/restore .`, `git stash drop|clear`, `git branch -D`, `git commit|push|merge --no-verify`, `git commit --am[end]` while masking `-m`/`--message`/`-F`/`--file`/`--author`/`--date` values, `rm` with `-r`/`-R`/`-f`/`--recursive`/`--force` before `--`, `kubectl delete`, `terraform destroy`, `pulumi destroy`, `cdk destroy`, SQL `DROP`/`TRUNCATE`/`DELETE FROM` on SQL clients/interpreters, and remote-fetch pipelines `curl|wget ... | sh|bash|python|node`) plus critical/ancestor removal targets (`/`, `$HOME`, top-level system paths, `cwd` or ancestors, unresolvable globs/variables). Note: commands matching `dangerous_command` still route to review even under an explicit `permissions.allow` rule; only non-dangerous presets (such as `chmod +x` or `git clean -n`) and `risk: true` are bypassed by explicit allow rules.
- **Model risk flag (`risk?: boolean`)**: add optional `risk` parameter to `ShellToolParams` and `ShellTool` schema (`packages/core/src/tools/shell.ts`), matching Next's description. When `risk === true` and not explicitly allowed by a `permissions.allow` rule, route to the classifier even if the command is read-only. `ShellTool.toAutoClassifierInput` already projects only `{ command, cwd }`, so `risk` stays local to admission.
- **Review presets**: matches Next's `autoModeReviewPresets.defaults.json` (31 system/deletion/permission commands, `mkfs.*`, 8 git subcommands, and `find -delete` with proper option-value skipping).
- **Fail-closed on parse errors** when `!explicitAllow`, and honor `permissions.autoMode.classifyAllShell: true`.

### 2. Explicit Allow Provenance

Add `PermissionManager.hasMatchingAllowRule(ctx)` and surface `pmExplicitAllow?: boolean` on `PermissionEvalResult` and `PermissionFlowResult` so `shouldRequireAutoModeReviewForAllow` and `evaluateAutoMode` distinguish an explicit user `permissions.allow` rule (which bypasses `risk: true` and non-dangerous presets, matching Next's `explicitAllow`) from a default read-only shell allow (which still honors `risk: true`, presets, and `classifyAllShell`). Partitioned data-sink heredocs conservatively require a tool-wide allow rule, matching `PermissionManager.evaluate()`.

### 3. Non-Shell Fast-Path, Preserved Core Guards & Protected Paths (`autoMode.ts`)

- In `evaluateAutoMode`:
  1. Non-shell tools → if `pmForcedAsk`, return `{ via: 'fallback', reason: 'ask_rule' }`; if an edit/write/notebook tool targets outside the workspace, return `{ via: 'fallback', reason: 'external_write' }`. Otherwise auto-allow via `{ via: 'fast-path:non-shell' }` unless `forceReview` (`invocation.requiresAutoReviewOnAllow?.() === true`), the call is an MCP tool (`mcp__*` or `ctx.mcpIdentity`), the tool is `send_message`, `cron_create`, `loop_wakeup`, `read_mcp_resource`, or `exit_worktree`, or an edit/write/notebook tool targets `isAutoModeProtectedWritePath`.
  2. Shell-like tools (`run_shell_command`, `monitor`) → parse executable command heads once and run the preserved deterministic pre-classifier guards (`isDestructiveCommand` → `blocked:destructive-command` with `requiresHumanDecision: true` escalation at cap; executable `git commit --amend` → human-only `safety_check` fallback), failing closed on parse errors while ignoring inert text in quotes/comments/heredocs. Then honor `pmForcedAsk` (`ask_rule`) and out-of-workspace `cwd` (`external_directory`), and unless `forceReview` is set (such as `requiresAutoReviewOnAllow()` or unknown Plan-mode shell commands routed to AUTO), run `evaluateShellAutoReview` (reusing the parsed heads); if `!review.shouldReview`, return `{ via: 'fast-path:shell-no-match' }`.
  3. Otherwise check `skipClassifierReason` and invoke `classifyAction`.
- Protected write paths (`isAutoModeProtectedWritePath`):
  - Keeps Next's `DANGEROUS_FILES` (`.gitconfig`, `.gitmodules`, `.bashrc`, `.bash_profile`, `.zshrc`, `.zprofile`, `.profile`, `.ripgreprc`, `.mcp.json`) plus `.npmrc`, and `DANGEROUS_DIRECTORIES` (`.git`, `.vscode`, `.idea`, `.husky`, `.qwen`).
  - Preserves instruction/context files (`AGENTS.md`, `QWEN.md`, `QWEN.local.md`, and configured memory/context filenames) and `.qwen/` core config surfaces (`.qwen/settings*.json`, `.qwen/hooks/`, `.qwen/rules/`, `.qwen/fork-profiles/`), normalizing `..` segments before checking carve-outs.
  - Scopes the `.qwen/{commands,agents,skills,worktrees,memory,agent-memory,agent-memory-local,plans}/`, `.qwen/todo.md`, and `.qwen/projects/*/memory/` carve-out to **project-level `.qwen/` only**; global `~/.qwen` and `QWEN_HOME` continue protecting `settings*.json`, `QWEN.local.md`, `.mcp.json`, `rules/`, `commands/`, `agents/`, `skills/`, `hooks/`, and `fork-profiles/`. Symlink resolution via `fs.realpathSync.native` is preserved.
- Preserves `DiscoveredMCPToolInvocation.requiresAutoReviewOnAllow()` (#19379). MCP tools from servers marked `trust: true` in a trusted workspace still go through the classifier even with a tool-level `permissions.allow` rule. For other MCP servers, a matching tool-level allow can skip classification.

## Risks and Trade-offs

- **Wider automatic execution surface for in-workspace built-in tools and routine shell commands in AUTO mode**: Unmatched in-workspace built-in non-shell tools (`web_fetch`, `web_search`, `agent`, `skill`, `task_create`, non-protected in-workspace edits including `package.json`/`Makefile`/`.github/workflows/`/project `.qwen/commands|agents|skills/`) and routine in-workspace shell commands (`npm test`, `git commit`, `python`, `node`, `curl`, local script execution, etc.) now run without calling the LLM classifier — matching Qwen Code Next's fast-path model. Arbitrary interpreter one-liners (`python3 -c`, `node -e`) and local scripts that do not name a protected/credential path or destructive SQL statement are no longer observed by the classifier. Users wanting stricter shell gating can enable `permissions.autoMode.classifyAllShell: true` or add `permissions.ask`/`permissions.deny` rules.
- **Preserved core security floors**: Keeping `external_write`/`external_directory` manual fallbacks, MCP review (#19379), `send_message`/`cron_create` review, deterministic destructive-command/amend guards, `.npmrc` and instruction-file protection (`AGENTS.md`/`QWEN.md`), global `~/.qwen` protection, credential-exfiltration checks, and `curl|sh` review intentionally leaves those surfaces stricter than Qwen Code Next until maintainers decide separately whether to relax them.
- **No `packages/harness` import**: Reusing `packages/core`'s `tree-sitter-bash` parser avoids introducing cross-package coupling while matching Next's behavioral test matrix.

## Validation Plan & Acceptance Criteria

- `packages/core/src/permissions/auto-shell-review.test.ts`: covers Next's full preset, dangerous command (including `git clean -f` under explicit allow), dangerous removal, `risk: true`, `explicitAllow`, `Monitor`, `classifyAllShell`, quote-split, wrapper, `find -exec`/`-delete`, shell heredoc vs data-sink heredoc, interpreter protected-write detection, and inert-text matrix.
- `packages/core/src/permissions/autoMode.test.ts`: verifies `non_shell` fast-path for built-ins, continued classifier routing for MCP tools, `shell-no-match` fast-path, preserved deterministic destructive-command/amend guards (with inert-text non-matching), protected paths (`AGENTS.md`/`QWEN.md`/configured context files/`.qwen/settings.json`/global `~/.qwen` & `QWEN_HOME` vs project `.qwen/commands`/`skills` and `package.json`), symlinks, `pmForcedAsk`, `forceReview`, and denial-tracking transitions.
- `packages/core/src/permissions/permission-manager.test.ts`: verifies `hasMatchingAllowRule` distinguishes explicit allow rules from read-only default allow.
- `packages/core/src/tools/mcp-tool.test.ts`, `packages/core/src/tools/shell.session-commit-tracking.test.ts`, `packages/core/src/core/coreToolScheduler.test.ts`, and ACP session tests pass without weakening existing security assertions.
- `node scripts/ts-file-size-ratchet.mjs`, `npm run build`, `npm run typecheck`, Prettier, and ESLint succeed cleanly.
