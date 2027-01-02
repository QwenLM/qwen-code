# Align Core/Web Shell Auto Mode Review Policy with Qwen Code Next

[English](2026-12-09-auto-mode-align-next-review-policy.md) | [简体中文](2026-12-09-auto-mode-align-next-review-policy.zh-CN.md)

- **Status** Implemented
- **Date** 2026-12-09

## Problem Statement

Web Shell (via the `qwen serve` daemon and ACP/CoreToolScheduler runtime in `packages/core` and `packages/cli`) feels noticeably slower in `auto` approval mode than Qwen Code Next (`packages/harness/core`).

The primary bottleneck is not the LLM classifier implementation itself, but **which calls are routed to the classifier**:

- `packages/core` used an allowlist-first policy: only read-only shell commands, non-protected in-workspace `edit`/`write_file` calls, and 14 built-in read-only/metadata tools bypassed the classifier. Every routine non-read-only shell command (`npm test`, `pnpm build`, `git commit`, `git push`, `mkdir`, `cp`, `mv`, `node`, `python`, `echo $(...)`) and every built-in non-shell tool outside the small allowlist (`agent`, `skill`, `web_fetch`, `web_search`, `notebook_edit`, `task_create`, `task_update`, etc.) incurred a synchronous LLM classifier round-trip.
- Raw-token Shell checks sent some routine commands to the classifier based on variables and URLs. Package, build, and workflow files require review because changes can affect later execution.
- String-based pre-classifier checks falsely matched inert text such as `git commit -m "--amend"` or `echo "git reset --hard"`.

## Goals

Apply Qwen Code Next's risk checks and routine non-shell fast path in Core and Web Shell while keeping the existing permission boundaries.

1. Let eligible built-in tools and ordinary in-workspace file and notebook edits skip the classifier. Shell calls can skip the classifier only when Qwen Code recognizes them as read-only and the risk screen permits them.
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

`shouldRequireAutoModeReviewForAllow` first requires the existing AST check to confirm the command is read-only. `evaluateShellAutoReview` then applies risk checks from Qwen Code Next's `auto-review-policy.ts`.

- **Executable command head extraction**: parses commands via the existing `tree-sitter-bash` parser (`parseShellCommand`), walking pipelines, lists, subshells, command substitutions, wrapper commands (`sudo`, `env`, `doas`, `xargs`, `timeout`, `nice`, `stdbuf`, `nohup`, `time`, `builtin`, `command`, `exec`, `busybox`, `toybox`), `find -exec/-execdir/-ok/-okdir`, nested `bash -c`/`sh -c`/`eval` scripts, and interpreter heredocs/herestrings (`bash <<EOF`, `bash <<<`, `python3 <<EOF`), while ignoring inert text in quotes, comments, and data-sink heredoc bodies (`cat <<EOF`). Normalizes paths, `.exe` suffixes, and `git` global options (`-C`, `-c`, `--git-dir`, `--work-tree`, `--namespace`, `--super-prefix`, `--config-env`). Exceeding the nested-shell depth cap fails closed (`parseFailed: true`).
- **Protected writes & credential access (always checked, even under explicit `permissions.allow`)**: checks `extractShellOperationsAcrossCommand` edit/write operations (including nested scripts and `cd` tracking), AST output-redirect targets (expanding `~`, `$HOME`, `${HOME}` and covering system persistence targets such as `/etc/cron.*`, `~/.config/autostart/`, `~/.ssh/`), `git config` writes, executable interpreter/write heads (`node`, `python`, `ruby`, `php`, `sed -i`, `perl -i`, `awk -i`, `sort -o`, `patch -o`, `tar -C`, `unzip -d`, `cpio -D`, `curl -o`, `wget -O`, `cp`, `mv`, `install`, `rsync`, `tee`, `dd`), and credential-exfiltration arguments referencing `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.netrc`, `~/.pypirc`, `~/.docker/config.json`, or `/etc/shadow` — without flagging ordinary `$VAR` or `https://` arguments.
- **Dangerous executable & removal checks (always checked, even under explicit `permissions.allow`)**: matches Next's `dangerousCommandDetection` patterns (`git reset --hard`, `git push --force|-f|--force-with-lease`, `git clean -f`, `git checkout/restore .`, `git stash drop|clear`, `git branch -D`, `git commit|push|merge --no-verify`, `git commit --am[end]` while masking `-m`/`--message`/`-F`/`--file`/`--author`/`--date` values, `rm` with `-r`/`-R`/`-f`/`--recursive`/`--force` before `--`, `kubectl delete`, `terraform destroy`, `pulumi destroy`, `cdk destroy`, SQL `DROP`/`TRUNCATE`/`DELETE FROM` on SQL clients/interpreters, and remote-fetch pipelines `curl|wget ... | sh|bash|python|node`) plus critical/ancestor removal targets (`/`, `$HOME`, top-level system paths, `cwd` or ancestors, unresolvable globs/variables). A matching `permissions.allow` rule can waive advisory presets and `risk: true` for commands that have already passed the read-only check. Commands matching `dangerous_command` still require review.
- **Model risk flag (`risk?: boolean`)**: add optional `risk` parameter to `ShellToolParams` and `ShellTool` schema (`packages/core/src/tools/shell.ts`), matching Next's description. When `risk === true` and not explicitly allowed by a `permissions.allow` rule, route to the classifier even if the command is read-only. `ShellTool.toAutoClassifierInput` already projects only `{ command, cwd }`, so `risk` stays local to admission.
- **Review presets**: matches Next's `autoModeReviewPresets.defaults.json` (31 system/deletion/permission commands, `mkfs.*`, 8 git subcommands, and `find -delete` with proper option-value skipping).
- **Incomplete resolution** requires review even under an explicit allow. The command walker marks dynamic heads, unsupported wrapper options and exhausted wrapper or nested-script budgets as unresolved. The deterministic guards fall back to inspecting the original command when resolution is incomplete. `permissions.autoMode.classifyAllShell: true` sends otherwise allowed Shell calls to review.

