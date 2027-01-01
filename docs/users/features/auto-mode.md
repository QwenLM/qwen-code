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

1. **Routine operations** — Ordinary local file reads, image crops, searches
   and directory listings can run without confirmation or a classifier call,
   including outside the workspace. Network shares and known credential paths
   retain the external access check. Reading a file grants no write access.
   - Ordinary workspace and temporary file edits can skip review. This includes
     the project's scratch directory. Other local writes outside the workspace
     normally go to the classifier. Protected external writes still require
     confirmation unless already authorized.
   - Auto can load plain text from bundled Skills and trusted user installations
     without review. Skill arguments, model changes, hooks, grants and project
     Skills still require review in interactive sessions. Subsequent calls have
     their own permission checks.
   - A trusted MCP server can skip review for a tool explicitly named in
     `includeTools` when its annotations declare a closed-world, non-destructive
     read. Project or workspace servers and tools with an app or an invocation
     guard do not qualify.
   - Pending sub-agent launches, web requests, task changes, media processing,
     scheduling and artifact publication go through the classifier.
     Cross-workspace `create_sub_session` calls require review even when an
     explicit allow rule applies.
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
   Recognized read-only commands can run in other local directories. Other
   external working directories still require confirmation without a grant.
   In a trusted workspace, a specific allow rule can also cover a simple
   metadata lookup, help or status command, such as `Bash(catalog table get)`
   for `catalog table get orders`. A generic allow rule or a query-like name
   alone is insufficient. Simple build, test and data processing commands
   can skip review under full execution sandbox enforcement with networking
   disabled. Compound commands and redirections still undergo analysis.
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

By default, both stages use your configured fast model (`/model --fast`),
falling back to the main session model when no fast model is configured. You
can override either stage independently with
`permissions.autoMode.classifier.stage1Model` and
`permissions.autoMode.classifier.stage2Model` (`stage1Model ?? fastModel ??
mainModel` and `stage2Model ?? fastModel ?? mainModel`). If Stage 1 reaches
its deadline and its resolved model route differs from the main session
model, Auto Mode asks the session model for one complete independent review
before falling back to manual approval. If Stage 1 already used the session
model because its configured provider or endpoint was unavailable, a timeout
goes directly to manual approval. The pending action and session stay in Auto
Mode.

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

## Configuring classifier models and runtime controls

By default, omitting `stage1Model` and `stage2Model` keeps the existing
`fastModel ?? mainModel` routing. To pair a dedicated fast Stage 1 gate with
a stronger Stage 2 review model — or isolate classifier traffic onto a
specific provider — configure `permissions.autoMode.classifier` in
`settings.json`:

```json
{
  "permissions": {
    "autoMode": {
      "classifier": {
        "stage1Model": "qwen-turbo",
        "stage2Model": "openai:gpt-4o-mini",
        "timeouts": {
          "stage1Ms": 10000,
          "stage2Ms": 30000
        },
        "thinking": {
          "stage2Enabled": false
        }
      }
    }
  }
}
```

- **`stage1Model`** — Optional model override for Stage 1 (bare model ID,
  `authType:modelId` selector, `"fast"`, or `"inherit"`). Resolves as
  `stage1Model ?? fastModel ?? mainModel`.
- **`stage2Model`** — Optional model override for Stage 2 (same selector
  formats). Resolves as `stage2Model ?? fastModel ?? mainModel`.
- Blank or syntactically invalid overrides are ignored (they emit a
  debug-level warning when debug logging is enabled) and fall back to
  `fastModel ?? mainModel`.
- Cross-provider selectors (for example `"anthropic:claude-haiku-4-5"`)
  must be registered under `modelProviders` so Qwen Code can build an
  independent client for that provider; otherwise the request falls back to
  the main session route.
- Changing `stage1Model` or `stage2Model` automatically isolates the
  classifier health / circuit-breaker scope for the session.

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

A routine `git status` can skip the classifier. Outside a fully enforced
network-closed sandbox, project scripts such as `npm test` still require
review even with an explicit allow rule.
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

- A Stage 1 deadline first gets the distinct session-model review described
  above. If that review also fails or times out, or the resolved Stage 1
  model route matches the main session model, the action falls back to manual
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
- After **two consecutive classifier service failures**, actions that need the
  classifier go straight to manual approval for **30 seconds**, even if you
  choose **Allow once** each time. Cancellation, oversized conversations and
  local prompt errors don't count as service failures. If reviews overlap,
  opening the pause freezes its state: any review still in flight no longer
  affects the pause; while no pause is open, a success only clears failures
  that started before it.
- After the pause, the next eligible action uses the normal classifier unless
  an existing denial limit is active, including the 2-consecutive-unavailable
  guard below. Other actions needing classification still ask while that review
  runs. A valid decision (including a block) restores normal reviews. Another
  service failure doubles the pause up to five minutes. There are no background
  checks.
- Separately, after **2 consecutive unavailable** results (classifier API
  failures, an oversized transcript, or a failed prompt build), later calls skip
  the known-broken classifier and go directly to manual approval, even after the
  30-second pause. The first unavailable result already asks; the threshold
  avoids repeatedly waiting for classifier retries. Rejecting the prompt leaves
  this guard active; approving a fallback, allowing an action, or switching
  modes clears the consecutive counters.

The pause applies to Auto Mode classifier reviews in the CLI and ACP scheduler
paths, for the current session and model configuration; hosted `qwen serve`
AUTO classification calls the classifier directly and is not covered yet. An
unchanged model route keeps the pause across authentication refreshes.
Switching approval modes resets it. Existing manual approval rules and denial
limits still apply; the pause never authorizes an action.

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
- The configured classifier model (`permissions.autoMode.classifier.stage1Model`,
  `stage2Model`, or `/model --fast`) is no longer available or not registered
  under `modelProviders`.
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

Common causes are the **3-consecutive-block** or **2-consecutive-unavailable**
guard, or the 30-second classifier service pause. Approve or reject the prompt
as you normally would. Approving a fallback resets the consecutive denial
counters, but doesn't end a service pause.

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
- **MCP metadata relies on the server.** Only grant trust to servers you
  control or have verified. Auto reviews tools added under server-wide
  trust unless they meet the named read-only criteria above.
  With `permissions.autoMode.mcp.forwardArguments: false`, the classifier
  sees only the tool name. Expect most MCP calls it reviews to be blocked.

## FAQ

**Does Auto Mode send my code to a third party?**

Auto Mode sends classification requests to the endpoint configured for each
active stage: `stage1Model` / `stage2Model` when configured, otherwise your
fast model, and your main session model when no override/fast model is set
or when a Stage 1 timeout triggers the main-model review. Configure every
effective stage model (including the session model if fallback can run)
with your self-hosted endpoint if classification must stay there. Fallback
uses the same filtered context; it does not add tool results or full
conversation contents.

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
