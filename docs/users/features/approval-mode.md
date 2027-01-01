# Approval Mode

Qwen Code offers five distinct permission modes that allow you to flexibly control how AI interacts with your code and system based on task complexity and risk level.

## Permission Modes Comparison

| Mode                 | File Editing                | Shell Commands                                     | Best For                                                                                               | Risk Level |
| -------------------- | --------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ---------- |
| **Plan**​            | ❌ Read-only analysis only  | ❌ Not executed                                    | • Code exploration <br>• Planning complex changes <br>• Safe code review                               | Lowest     |
| **Ask Permissions**​ | ✅ Manual approval required | ✅ Manual for writes; read-only shell auto-allowed | • New/unfamiliar codebases <br>• Critical systems <br>• Team collaboration <br>• Learning and teaching | Low        |
| **Auto-Edit**​       | ✅ Auto-approved            | ✅ Manual for writes; read-only shell auto-allowed | • Daily development tasks <br>• Refactoring and code improvements <br>• Safe automation                | Medium     |
| **Auto**​            | ✅ Classifier-evaluated     | ✅ Classifier-evaluated                            | • Long autonomous sessions <br>• When Auto-Edit is too cautious but YOLO is too risky                  | Medium     |
| **YOLO**​            | ✅ Auto-approved            | ✅ Auto-approved                                   | • Trusted personal projects <br>• Automated scripts/CI/CD <br>• Batch processing tasks                 | Highest    |

> [!NOTE]
>
> The mode previously named **Default** has been renamed to **Ask Permissions** to better describe its behavior. The underlying configuration value (`tools.approvalMode: "default"`) and the `/approval-mode default` command are unchanged for backward compatibility.

### Quick Reference Guide

- **Start in Plan Mode**: Great for understanding before making changes
- **Auto Mode (default in interactive sessions)**: The default out-of-the-box experience — an LLM classifier auto-approves safe actions and blocks risky ones, minimizing interruptions while keeping a safety net
- **Ask Permissions (default for `qwen --acp` when `tools.approvalMode` is unset, and for one-shot runs)**: ACP sessions boot here so hosts receive `session/request_permission` for writes and non-read-only shell; a `tools.approvalMode` pin, `session/set_mode`, or `--approval-mode` can select another mode. One-shot runs (`qwen -p`) also start here unless a mode is pinned.
- **Switch to Ask Permissions**: When you want manual approval for every file edit and non-read-only shell command
- **Switch to Auto-Edit**: When you're making lots of safe code changes
- **Use YOLO sparingly**: Only for trusted automation in controlled environments

> [!tip]
>
> You can quickly cycle through modes during a session using **Shift+Tab** (or **Tab** on Windows). The terminal status bar shows your current mode, so you always know what permissions Qwen Code has.

> The cycle order is: **plan → default → auto-edit → auto → yolo → plan → ...**

## 1. Use Plan Mode for safe code analysis

Plan Mode instructs Qwen Code to create a plan by analyzing the codebase with **read-only** operations, perfect for exploring codebases, planning complex changes, or reviewing code safely.

### When to use Plan Mode

- **Multi-step implementation**: When your feature requires making edits to many files
- **Code exploration**: When you want to research the codebase thoroughly before changing anything
- **Interactive development**: When you want to iterate on the direction with Qwen Code

In `default`, `auto-edit`, and `auto`, Qwen Code can enter Plan Mode on its own when choosing the wrong approach could cause substantial rework. For example, a migration may have several viable cutover strategies. Qwen Code can pause to plan the remaining work if that choice emerges during implementation. A single missing detail usually calls for a question. In `yolo`, switching to Plan Mode requires your explicit request or confirmation.

Approving a plan restores your previous approval mode by default. If you choose another execution permission while planning, Qwen Code uses your selection.

### How to use Plan Mode

**Turn on Plan Mode during a session**

You can switch into Plan Mode during a session using **Shift+Tab** (or **Tab** on Windows) to cycle through permission modes.

If you are in Normal Mode, **Shift+Tab** (or **Tab** on Windows) first switches into `auto-edits` Mode, indicated by `⏵⏵ accept edits on` at the bottom of the terminal. A subsequent **Shift+Tab** (or **Tab** on Windows) will switch into Plan Mode, indicated by `⏸ plan mode`.

**Use the `/plan` command**

The `/plan` command provides a quick shortcut for entering and exiting Plan Mode:

Regular planning requests do not switch modes by themselves. If you want the read-only Plan Mode workflow, use `/plan`, the keyboard shortcut, or set the approval mode to `plan` explicitly.

```bash
/plan                          # Enter plan mode
/plan refactor the auth module # Enter plan mode and start planning
/plan exit                     # Exit plan mode, restore previous mode
```