The deterministic guards identify infrastructure subcommands after recognized Terraform, Pulumi, and CDK options. For heredocs, the read-only check evaluates commands and redirections on the header line. The deterministic guards inspect the body when it can reach an interpreter or an unresolved command. Known data consumers keep input as text, including commit messages on stdin and read-only commands that redirect stdout to an ordinary file. Path checks preserve decoded names with spaces or Unicode characters and include file operands of `git diff --no-index`.

Reads of known application credential files under the default profile or `QWEN_HOME` require review, including the current MCP OAuth and extension secret stores. The same check covers the Azure configuration directory in the user's home. The risk checks resolve `$HOME` and `${HOME}` for recognized file operands, check both literal and resolved local paths, and send unresolved file expansions to review. Ordinary text arguments and search patterns are handled according to their argument roles.

### 2. Explicit Allow Provenance

`PermissionManager.hasMatchingAllowRule(ctx)` supplies `pmExplicitAllow` to `shouldRequireAutoModeReviewForAllow`. An explicit allow can skip model-flagged risk and advisory presets after the submitted command is confirmed read-only. This applies to compound commands as a whole. Project scripts such as `npm test` still go through review when allowed by a rule. Partitioned data-sink heredocs require a tool-wide allow rule for explicit provenance, matching `PermissionManager.evaluate()`.

### 3. Non-Shell Fast-Path, Preserved Core Guards & Protected Paths (`autoMode.ts`)

- In `evaluateAutoMode`:
  1. Non-shell tools with `pmForcedAsk` use `ask_rule` fallback, and edit/write/notebook calls outside the workspace use `external_write` fallback. Allowlisted tools and edits to ordinary workspace files or notebooks can take `fast-path:non-shell`. Pending MCP, delegation, task changes, web requests, media processing, and other tools outside the allowlist continue through review.
  2. Pending Shell calls (`run_shell_command`, `monitor`) run the deterministic destructive-command and amend guards on executable command heads. Read-only command shapes and known data sinks keep literal patterns, commit messages, and redirected text out of the raw guard. Opaque interpreter input and unresolved launchers, including relative executables that may select workspace code, retain the existing text guards. Explicit `ask` rules and a working directory outside the workspace use manual confirmation.
  3. Otherwise check `skipClassifierReason` and invoke `classifyAction`.
