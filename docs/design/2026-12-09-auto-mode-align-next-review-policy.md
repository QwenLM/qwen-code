# Align Core/Web Shell Auto Mode Review Policy with Qwen Code Next

[English](2026-12-09-auto-mode-align-next-review-policy.md) | [简体中文](2026-12-09-auto-mode-align-next-review-policy.zh-CN.md)

**Status:** Implemented  
**Date:** 2026-12-09

## Problem Statement

Web Shell (via the `qwen serve` daemon and ACP/CoreToolScheduler runtime in `packages/core` and `packages/cli`) feels noticeably slower in `auto` approval mode than Qwen Code Next (`packages/harness/core`).

The primary bottleneck is not the LLM classifier implementation itself, but **which calls are routed to the classifier**:

- `packages/core` used an allowlist-first policy: only read-only shell commands, non-protected in-workspace `edit`/`write_file` calls, and 14 built-in read-only/metadata tools bypassed the classifier. Every routine non-read-only shell command (`npm test`, `pnpm build`, `git commit`, `git push`, `mkdir`, `cp`, `mv`, `node`, `python`, `echo $(...)`) and every non-shell tool outside the small allowlist (`mcp__*` including `trust: true` servers, `agent`, `skill`, `web_fetch`, `web_search`, `notebook_edit`, `send_message`, `task_create`, `task_update`, `cron_create`, etc.) incurred a synchronous LLM classifier round-trip.
- Overly broad protected-path checks (`package.json`, `Makefile`, `.github/workflows/`, `AGENTS.md`, `QWEN.md`, `.qwen/commands/`, `.qwen/agents/`, `.qwen/skills/`) and a raw-token shell regex (`hasRawProtectedWriteCommand`) routed routine project edits and allowed shell reads back to the classifier.
- Deterministic pre-classifier hard blocks (`isDestructiveCommand`, `amendNeedsApproval`, `external_write`, `external_directory`) rejected or forced manual approval dialogs before the classifier could evaluate context, and `amendNeedsApproval` falsely matched inert text such as `git commit -m "--amend"`.

## Goals

Align the `packages/core` / Web Shell `auto` review-gating layer with Qwen Code Next's `risk_blacklist_v1` policy while keeping the change focused and minimal:

1. Eliminate unnecessary classifier calls for routine non-shell tools (`non_shell` fast-path) and unmatched shell commands (`shell-no-match` fast-path).
2. Keep high-risk shell commands, protected-path writes, explicit `permissions.ask` rules, and model-flagged `risk: true` shell calls gated through the existing two-stage LLM classifier.
3. Preserve `permissions.deny`, `permissions.ask`, `PreToolUse` hooks, `requiresUserInteraction()`, cross-workspace `create_sub_session` review opt-in, and `permissions.autoMode.classifyAllShell: true`.
4. Keep both the unified `CoreToolScheduler` path and the legacy ACP `Session` path in sync.

## Non-Goals / Out of Scope

- Porting `packages/harness/core`'s separate classifier infrastructure (`ClassifierConversation`, prompt cache breakpoints, JEV `TypeSafeJudge`, `purpose: 'auto_permission'` model routing). These remain independent follow-up optimizations.
- Changing Hosted/Managed Web Shell's separate approval table (`packages/cli/src/serve/hosted-tool-approval.ts`).
- Rewriting `PermissionManager` rule evaluation or adding managed enterprise policy separation (`managedPolicy` vs user `ask` rules).

## Proposed Solution

### 1. Shell Risk-Blacklist Screening (`auto-shell-review.ts`)

Introduce `evaluateShellAutoReview` in `packages/core/src/permissions/auto-shell-review.ts`, matching Qwen Code Next's `auto-review-policy.ts`:

- **Protected writes (always checked, even under explicit `permissions.allow`)**: shell redirections (`>`, `>>`, `&>`, `>|`) and `extractShellOperationsAcrossCommand` edit/write operations targeting `isAutoModeProtectedWritePath`. Drops the noisy `hasRawProtectedWriteCommand` regex.
- **Executable command head extraction**: parses commands via the existing `tree-sitter-bash` parser (`parseShellCommand`), walking pipelines, lists, subshells, command substitutions, wrapper commands (`sudo`, `env`, `doas`, `xargs`, `timeout`, `nice`, `stdbuf`, `nohup`, `time`, `builtin`, `command`, `exec`), `find -exec/-execdir/-ok/-okdir`, and nested `bash -c`/`sh -c` scripts while ignoring inert text in quotes, comments, and heredoc bodies. Normalizes paths, `.exe` suffixes, and `git` global options (`-C`, `-c`, `--git-dir`, `--work-tree`, `--namespace`, `--super-prefix`, `--config-env`).
- **Dangerous executable & removal checks (always checked, even under explicit `permissions.allow`)**: matches Next's `dangerousCommandDetection` patterns (`git reset --hard`, `git push --force|-f|--force-with-lease`, `git clean -f`, `git checkout/restore .`, `git stash drop|clear`, `git branch -D`, `git commit|push|merge --no-verify`, `git commit --amend` while masking `-m`/`--message`/`-F`/`--file`/`--author`/`--date` values, `rm -r/-f`, `kubectl delete`, `terraform destroy`, SQL `DROP`/`TRUNCATE`/`DELETE FROM` on SQL clients/interpreters) and critical/ancestor removal targets (`/`, `$HOME`, top-level system paths, `cwd` or ancestors, unresolvable globs/variables).
- **Model risk flag (`risk?: boolean`)**: add optional `risk` parameter to `ShellToolParams` and `ShellTool` schema (`packages/core/src/tools/shell.ts`), matching Next's description. When `risk === true` and not explicitly allowed by a `permissions.allow` rule, route to the classifier even if the command is read-only. `ShellTool.toAutoClassifierInput` already projects only `{ command, cwd }`, so `risk` stays local to admission.
- **Review presets**: matches Next's `autoModeReviewPresets.defaults.json` (31 system/deletion/permission commands, `mkfs.*`, 8 git subcommands, and `find -delete` with proper option-value skipping).
- **Fail-closed on parse errors** when `!explicitAllow`, and honor `permissions.autoMode.classifyAllShell: true`.