When you exit Plan Mode with `/plan exit`, your previous approval mode is automatically restored (e.g., if you were in Auto-Edit before entering Plan Mode, you'll return to Auto-Edit).

Shell and Monitor commands retain the selected execution approval policy while Plan remains active. Commands classified as state-modifying are still blocked. For commands whose read-only status is unknown, YOLO skips the additional confirmation and Auto uses its normal classifier and manual fallback. Default and Auto-Edit still require one-time confirmation. Explicit deny rules and requests that require a user decision remain enforced; final plan approval is not automatically accepted.

**Start a new session in Plan Mode**

To start a new session in Plan Mode, use the `/approval-mode` then select `plan`

```bash
/approval-mode
```

**Run "headless" queries in Plan Mode**

You can also run a query in Plan Mode directly with `-p` or `prompt`:

```bash
qwen --approval-mode plan --prompt "How is authentication implemented here?"
```

### Example: Planning a complex refactor

```bash
/plan I need to refactor our authentication system to use OAuth2. Create a detailed migration plan.
```

Qwen Code enters Plan Mode and analyzes the current implementation to create a comprehensive plan. Refine with follow-ups:

```
What about backward compatibility?
How should we handle database migration?
```

### Configure Plan Mode as default

```json
// .qwen/settings.json
{
  "tools": {
    "approvalMode": "plan"
  }
}
```

## 2. Use Ask Permissions Mode for Controlled Interaction

Ask Permissions Mode is the standard way to work with Qwen Code. In this mode, you maintain full control over potentially risky operations - Qwen Code asks for approval before making file changes or running shell commands that are not read-only.

Shell commands that only read, such as `ls` or `git status`, run without a prompt as long as they read only what the file tools may read without approval, such as files in the workspace. A command asks first when it names any other path, such as `cat ~/.ssh/config`, or a path that Qwen Code cannot resolve for certain, such as `cat "$FILE"` or `cat src/../notes.txt`. It also asks when an option follows links or reads a list of files, or when a command such as `grep` or `git log` gets an option that Qwen Code does not know. The same applies to the commands that `monitor` runs and to `!{...}` in [custom commands](./commands.md). To skip the prompt, add a rule for the command, such as `Shell(tail *)`, to `permissions.allow`; it covers whatever the command reads.

### When to use Ask Permissions Mode

- **New to a codebase**: When you're exploring an unfamiliar project and want to be extra cautious
- **Critical systems**: When working on production code, infrastructure, or sensitive data
- **Learning and teaching**: When you want to understand each step Qwen Code is taking
- **Team collaboration**: When multiple people are working on the same codebase
- **Complex operations**: When the changes involve multiple files or complex logic

### How to use Ask Permissions Mode

**Turn on Ask Permissions Mode during a session**

You can switch into Ask Permissions Mode during a session using **Shift+Tab**​ (or **Tab** on Windows) to cycle through permission modes. If you're in any other mode, pressing **Shift+Tab** (or **Tab** on Windows) will eventually cycle back to Ask Permissions Mode, shown as `⏸ Ask permissions` at the bottom of the terminal.

**Start a new session in Ask Permissions Mode**

Interactive sessions in trusted folders default to Auto Mode. The built-in default is Ask Permissions Mode in one-shot runs (`qwen -p`, a positional prompt or piped input), in untrusted folders, when using `--bare` or `--safe-mode`, and for `qwen --acp` (so ACP hosts receive `session/request_permission`).

To [set Ask Permissions Mode as the default](#configure-ask-permissions-mode-as-default), set `tools.approvalMode` to `"default"` in `~/.qwen/settings.json` for your user account or in `.qwen/settings.json` for the current project. To select it for a single launch, pass `--approval-mode default`. To switch the current session, use:

```
/approval-mode default
```

Or start explicitly:

```
qwen --approval-mode default
```

**Run "headless" queries in Ask Permissions Mode**

Headless runs with text input start in Ask Permissions unless a mode was chosen with `--approval-mode` or `tools.approvalMode`. Nobody can approve a call there, so a call that would ask is declined and the run goes on. Shell commands that only read inside the workspace, such as `git status`, run without a rule. Other commands and file edits need an allow rule or a [`PermissionRequest` hook](./hooks.md#permissionrequest) that approves them. Qwen Code can still save to its own managed memory. See [Tool approval in one-shot runs](./headless.md#tool-approval-in-one-shot-runs).

With both `--input-format stream-json` and `--output-format stream-json`, approval requests arrive as `control_request` messages with the `can_use_tool` subtype and must be answered with a `control_response` — not ACP's `session/request_permission` — so a handler written for ACP will not fire on this transport. Updated TypeScript and Python SDKs request Ask Permissions as their session default on supported CLI versions. An explicit approval mode from the SDK options, a CLI flag, or `tools.approvalMode` takes precedence.

To run in Ask Permissions Mode when a settings file chooses another mode:

```
qwen --approval-mode default --prompt "Analyze this code for potential bugs"
```

ACP hosts that want Auto after boot can call `session/set_mode` with `auto` / `auto-edit` / `yolo`, or launch with `--approval-mode`.

### Example: Safely implementing a feature

```
/approval-mode default
```

```
I need to add user profile pictures to our application. The pictures should be stored in an S3 bucket and the URLs saved in the database.
```

Qwen Code will analyze your codebase and propose a plan. It will then ask for approval before:

1. Creating new files (controllers, models, migrations)
2. Modifying existing files (adding new columns, updating APIs)
3. Running any shell commands (database migrations, dependency installation)

You can review each proposed change and approve or reject it individually.

### Configure Ask Permissions Mode as default

Add this to `~/.qwen/settings.json` for your user default or to `.qwen/settings.json` for the current project.

```json
{
  "tools": {
    "approvalMode": "default"
  }
}
```

## 3. Auto Edits Mode

Auto-Edit Mode instructs Qwen Code to automatically approve file edits while requiring manual approval for shell commands that are not read-only, ideal for accelerating development workflows while maintaining system safety.

Auto-approved edit tools include `edit`, `write_file`, and `notebook_edit`.

In a [one-shot run](headless.md#tool-approval-in-one-shot-runs) this mode approves file edits only. In other sessions it also approves starting [subagents](sub-agents.md), loading [Skills](skills.md), and calls that only show information, such as web fetches and reading files outside the workspace. It still asks before it:

- starts a subagent whose definition has an `executor`, `mcpServers` or `hooks`, because these start programs;
- creates or switches to a Git worktree for a subagent;
- loads a Skill whose `hooks` or `allowedTools` [take effect](skills.md), unless the Skill ships with Qwen Code.

A call that matches a [`permissions.ask`](../configuration/settings.md#permissions) rule still asks for confirmation in this mode, the same as in Auto Mode. That applies to subagents too, which, outside one-shot runs, use Auto-Edit by default when the session is in Ask Permissions mode in a trusted folder: a foreground subagent asks inline, and a background subagent, which cannot ask, has the call denied.

### When to use Auto-Accept Edits Mode

- **Daily development**: Ideal for most coding tasks
- **Safe automation**: Allows AI to modify code while preventing accidental execution of dangerous commands
- **Team collaboration**: Use in shared projects to avoid unintended impacts on others

### How to switch to this mode

```
# Switch via command
/approval-mode auto-edit

# Or use keyboard shortcut
Shift+Tab (or Tab on Windows) # Switch from other modes
```

### Workflow Example

1. You ask Qwen Code to refactor a function
2. AI analyzes the code and proposes changes
3. **Automatically**​ applies all file changes without confirmation
4. If tests need to be run, it will **request approval**​ to execute `npm test`

## 4. Auto Mode - Classifier-Driven Approval

Auto Mode lets ordinary local reads run across workspace boundaries without
an approval prompt or a classifier request. Routine edits in the workspace
or temporary directories and recognized read-only commands can also skip
review. A classifier evaluates other actions such as ordinary external
writes and scripts. Explicit ask and deny rules still apply.

See [auto-mode.md](./auto-mode.md) for the full reference (hints
configuration, troubleshooting, FAQ).

### When to use Auto Mode

- **Long autonomous sessions**: When Ask Permissions Mode interrupts too often but
  YOLO is too risky.
- **Trusted projects**: Internal codebases where the agent should keep
  moving but you still want a guardrail on destructive shell commands and
  outbound network calls.
- **Headless / scheduled runs**: For text-input runs that need shell commands,
  explicitly keep the shell tool available, for example with a command-scoped
  allow rule. Auto Mode then applies its normal approval rules to each call.

### How to use Auto Mode

**Turn on Auto Mode during a session**

Press **Shift+Tab** (or **Tab** on Windows) to cycle into Auto Mode. The
status bar shows the active mode.

**Use the `/approval-mode` command**

```
/approval-mode auto
```

The first time you enter Auto Mode, an information message explains how it
works. The notice does not appear again.

**Start a new session in Auto Mode**

```jsonc
// .qwen/settings.json
{
  "tools": {
    "approvalMode": "auto",
  },
}
```

### What Auto Mode auto-approves vs blocks

The classifier is biased toward blocking when uncertain. Defaults:

- **Auto-approved**: read-only commands inside the workspace (ls, cat,
  git status, grep, find), package install in cwd, build/test commands,
  file edits inside the workspace, local-only operations.
- **Blocked**: irreversible destruction (rm -rf /, fdisk, mkfs),
  code-from-external execution (curl | sh, eval of remote content),
  credential exfiltration, unauthorized persistence (.bashrc edits,
  crontab), security weakening, force-push to main/master.

You can customize the classifier's judgement via natural-language hints in
settings.json. See [auto-mode.md](./auto-mode.md#configuring-hints).

### Safety guardrails

- **Hard rules remain in force**: `permissions.deny` rules block actions
  before the classifier ever runs.
- **Over-broad allow rules are stripped while in Auto Mode**: e.g.
  `permissions.allow: ["Bash"]` (allow every shell command) defeats the
  classifier; entering Auto Mode temporarily disables such rules so the
  classifier can do its job. The rules are restored when you leave Auto
  Mode. Settings on disk are never modified.
- **Fail-closed**: when the classifier API is unreachable, the action is
  blocked rather than allowed. After two consecutive unavailable calls,
  the next tool call falls back to manual approval.
- **Loop guard**: after three consecutive blocks — classifier policy blocks
  and deterministic destructive-command blocks both count — the call that
  reaches the third block also falls back to manual approval so the agent
  isn't stuck cycling on a dead-end approach.

### Example

```
/approval-mode auto
Refactor the auth module to use OAuth2. Run the full test suite afterwards.
```

Qwen Code makes the file edits (in-workspace edits skip the classifier),
runs `npm test` (classifier judges safe), and surfaces a block if it ever
tries something risky like `rm -rf /Users/me/.aws`. You can review the
reason inline and decide whether to switch to Ask Permissions Mode for that step.

### Configure Auto Mode as default

```jsonc
// .qwen/settings.json
{
  "tools": {
    "approvalMode": "auto",
  },
  "permissions": {
    "autoMode": {
      "hints": {
        "allow": ["Running pytest, mypy, and ruff on this Python repo"],
        "deny": ["Any network call to intranet.example.com"],
      },
      "environment": ["Open-source monorepo; commits are signed"],
      // Optional: route ALL shell commands (including read-only ones like
      // ls, cat) through the classifier for defense-in-depth.
      // "classifyAllShell": true,
      // Optional: send MCP tool calls to the classifier by name only
      // (arguments are forwarded by default).
      // "mcp": { "forwardArguments": false },
    },
  },
}
```

## 5. YOLO Mode - Full Automation

YOLO Mode grants Qwen Code the highest permissions, automatically approving all tool calls including file editing and shell commands.

### When to use YOLO Mode

- **Automated scripts**: Running predefined automated tasks
- **CI/CD pipelines**: Automated execution in controlled environments
- **Personal projects**: Rapid iteration in fully trusted environments
- **Batch processing**: Tasks requiring multi-step command chains

> [!warning]
>
> **Use YOLO Mode with caution**: AI can execute any command with your terminal permissions. Ensure:
>
> 1. You trust the current codebase
> 2. You understand all actions AI will perform
> 3. Important files are backed up or committed to version control

### How to enable YOLO Mode

```
# Temporarily enable (current session only)
/approval-mode yolo

# Set as project default
/approval-mode yolo --project

# Set as user global default
/approval-mode yolo --user
```

### Configuration Example

```bash
// .qwen/settings.json
{
  "tools": {
    "approvalMode": "yolo"
  }
}
```

### Automated Workflow Example

```bash
# Fully automated refactoring task
qwen --prompt "Run the test suite, fix all failing tests, then commit changes"

# Without human intervention, AI will:
# 1. Run test commands (auto-approved)
# 2. Fix failed test cases (auto-edit files)
# 3. Execute git commit (auto-approved)
```

## Mode Switching & Configuration

### Keyboard Shortcut Switching

During a Qwen Code session, use **Shift+Tab**​ (or **Tab** on Windows) to quickly cycle through the five modes:

```
Plan Mode → Ask Permissions Mode → Auto-Edit Mode → Auto Mode → YOLO Mode → Plan Mode
```

### Persistent Configuration

```
// Project-level: ./.qwen/settings.json
// User-level: ~/.qwen/settings.json
{
  "tools": {
    "approvalMode": "auto-edit"  // or "plan", "default", "auto", "yolo"
  }
}
```

### Mode Usage Recommendations

1. **New to codebase**: Start with **Plan Mode**​ for safe exploration
2. **Daily development tasks**: Use **Auto-Accept Edits**​, efficient and safe
3. **Automated scripts**: Use **YOLO Mode**​ in controlled environments for full automation
4. **Complex refactoring**: Use **Plan Mode**​ first for detailed planning, then switch to appropriate mode for execution