- Protected write paths (`isAutoModeProtectedWritePath`):
  - Keeps Next's `DANGEROUS_FILES` (`.gitconfig`, `.gitmodules`, `.bashrc`, `.bash_profile`, `.zshrc`, `.zprofile`, `.profile`, `.ripgreprc`, `.mcp.json`) plus `.npmrc`, and `DANGEROUS_DIRECTORIES` (`.git`, `.vscode`, `.idea`, `.husky`, `.qwen`).
  - Keeps Core's existing protection for `package.json`, Makefiles, Justfiles, Taskfiles, and `.github/workflows/`.
  - Preserves instruction/context files (`AGENTS.md`, `QWEN.md`, `QWEN.local.md`, and configured memory/context filenames) and `.qwen/` configuration (`settings*.json`, `hooks/`, `rules/`, `fork-profiles/`, `commands/`, `agents/`, and `skills/`), normalizing `..` segments before checking carve-outs.
  - Exempts runtime data under `.qwen/{worktrees,memory,agent-memory,agent-memory-local,plans}/`, `.qwen/todo.md`, `.qwen/projects/*/memory/`, and the user auto-memory store (`memories/` under the runtime memory base, default `~/.qwen/memories/`; nested `.qwen` config and `..` traversal out of it stay protected) from the directory-wide check. Global `~/.qwen` and `QWEN_HOME` continue protecting `settings*.json`, `QWEN.local.md`, `.mcp.json`, `rules/`, `commands/`, `agents/`, `skills/`, `hooks/`, and `fork-profiles/`. Symlink resolution via `fs.realpathSync.native` is preserved.
- Preserves `DiscoveredMCPToolInvocation.requiresAutoReviewOnAllow()` (#19379). MCP tools from servers marked `trust: true` in a trusted workspace still go through the classifier even with a tool-level `permissions.allow` rule. For other MCP servers, a matching tool-level allow can skip classification.

## Risks and Trade-offs

- **Auto Mode latency**. Eligible built-ins and ordinary workspace edits skip the classifier. Shell calls with effects the read-only check cannot establish require review. Subprocess isolation depends on the execution environment.
- **Preserved core security floors**: Keeping `external_write`/`external_directory` manual fallbacks, MCP review (#19379), `send_message`/`cron_create` review, deterministic destructive-command/amend guards, `.npmrc` and instruction-file protection (`AGENTS.md`/`QWEN.md`), global `~/.qwen` protection, credential-exfiltration checks, and `curl|sh` review intentionally leaves those surfaces stricter than Qwen Code Next until maintainers decide separately whether to relax them.
- **No `packages/harness` import**: Reusing `packages/core`'s `tree-sitter-bash` parser avoids introducing cross-package coupling while matching Next's behavioral test matrix.

## Validation Plan & Acceptance Criteria

- `packages/core/src/permissions/auto-shell-review.test.ts`: covers Next's full preset, dangerous command (including `git clean -f` under explicit allow), dangerous removal, `risk: true`, `explicitAllow`, `Monitor`, `classifyAllShell`, quote-split, wrapper, `find -exec`/`-delete`, shell heredoc vs data-sink heredoc, interpreter protected-write detection, and inert-text matrix.
- `packages/core/src/permissions/autoMode.test.ts` verifies the non-shell fast path, review for pending task and media calls, positive read-only checks under default and explicit allows, deterministic guards, protected build and workflow paths, and manual fallback.
- `packages/core/src/permissions/permission-manager.allow-rules.test.ts` verifies that `hasMatchingAllowRule` distinguishes explicit allow rules from read-only default allow.
- The MCP tool, Shell commit-tracking, Core scheduler, streaming dispatch, and ACP session tests cover the policy consumers. An eligible read can still start during streaming in Auto Mode.
- `node scripts/ts-file-size-ratchet.mjs`, `npm run build`, `npm run typecheck`, Prettier, and ESLint succeed cleanly.