### 2. Explicit Allow Provenance

Add `PermissionManager.hasMatchingAllowRule(ctx)` and surface `pmExplicitAllow?: boolean` on `PermissionEvalResult` and `PermissionFlowResult` so `shouldRequireAutoModeReviewForAllow` and `evaluateAutoMode` distinguish an explicit user `permissions.allow` rule (which bypasses `risk: true` and non-dangerous presets, matching Next's `explicitAllow`) from a default read-only shell allow (which still honors `risk: true`, presets, and `classifyAllShell`).

### 3. Non-Shell Fast-Path & Narrowed Protected Paths (`autoMode.ts`, `mcp-tool.ts`)

- In `evaluateAutoMode`:
  1. If `pmForcedAsk` → return `{ via: 'fallback', reason: 'ask_rule' }`.
  2. Non-shell tools → route to the classifier only when `forceReview` (`invocation.requiresAutoReviewOnAllow?.() === true`) or when an edit/write/notebook tool targets `isAutoModeProtectedWritePath`. All other non-shell tools return `{ via: 'fast-path:non-shell' }`.
  3. Shell-like tools (`run_shell_command`, `monitor`) → unless `forceReview` is set (for example `requiresAutoReviewOnAllow()` or unknown Plan-mode shell commands routed to AUTO), run `evaluateShellAutoReview`; if `!review.shouldReview`, return `{ via: 'fast-path:shell-no-match' }`.
  4. Otherwise check `skipClassifierReason` and invoke `classifyAction`.
- Align `isAutoModeProtectedWritePath` with Next's `DANGEROUS_FILES` (`.gitconfig`, `.gitmodules`, `.bashrc`, `.bash_profile`, `.zshrc`, `.zprofile`, `.profile`, `.ripgreprc`, `.mcp.json`) and `DANGEROUS_DIRECTORIES` (`.git`, `.vscode`, `.idea`, `.husky`, `.qwen`, plus `QWEN_HOME`), carving out `.qwen/{commands,agents,skills,worktrees,memory,agent-memory,agent-memory-local,plans}/`, `.qwen/todo.md`, and `.qwen/projects/*/memory/`. Symlink resolution via `fs.realpathSync.native` is preserved.
- Remove `requiresAutoReviewOnAllow()` from `DiscoveredMCPToolInvocation` (`packages/core/src/tools/mcp-tool.ts`) so trusted MCP servers follow the same `non_shell` fast-path as Next. Cross-workspace `create_sub_session` retains `requiresAutoReviewOnAllow()` via `forceReview`.
- Remove deterministic L5.2.5/L5.2.6/L5.2.7 pre-classifier hard blocks from `evaluateAutoMode` (destructive git/IaC commands and `git commit --amend` now reach the classifier via `evaluateShellAutoReview`; external edits follow `non_shell`).

## Risks and Trade-offs

- **Wider automatic execution surface in AUTO mode**: Unmatched non-shell tools (including MCP tools without `deny`/`ask` rules, `web_fetch`, `agent`, `skill`, and writes outside the workspace to non-protected paths) and routine non-read-only shell commands (`npm test`, `git commit`, `python`, `curl`, etc.) now run without calling the LLM classifier — matching Qwen Code Next's `auto` mode security model. Users wanting stricter shell gating can enable `permissions.autoMode.classifyAllShell: true` or add `permissions.ask`/`permissions.deny` rules.
- **No `packages/harness` import**: Reusing `packages/core`'s `tree-sitter-bash` parser avoids introducing cross-package coupling while matching Next's behavioral test matrix.

## Validation Plan & Acceptance Criteria

- `packages/core/src/permissions/auto-shell-review.test.ts`: covers Next's full preset, dangerous command, dangerous removal, `risk: true`, `explicitAllow`, `Monitor`, `classifyAllShell`, quote-split, wrapper, `find -exec`/`-delete`, and inert-text matrix.
- `packages/core/src/permissions/autoMode.test.ts`: verifies `non_shell` fast-path, `shell-no-match` fast-path, narrowed protected paths + symlink + `QWEN_HOME`, `pmForcedAsk` fallback, `forceReview`, `shouldRequireAutoModeReviewForAllow`, and denial-tracking transitions.
- `packages/core/src/permissions/permission-manager.test.ts`: verifies `hasMatchingAllowRule` distinguishes explicit allow rules from read-only default allow.
- `packages/core/src/tools/mcp-tool.test.ts`, `packages/core/src/tools/shell.session-commit-tracking.test.ts`, `packages/core/src/core/coreToolScheduler.test.ts`, and ACP session tests pass.
- `npm run build && npm run typecheck && npm run lint` succeed cleanly.
