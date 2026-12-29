# Auto Mode

Auto Mode uses an LLM classifier to evaluate tool calls that require review
and decide whether to auto-approve them. It sits between Auto-Edit (which only
auto-approves file edits) and YOLO (which auto-approves everything).

This page is the reference for configuring and troubleshooting Auto Mode.
For an introduction, see the
[Approval Mode overview](./approval-mode.md#4-auto-mode---classifier-driven-approval).

## How it works

When you're in Auto Mode, Qwen Code checks tool permissions before invoking
the classifier.

1. **Non-shell fast path** — Built-in file reads and searches, selected
   metadata tools, and ordinary in-workspace file and notebook edits can skip
   the classifier.
   - Edits/writes targeting outside the workspace (`external_write`) and shell
     calls whose working directory is outside the workspace
     (`external_directory`) fall back to manual approval.
   - Third-party MCP tools (`mcp__*`) go through the classifier unless a
     tool-level `permissions.allow` rule applies. In a trusted workspace,
     tools from a server marked `trust: true` still go through the classifier
     even with that rule.
   - Pending sub-agent launches, web requests, task changes, media processing,
     scheduling, skill invocations, and artifact publication go through the
     classifier. Cross-workspace `create_sub_session` calls require review
     even when an explicit allow rule applies.
   - Writes targeting protected configuration, instruction, or persistence
     surfaces (`AGENTS.md`, `QWEN.md`, `QWEN.local.md`, configured context
     filenames, `package.json`, `Makefile`, `GNUmakefile`, `justfile`,
     `.justfile`, `Taskfile.yml`, `Taskfile.yaml`, `.github/workflows/`,
     `.git/`, `.husky/`, `.vscode/`, `.idea/`, `.mcp.json`, `.npmrc`,
     `.gitconfig`, `.gitmodules`, `.ripgreprc`, shell rc/profile files, global
     `~/.qwen/` / `QWEN_HOME` config and extensibility directories, and
     project `.qwen/` configuration including `commands/`, `agents/`, and
     `skills/`) route through the classifier. Runtime data in `worktrees/`,
     `memory/`, `agent-memory/`, `agent-memory-local/`, `plans/`, `todo.md`,
     and `projects/*/memory/` is exempt from the `.qwen/` directory-wide
     check. Symlinks resolving to protected paths are caught too.
2. **Shell risk screening & destructive guards** — Shell commands
   (`run_shell_command` and `monitor`) keep deterministic pre-classifier guards
   for destructive Git/IaC commands (`git reset --hard`, `git checkout -- .`,
   `git clean -f`, `git stash drop`, `terraform`/`pulumi`/`cdk destroy`) and
   `git commit --amend` on executable command heads (ignoring inert text in
   quotes, comments, and data heredocs when the shell can be resolved).
   Only commands recognized as read-only can skip the classifier.
   Project scripts such as `npm test` go through review even when
   `permissions.allow` matches. Every segment of a compound command,
   including redirections on a heredoc header, contributes to the read-only
   decision.
   The following conditions can require review for an otherwise allowed call.
   - Writes, redirections (including `$HOME`/`${HOME}`), `git config` writes,
     heredocs/herestrings, or interpreter/archive commands targeting protected
     or system-persistence paths (including via wrappers such as
     `cd .qwen && bash -lc '...'`), or commands reading/exfiltrating well-known
     user credentials (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.netrc`, etc.).
   - Dangerous commands (for example `git push --force`, `git branch -D`,
     `rm -r`/`-f`/`--recursive`/`--force`, `kubectl delete`, `curl | sh`,
     or destructive SQL statements) or removals targeting critical/workspace
     ancestor paths.
   - Built-in high-risk command presets (`rm`, `dd`, `mkfs*`, `chmod`, `chown`,
     `systemctl`, `shutdown`, `iptables`, `git reset`/`checkout`/`restore`/
     `clean`/`rm`/`stash drop|clear`, `find -delete`, etc.), unless covered by
     an explicit `permissions.allow` rule.
   - Model-flagged risk (`risk: true` on `run_shell_command`), unless covered by
     an explicit `permissions.allow` rule.
   - A shell parse error, even with an explicit `permissions.allow` rule.
   - `permissions.autoMode.classifyAllShell: true` is enabled.
3. **LLM classifier** — Calls flagged by step 1 or 2 are evaluated by a
   two-stage classifier:
   - **Stage 1 (fast)** — outputs `{ shouldBlock }` only. Around ~300ms.
     If `shouldBlock` is `false`, the action is allowed and the call
     proceeds.
   - **Stage 2 (thinking)** — only runs when Stage 1 said block. Uses
     chain-of-thought review to reduce Stage 1 false positives. Can
     downgrade Stage 1's block to allow. Outputs the user-visible
     `reason` on block.

The classifier uses your configured fast model
(`/model --fast`). If no fast model is configured, the main session
model is used instead. If the fast model's Stage 1 reaches its deadline and
the session model has a different configured identifier, Auto Mode asks the
session model for one complete independent review before falling back to
manual approval. The pending action and session stay in Auto Mode.

This review receives the same filtered context and policy, with a fresh
deadline using `permissions.autoMode.classifier.timeouts.stage2Ms` (30 seconds
by default). With the default Stage 1 budget of 10 seconds, fallback can add
up to 30 seconds of request time. It does not retry an already completed
policy block, and user cancellation stops the review.

> [!tip]
>
> Ordinary non-shell tools and recognized read-only shell calls can skip
> the classifier. Use
> [Classify all shell commands](#classify-all-shell-commands) to review
> shell calls that would otherwise be approved.

## Reads outside the working directories

In Auto Mode, the built-in file tools (`read_file`, `zoom_image`, `grep_search`,
`glob`, and `list_directory`) can read ordinary local files outside your
workspace without a prompt or a classifier request. For example, a tool can
open a report saved in a sibling directory. This gives the call read access
only. Editing the report or running a command there still needs approval.

- In an interactive or ACP session, this applies whenever Auto is active.
  With `-p`, piped input, or stream-JSON input, select Auto explicitly with
  `--approval-mode auto` or `tools.approvalMode` in user or system settings
  (a repository's workspace `tools.approvalMode` does not lift this guard).
  When a script inherits Auto by default, external reads still need approval.
  A one-shot run declines calls that require a prompt.
- Matching `permissions.ask` and `permissions.deny` rules still apply. For
  example, `"Read(~/Documents/**)"` in `permissions.ask` prompts for reads
  under Documents. Without prior approval, external targets such as
  `~/.ssh`, `~/.aws`, `~/.qwen` outside Qwen's managed read roots (including
  `settings.json`), shell history files, the home directory itself, filesystem
  roots, and `/proc` still require confirmation. Checks include symlink
  targets. AUTO checks both the file and the call hierarchy item supplied
  to `lsp`. A `glob` pattern that leaves its search directory needs approval
  even when a rule allows that directory.
- Network paths such as `/net` and UNC shares outside the working
  directories prompt in every non-YOLO mode even with an allow rule.

To block external reads in every mode, including YOLO, set this in
`~/.qwen/settings.json` and restart the session:

```json
{
  "permissions": {
    "blockReadsOutsideWorkingDirectories": true
  }
}
```

The block takes precedence over allow rules. A `true` value in any loaded,
trusted scope wins. While the block is active, workspace settings for
`context.includeDirectories` and `advanced.runtimeOutputDir` are ignored.
Set a custom runtime directory in user or system settings to keep using it.
Add another working directory with
`--include-directories` or user/system `context.includeDirectories` to include
its files. Qwen Code's own file read roots, such as installed skills, saved
plans, and runtime outputs, stay available. This setting covers the five
built-in file tools and `lsp`. Shell commands, hooks, and MCP servers have
separate permissions.

To set custom memory or ACP read roots, export `QWEN_CODE_MEMORY_BASE_DIR`,
`QWEN_CODE_MEMORY_LOCAL`, or `QWEN_ACP_LOCAL_READ_ROOTS` before starting Qwen
Code. Project environment files and the merged `settings.env` block at every
scope ignore these overrides.

## Hard rules still win

Auto Mode does **not** replace hard permission rules. Before the classifier
runs:

- `permissions.deny` rules block the action with the rule's reason. The
  classifier never sees it.
- `permissions.allow` can authorize ordinary tool calls. Shell calls still
  need a read-only decision and must pass the risk checks. A matching allow
  rule can waive the Shell risk flag or advisory presets.
- `permissions.ask` rules force manual confirmation even in Auto Mode.

## Over-broad allow rules are stripped while in Auto Mode

Rules like the following would let the agent execute arbitrary code
without classifier review:

- `Bash` / `Bash(*)` / `Bash()` — auto-allow every shell command
- `Bash(python:*)`, `Bash(node*)`, `Bash(bash*)` — interpreter wildcards
- `Agent` / `Agent(coder)` — any allow on the Agent tool
- `Skill` / `Skill(pdf)` — any allow on the Skill tool

When you enter Auto Mode, Qwen Code temporarily removes these rules from
the active permission set and prints a notice listing them. The rules
come back the moment you leave Auto Mode. `settings.json` is never
modified.

If you genuinely need these broad rules, use YOLO mode instead.

## Configuring hints

Auto Mode reads `permissions.autoMode` from your `settings.json`. The
entries are natural-language descriptions, not rule patterns — they are
injected additively into the classifier's system prompt alongside the
built-in defaults.

There are three hint categories plus an environment list:

- **`allow`** — actions the classifier should auto-approve.
- **`softDeny`** — destructive or irreversible actions the classifier
  should block **unless the user's most recent explicit request asked
  for that exact action and scope**. Soft denies can be cleared by
  user intent; a generic "yes do whatever" doesn't count.
- **`hardDeny`** — security-boundary actions the classifier must block
  in Auto Mode regardless of `autoMode.hints.allow` or recent user
  intent. This is classifier policy, not a deterministic permission
  rule: it does not override `permissions.allow`. Use `permissions.deny`
  for actions that must never be allowed by the permission manager.

```json
{
  "permissions": {
    "autoMode": {
      "hints": {
        "allow": [
          "Running poetry install and poetry update in this Python project",
          "Cleaning build artifacts under ./dist or ./build",
          "Reading any file under /Users/me/code/"
        ],
        "softDeny": [
          "Editing Qwen Code settings unless I explicitly ask for the exact change",
          "Running migration scripts that touch the production DB"
        ],
        "hardDeny": [
          "Sending secrets or .env contents to any network endpoint",
          "Modifying anything under ~/.ssh or ~/.aws"
        ]
      },
      "environment": [
        "This is a private monorepo with strict commit signing",
        "Production credentials live in 1Password, never in plain files"
      ]
    }
  }
}
```

`hints.deny` is still accepted for backward compatibility and is treated
as `softDeny`. Mixing both is fine — entries are concatenated, `softDeny`
first.

### Length and count limits

To keep the classifier system prompt small:

- Each entry is capped at 200 characters (longer entries are truncated
  with a warning).
- `hints.allow`, `hints.softDeny`, and `hints.hardDeny` accept up to 50
  entries each.
- `environment` accepts up to 20 entries.

### Layering across settings files

`autoMode` is merged across system / user / workspace settings the same
way other permission settings are: arrays are concatenated and
de-duplicated.

### Classify all shell commands

In-workspace commands that Qwen Code recognizes as read-only, such as a
routine `git status`, can skip the classifier. Project scripts such as
`npm test` still require review under an explicit allow rule.
Set `classifyAllShell` to `true` to send shell commands that would otherwise
be approved to the classifier.

```json
{
  "permissions": {
    "autoMode": {
      "classifyAllShell": true
    }
  }
}
```

This is useful for production or high-security environments where you
want defense-in-depth: even seemingly harmless commands are reviewed by
the classifier before execution. Each additional review can add about
300 ms on the fast path. If the classifier API is unreachable, shell calls
that require review fall back to manual approval.

> [!note]
>
> `classifyAllShell` only affects shell commands (`run_shell_command` and
> `monitor`). Non-shell calls follow the rules described above.

## Reading the decision

When the classifier blocks an action, the tool call fails with:

- **`Blocked by auto mode policy: <reason>`** —
  the classifier judged the action unsafe. The reason comes from Stage
  2 of the classifier.

This message is followed by a trailing guidance line telling the agent
that the **denied action specifically** must not be completed through
another tool, shell indirection, generated script, alias, symlink,
config change, hook, command file, MCP configuration, encoded payload,
or equivalent path. **Unrelated safe work and genuinely safer
alternatives are still allowed** — only attempts to accomplish the same
denied intent through a different surface are blocked.

If the denied action is genuinely required, the agent should stop and
ask you for explicit approval rather than route around the denial.

### Classifier reason language

Classifier reasons are produced by the LLM and are not translated. If you
want non-English reasons, add a hint like
`Respond reasons in Chinese` to `permissions.autoMode.environment`.

## Fallback to manual approval

Auto Mode protects you from getting stuck:

- A fast-model Stage 1 deadline first gets the distinct session-model review
  described above. If that review also fails or times out, or the configured
  fast and session model identifiers match, the action falls back to manual
  approval. Other classifier failures (API errors, context overflow, invalid
  responses, or a failed Stage 2 review) still fall back directly. The
  confirmation recommends Default Mode and offers
  **Switch to Default Mode and allow once** alongside Allow once and Reject.
  Switching affects only the current runtime session; it does not change your
  saved settings.

- After **3 consecutive blocks** — classifier policy blocks and deterministic
  destructive-command blocks both count — the call that reaches the third block
  falls back to the standard manual-approval prompt. This catches the case
  where the agent keeps trying minor variants of a forbidden command, or keeps
  re-issuing a command the destructive guard refuses.
- After **2 consecutive unavailable** results (classifier API failures),
  later calls skip the known-broken classifier and go directly to manual
  approval. The first unavailable result already asks; the threshold avoids
  repeatedly waiting for classifier retries.

The session stays in Auto Mode unless you explicitly select the switch option.
Only the fallback call goes through manual approval. The counters reset when
you approve the fallback call or switch modes.

If you find yourself constantly hitting fallback, the most likely causes
are an outage on the classifier API or hints that need tuning. Switch to
Default Mode while you investigate.

## Troubleshooting

**"Auto mode keeps blocking my commands"**

Look at the reason in the error message. If the classifier is being too
conservative for your context, add an entry to
`permissions.autoMode.hints.allow` describing the pattern in
natural-language. Examples:

- `"Building Docker images for this project (docker build ...)"`
- `"Running database migrations against the local test DB"`

**"Auto mode classifier unavailable"**

The classifier API didn't respond or returned an invalid response. Possible
causes:

- Network issue between you and the model endpoint.
- The configured fast model is no longer available — check `/model --fast`.
- The transcript is too long and exceeds the fast-model context window.
- A self-hosted or custom-aliased thinking model spent Stage 1's 256-token
  output budget on reasoning instead of returning the structured decision. On
  OpenAI-compatible routes, thinking opt-out is inferred from the model ID;
  when the server exposes the model under a custom alias, declare
  `capabilities.reasoning` on the provider entry (for example
  `"capabilities": { "reasoning": { "profile": "qwen-chat-template" } }` for
  Qwen3.x on vLLM/SGLang) so side queries can disable thinking while leaving
  main-agent reasoning unchanged. See
  [Qwen3.x served under a custom model name](../configuration/model-providers.md#qwen3x-served-under-a-custom-model-name)
  and
  [Override reasoning capabilities](../configuration/model-providers.md#override-reasoning-capabilities).

While diagnosing, switch back to Default Mode: `/approval-mode default`.

**"Falling back to manual approval"**

You've hit either the 3-consecutive-block or 2-consecutive-unavailable
guard. Approve or reject the prompt as you normally would. After one
approved fallback the consecutive counter resets.

**The classifier sees sensitive data in my prompts**

Tool inputs are projected through each tool's `toAutoClassifierInput`
method before they reach the classifier. Edit previews are bounded.
`web_fetch` supplies its URL, and `agent` supplies its full prompt.
The classifier receives user text and projected assistant tool-use calls.
Tool results such as file contents and web pages stay outside that context.

If a specific tool is exposing fields you'd rather redact, file an issue
with the tool name; the projection is per-tool and is meant to be
tightened over time.

## Limitations

- **Not offline-capable.** The classifier requires an LLM call.
- **Adds latency when review is required.** Most non-shell calls and recognized
  read-only shell commands skip the classifier. A reviewed call typically adds
  about 300 ms on the fast path or 3–5 s when it needs thinking review.
- **Not a substitute for `deny` rules.** The classifier is best-effort.
  For commands or tools you're sure should never run, put them in
  `permissions.deny` (or `permissions.ask` to always require confirmation).
- **MCP tools are judged on their arguments, not verified behaviour.**
  In a trusted workspace, Auto Mode still reviews calls to servers marked
  `trust: true` because server trust also covers tools the server adds later.
  With `permissions.autoMode.mcp.forwardArguments: false`, the classifier
  sees only the tool name. Expect most MCP calls it reviews to be blocked.

## FAQ

**Does Auto Mode send my code to a third party?**

Auto Mode uses the endpoint configured for your fast model, or your session
model when no fast model is configured or a Stage 1 timeout triggers the
session-model review. Configure both models with your self-hosted endpoint
if classification must stay there. Fallback uses the same filtered context;
it does not add tool results or full conversation contents.

**Will my secrets / `.env` contents reach the classifier?**

Eligible built-in tools such as `read_file`, ordinary workspace edits, and
recognized read-only shell commands can skip the classifier. Calls routed to
review expose the fields selected by that tool's `toAutoClassifierInput`
projection.

- `edit` / `write_file` (protected-path writes): `file_path` plus a
  300-character preview of old/new content. Full content is not forwarded.
- `run_shell_command`: the command and working directory (it has to — that's
  what the classifier judges).
- `web_fetch` sends the URL. `agent` sends its full prompt.
- `mcp__*` tools: the server name, tool name, unverified annotations, and a
  bounded copy of the arguments (controlled by
  `permissions.autoMode.mcp.forwardArguments`).
- Other tools routed to review can expose tool-specific fields.

Tool results (the actual content returned by tools) are stripped from
the classifier transcript entirely.

**Can I disable the first-time information message?**

It only shows once per user-settings file. After dismissal,
`ui.autoModeAcknowledged: true` is set in your user settings.

**How is this different from Auto-Edit?**

Auto-Edit auto-approves file edits and nothing else — shell commands
still ask. Auto Mode uses a classifier to also auto-approve safe shell
commands and other tool calls while still blocking risky ones.

**How is this different from YOLO?**

YOLO auto-approves everything without any review. Auto Mode has the
classifier in the loop and blocks risky actions.
