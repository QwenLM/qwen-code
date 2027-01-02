# Headless Mode

Headless mode allows you to run Qwen Code programmatically from command line
scripts and automation tools without any interactive UI. This is ideal for
scripting, automation, CI/CD pipelines, and building AI-powered tools.

## Overview

The headless mode provides a headless interface to Qwen Code that:

- Accepts prompts via command line arguments or stdin
- Returns structured output (text or JSON)
- Supports file redirection and piping
- Enables automation and scripting workflows
- Provides consistent exit codes for error handling
- Can resume previous sessions scoped to the current project for multi-step automation

## Basic Usage

### Direct Prompts

Use the `--prompt` (or `-p`) flag to run in headless mode:

```bash
qwen --prompt "What is machine learning?"
```

### Stdin Input

Pipe input to Qwen Code from your terminal:

```bash
echo "Explain this code" | qwen
```

### Combining with File Input

Read from files and process with Qwen Code:

```bash
cat README.md | qwen --prompt "Summarize this documentation"
```

### Resume Previous Sessions (Headless)

Reuse conversation context from the current project in headless scripts:

```bash
# Continue the most recent session for this project and run a new prompt
qwen --continue -p "Run the tests again and summarize failures"

# Resume a specific session ID directly (no UI)
qwen --resume 123e4567-e89b-12d3-a456-426614174000 -p "Apply the follow-up refactor"
```

> [!note]
>
> - Session data is project-scoped JSONL under `~/.qwen/projects/<sanitized-cwd>/chats`.
> - Restores conversation history, tool outputs, and chat-compression checkpoints before sending the new prompt.

## Run a Persistent Goal

Headless mode accepts `/goal` as the entire prompt. Goal state is stored with the session, so use `--continue` or `--resume <sessionId>` to inspect or control the same Goal from a later process. This requires `general.chatRecording` to remain enabled (the default).

```bash
# Create a Goal and start its worker
qwen -p "/goal Finish the release checklist"

# Inspect its saved state in the same session
qwen --continue -p "/goal"
```

Use the same `qwen --continue -p "<control>"` pattern for the other operations:

| Control                              | Behavior                                                                                 |
| ------------------------------------ | ---------------------------------------------------------------------------------------- |
| `/goal`                              | Report the stored state without calling the model.                                       |
| `/goal <objective>` or `/goal set …` | Create or replace the Goal and start headless Goal work.                                 |
| `/goal edit <objective>`             | Revise a non-completed Goal; work starts immediately when the resulting state is active. |
| `/goal pause`                        | Pause an active Goal without calling the model.                                          |
| `/goal resume`                       | Resume an eligible Goal and start headless Goal work.                                    |
| `/goal clear`                        | Clear the Goal without confirmation or a model call.                                     |

A Goal is only as good as its completion condition. See [Goals](./goals.md) for what the verifier can and cannot judge, and use `qwen -p "/goal-draft <intent>"` to have the objective drafted before you set it.

Runtime-scheduled Goal continuation segments do not count against `--max-session-turns`, but real user prompts still do. Explicit `--max-wall-time` and `--max-tool-calls` budgets continue to apply; exceeding either pauses active Goal work before the run exits with the budget-specific error.

With `--output-format stream-json`, each Goal status change emits a `stream_event` whose `event.type` is `goal_state`. This state event is emitted even without `--include-partial-messages`. The `active_goal` event that used to follow it as a compatibility projection is no longer emitted; automation reads `goal_state`.

> [!note]
>
> This behavior applies to standard headless CLI runs. ACP-driven sessions (IDE integrations, Web Shell) drive the same Goal runtime through the `sessionGoalControl` extension method, and receive each status change as a `session/update` notification carrying `_meta.goalState` instead of a `goal_state` stream event.

## Customize the Main Session Prompt

You can change the main session system prompt for a single CLI run without editing shared memory files.

### Override the Built-in System Prompt

Use `--system-prompt` to replace Qwen Code's built-in main-session prompt for the current run:

```bash
qwen -p "Review this patch" --system-prompt "You are a terse release reviewer. Report only blocking issues."
```

### Append Extra Instructions

Use `--append-system-prompt` to keep the built-in prompt and add extra instructions for this run:

```bash
qwen -p "Review this patch" --append-system-prompt "Be terse and focus on concrete findings."
```

You can combine both flags when you want a custom base prompt plus an extra run-specific instruction:

```bash
qwen -p "Summarize this repository" \
  --system-prompt "You are a migration planner." \
  --append-system-prompt "Return exactly three bullets."
```

### Choose an Output Style

Use `--output-style` to pick an [output style](./output-styles) — built-in or custom — for this run. A style is a named block of instructions layered onto the built-in prompt that changes how the answer is written — `Concise` leads with the result and drops preamble and narration, `Proactive` starts working instead of proposing, `Explanatory` adds short notes about the codebase along the way. It overrides the `general.outputStyle` setting; `default` selects no style.

```bash
qwen -p "Why does the build fail on Windows?" --output-style Concise
```

> [!note]
>
> - `Learning` asks you to write part of the code and waits for a reply, so it is skipped in headless runs.
> - An unknown style name prints a warning and the run continues with the default style.
> - `--output-style` has no effect when `--system-prompt` or `QWEN_SYSTEM_MD` replaces the built-in prompt — a style is only layered onto the built-in prompt.

> [!note]
>
> - `--system-prompt` applies only to the current run's main session.
> - Loaded memory and context files such as `QWEN.md` are still appended after `--system-prompt`.
> - `--append-system-prompt` is applied after the built-in prompt and loaded memory, and can be used together with `--system-prompt`.

### Choose the Reasoning Effort

Use `--reasoning-effort` to request a tier for one headless run.

```bash
qwen --reasoning-effort low -p "Review this change"
qwen --model example-model --reasoning-effort high -p "Prove the invariant"
```

Pass one of `low`, `medium`, `high`, `xhigh` or `max` with `-p`, a positional prompt or piped text. Available tiers depend on the model. The flag cannot be repeated or combined with `-i`, `--acp` or `--input-format stream-json`.

The selection overrides your saved effort or thinking-off preference for main requests in this run. It leaves your settings, independent thinking budgets and auxiliary work such as context compaction unchanged. Omit the flag to use the usual defaults and preferences.

This option supports OpenAI-compatible Chat Completions and Qwen OAuth. Qwen Code checks declared and built-in capabilities and passes the requested tier through for undeclared custom models. It skips incompatible fallback routes. Invalid declarations, unsupported tiers, system locks and conflicting provider controls prevent dispatch.

For the same budget field, `extra_body` takes precedence over `samplingParams` and generation defaults. On OpenRouter, `reasoning.max_tokens` conflicts with an explicit effort.

With JSON or stream-json output, `system/init` reports the explicit tier validated at startup in `reasoning_effort`. Before sending each main request, Qwen Code rejects any provider mapping that drops or changes the tier. Only the backend determines how it is used.

## Output Formats

Qwen Code supports multiple output formats for different use cases:

### Text Output (Default)

Standard human-readable output:

```bash
qwen -p "What is the capital of France?"
```

Response format:

```
The capital of France is Paris.
```

The run prints each reply as soon as its turn ends. Most runs have one turn. A run that waits for background work, or works on a [Goal](./goals.md), can have several, and prints the replies one after the other. With [`--json-schema`](./structured-output.md), only the validated value is printed.

After printing the last reply, the CLI may still wait for managed memory work before exiting. See [Managed Memory Completion](#managed-memory-completion).

### JSON Output

Returns structured data as a JSON array. All messages are buffered and output together with the terminal result. This format is ideal for programmatic processing and automation scripts.

The JSON output is an array of message objects. The output includes multiple message types: system messages (session initialization), assistant messages (AI responses), and result messages (execution summary).

#### Example Usage

```bash
qwen -p "What is the capital of France?" --output-format json
```

Output (with the terminal result):

```json
[
  {
    "type": "system",
    "subtype": "session_start",
    "uuid": "...",
    "session_id": "...",
    "model": "qwen3-coder-plus",
    ...
  },
  {
    "type": "assistant",
    "uuid": "...",
    "session_id": "...",
    "message": {
      "id": "...",
      "type": "message",
      "role": "assistant",
      "model": "qwen3-coder-plus",
      "content": [
        {
          "type": "text",
          "text": "The capital of France is Paris."
        }
      ],
      "usage": {...}
    },
    "parent_tool_use_id": null
  },
  {
    "type": "result",
    "subtype": "success",
    "uuid": "...",
    "session_id": "...",
    "is_error": false,
    "terminal_reason": "completed",
    "duration_ms": 1234,
    "result": "The capital of France is Paris.",
    "usage": {...}
  }
]
```

### Stream-JSON Output

Stream-JSON format emits JSON messages immediately as they occur during execution, enabling real-time monitoring. This format uses line-delimited JSON where each message is a complete JSON object on a single line.

```bash
qwen -p "Explain TypeScript" --output-format stream-json
```

Output (streaming as events occur):

```json
{"type":"system","subtype":"session_start","uuid":"...","session_id":"..."}
{"type":"assistant","uuid":"...","session_id":"...","message":{...}}
{"type":"result","subtype":"success","uuid":"...","session_id":"...","is_error":false,"terminal_reason":"completed"}
```

#### Terminal Reasons (`terminal_reason`)

JSON and stream-JSON `result` messages include an optional `terminal_reason` string identifying why the turn ended. It can be absent, for example on results from older CLIs; callers should tolerate missing or unfamiliar values.

- **Non-error completions (`is_error: false`):** `completed`, `model_refusal`, `hook_stopped`, `tool_ended_turn`, `session_token_limit`, `user_prompt_blocked`
- **Error terminations (`is_error: true`):** `max_tokens`, `max_turns`, `loop_detected`, `prompt_too_long`, `api_error`, `budget_exceeded`, `cancelled`, `structured_output_missing`, `execution_error`

For one-shot runs, an unrecovered output limit on the final foreground answer sets `terminal_reason` to `max_tokens` and `is_error` to `true`. A content-filtered response uses `model_refusal` and keeps `is_error` set to `false`.

When combined with `--include-partial-messages`, additional stream events are emitted in real-time (message_start, content_block_delta, etc.) for real-time UI updates.

For JSON and stream-JSON output, textual `tool_result.content` values are
bounded to 65,536 UTF-8 bytes after JSON string serialization. Oversized
values are emitted as deterministic head/tail previews. The same bound applies
to persistent stream-JSON sessions, SDK transports, subagent tool results, and
Dual Output. Text mode prints no tool results, and retains only the bounded
preview internally. This limit does not cap an entire JSON session, JSONL
event, tool input, or partial message.

```bash
qwen -p "Write a Python script" --output-format stream-json --include-partial-messages
```

### The last message is the result

Once a one-shot run has started, its JSON or stream-JSON output ends with its `result`, also when the run does not finish. Errors during startup, such as an invalid setting, are only on stderr. The turn limit has the subtype `error_max_turns`; an exceeded run budget and an interruption (Ctrl-C or SIGTERM) have `error_during_execution`. The reason is also on stderr, and the [exit code](../support/troubleshooting.md#exit-codes) tells these endings apart.

Read the output to the end, because a `result` can also appear earlier: for a subagent that failed or, in stream-JSON output, for a message that a `SessionStart` hook put before the prompt. Only the last one is the result of the run. A signal that arrives after it was written, while the run waits for [memory work](#managed-memory-completion), changes only the exit code.

If the model returned no text at all, the run says so on stderr. The exit code stays `0`, because the work may have been done with tools.

### Truncated responses

A one-shot headless run exits with code `1` if its final answer is cut off
by the model’s output token limit and automatic recovery does not complete
the answer. In text mode, the CLI reports
`Response truncated due to token limits.` on stderr. Any partial answer
from the final foreground turn goes to stdout. A cut-off reply to a
background task is not printed and does not change the exit code. With
`--json-schema`, stdout stays empty in text mode. JSON and stream-JSON report the same
message in a terminal `result` with `is_error: true` and
`subtype: error_during_execution`. A successfully recovered answer exits
with code `0`.

In a reusable stream-JSON session, truncation emits one error result for the
affected user request or resumed turn. The session can still process the next
input message.

### Background Work

A one-shot run does not end while work that it started is still going on. When such work ends after the model has answered, the model gets a notice and one more turn. In text output its reply is printed after the earlier ones; in JSON and stream-JSON output the last reply is the `result`.

- **Background agents and workflows** are waited for until they are done.
- **Background shell commands** are waited for until they exit, for at most 10 minutes each. Only time in which the run has nothing else to do counts: not while the model answers or uses a tool, while a background agent or workflow works, or while a scheduled task is still to come. The model is told to stop servers and watchers before it answers.
- **Monitors** are followed until their command exits or they reach their silence timeout or event limit, for at most 10 minutes each, counted in the same way. Each event gives the model another turn. If a monitor keeps printing, at least 10 seconds pass between such turns, and the next one gets all events of that time together. The model is told to stop a monitor as soon as it needs no more events.

A command or monitor that reaches the 10 minutes is stopped, the model gets a notice and one more turn, and stderr names it. The exit code does not change.

A command or monitor started while processing a `SessionStart` message keeps running for the prompt that follows, and the run waits for it after the model answers. If the prompt returns locally or the hook message fails, the run stops the remaining ones and reports their final status before the result.

In JSON and stream-JSON output, each background agent, command and monitor has a `task_started` and a `task_notification` system message, and each event of a monitor has a `task_notification` with the status `running`. A command or monitor that the model stops itself starts no further turn.

To limit the whole run, use `--max-wall-time`. When the run is cancelled, reaches a limit or ends with a `structured_output` call, it stops its background work at once.

### Managed Memory Completion

Pending managed memory work does not delay the terminal `result` message in JSON or stream-JSON output. After writing its terminal output (a result message in JSON formats, or the last reply or error in text output), the CLI normally waits for tracked extraction, dreaming, and scheduled skill-review tasks before finishing the invocation. A one-shot process may therefore remain running after its output is written. In a reusable stream-JSON session, the next serialized turn can also wait for those tasks while stdin remains open.

Normal EOF in `--input-format stream-json` releases the session's memory-wait grace signal: a wait already underway in the current turn stops waiting (its task stays tracked), and the remaining turns complete without a memory bound. When that work settles, the final retained-memory drain gets one fresh 5000 ms grace period; on expiry the CLI stops waiting for memory without cancelling foreground work or changing an already emitted result. The grace period is not measured from EOF and is not consumed by foreground work — a foreground turn still completes even if it runs past any fixed interval. This is not a 5-second limit on the whole shutdown: foreground work, output flushing, recording, and other cleanup can take longer. One-shot invocations have no session EOF moment. Their failure and cancellation terminals each get a 5000 ms window; a successful one-shot instead waits for the memory writes its turn started and is bounded only by the run's own abort, matching the base behavior. Sessions whose stdin remains open wait within their turns under the session's grace signal.

Cancellation and run-budget aborts stop this wait, including when they arrive after terminal output has been written; session-turn-cap exits also do not wait. Stopping the wait does not cancel the underlying memory tasks. In a reusable session, unfinished tasks remain tracked for a later wait while the process is alive. This is best-effort completion: process exit may abandon unfinished memory updates, and they are not automatically resumed in a later process. Neither receiving a result nor reaching the EOF deadline guarantees that all memory writes have completed. No replacement result is emitted if one was already written, so consumers should also check the invocation outcome or process exit status. Independently scheduled memory metadata migration is outside this tracked task list and is cancelled when the invocation's `Config` shuts down.

The result's `usage` in both JSON formats, and `stats` in successful JSON output, capture telemetry while the result is prepared and emitted. They can include managed-memory usage already recorded, but omit usage recorded afterward. Finishing pending memory work does not update the emitted result. These totals therefore do not guarantee complete token or API accounting for the invocation; an earlier result does not reduce actual model usage or cost.

### Input Format

The `--input-format` parameter controls how Qwen Code consumes input from standard input:

- **`text`** (default): Standard text input from stdin or command-line arguments
- **`stream-json`**: JSON message protocol via stdin for bidirectional communication

> **Note:** Stream-json input mode is currently under construction and is intended for SDK integration. It requires `--output-format stream-json` to be set. Send an `initialize` control request before the first message to receive `can_use_tool` requests for calls that need approval. Without it, such calls are declined, as in a `qwen -p` run.

### File Redirection

Save output to files or pipe to other commands:

```bash
# Save to file
qwen -p "Explain Docker" > docker-explanation.txt
qwen -p "Explain Docker" --output-format json > docker-explanation.json

# Append to file
qwen -p "Add more details" >> docker-explanation.txt

# Pipe to other tools
qwen -p "What is Kubernetes?" --output-format json | jq -r '.[-1].result'
qwen -p "Explain microservices" | wc -w
qwen -p "List programming languages" | grep -i "python"

# Stream-JSON output for real-time processing
qwen -p "Explain Docker" --output-format stream-json | jq '.type'
qwen -p "Write code" --output-format stream-json --include-partial-messages | jq '.event.type'
```

## Configuration Options

Key command-line options for headless usage:

| Option                       | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Example                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| `--prompt`, `-p`             | Run in headless mode                                                                                                                                                                                                                                                                                                                                                                                                                                         | `qwen -p "query"`                                                        |
| `--output-format`, `-o`      | Specify output format (text, json, stream-json)                                                                                                                                                                                                                                                                                                                                                                                                              | `qwen -p "query" --output-format json`                                   |
| `--input-format`             | Specify input format (text, stream-json)                                                                                                                                                                                                                                                                                                                                                                                                                     | `qwen --input-format text --output-format stream-json`                   |
| `--include-partial-messages` | Include partial messages in stream-json output                                                                                                                                                                                                                                                                                                                                                                                                               | `qwen -p "query" --output-format stream-json --include-partial-messages` |
| `--system-prompt`            | Override the main session system prompt for this run                                                                                                                                                                                                                                                                                                                                                                                                         | `qwen -p "query" --system-prompt "You are a terse reviewer."`            |
| `--append-system-prompt`     | Append extra instructions to the main session system prompt for this run                                                                                                                                                                                                                                                                                                                                                                                     | `qwen -p "query" --append-system-prompt "Focus on concrete findings."`   |
| `--output-style`             | Output style for this run (`Concise`, `Proactive`, `Explanatory`, `Learning`, a custom style's name, or `default` for none); overrides `general.outputStyle`                                                                                                                                                                                                                                                                                                 | `qwen -p "query" --output-style Concise`                                 |
| `--debug`, `-d`              | Enable debug mode                                                                                                                                                                                                                                                                                                                                                                                                                                            | `qwen -p "query" --debug`                                                |
| `--safe-mode`                | Disable all customizations — context files, hooks, extensions, skills, MCP servers, custom subagents (only built-in subagents load), permission rules, settings-sourced approval mode overrides, memory features, cross-session messaging, LSP, and sandbox settings — to isolate problems; the CLI flags `--yolo` and `--approval-mode` still take effect. See [Troubleshooting](../support/troubleshooting). Also settable via `QWEN_CODE_SAFE_MODE=true`. | `qwen -p "query" --safe-mode`                                            |
| `--model`, `-m`              | Model to use for this run                                                                                                                                                                                                                                                                                                                                                                                                                                    | `qwen -p "query" --model qwen3-coder-plus`                               |
| `--include-directories`      | Include additional directories                                                                                                                                                                                                                                                                                                                                                                                                                               | `qwen -p "query" --include-directories src,docs`                         |
| `--yolo`, `-y`               | Auto-approve all actions                                                                                                                                                                                                                                                                                                                                                                                                                                     | `qwen -p "query" --yolo`                                                 |
| `--approval-mode`            | Set approval mode (`plan`, `default`, `auto-edit`, `auto`, `yolo`)                                                                                                                                                                                                                                                                                                                                                                                           | `qwen -p "query" --approval-mode auto-edit`                              |
| `--continue`                 | Resume the most recent session for this project                                                                                                                                                                                                                                                                                                                                                                                                              | `qwen --continue -p "Pick up where we left off"`                         |
| `--resume [sessionId]`       | Resume a specific session (or choose interactively)                                                                                                                                                                                                                                                                                                                                                                                                          | `qwen --resume 123e... -p "Finish the refactor"`                         |
| `--max-session-turns`        | Cap the number of user/model/tool turns in the run                                                                                                                                                                                                                                                                                                                                                                                                           | `qwen -p "..." --max-session-turns 30`                                   |
| `--max-wall-time`            | Wall-clock budget; accepts `90` (s), `30s`, `5m`, `1h`, `1.5h`                                                                                                                                                                                                                                                                                                                                                                                               | `qwen -p "..." --max-wall-time 10m`                                      |
| `--max-tool-calls`           | Cumulative tool-call budget for the run                                                                                                                                                                                                                                                                                                                                                                                                                      | `qwen -p "..." --max-tool-calls 50`                                      |

For complete details on all available configuration options, settings files, and environment variables, see the [Configuration Guide](../configuration/settings).

### Tool approval in one-shot runs

A `qwen -p` run without `--input-format stream-json` has nobody to ask, so a call that needs approval is declined and the run goes on. It starts in Ask Permissions (`default`), in which reading the workspace needs no approval. Allow other calls with rules in [`permissions.allow`](../configuration/settings.md#permissions) or `--allowed-tools`, or choose another mode with `--approval-mode` or [`tools.approvalMode`](../configuration/settings.md#tools):

```bash
# Runs the tests, and still declines other commands that change something
qwen -p "Run the tests and explain the failures" --allowed-tools 'Shell(npm test)'

# Lets the classifier decide about calls that need approval
qwen -p "Summarize the open issues of this repository" --approval-mode auto
```

- **Shell commands** that only read inside the workspace, such as `git status` or `cat README.md`, run without a rule. Any other command needs one, such as `Shell(npm test)`. Commands for the [`monitor` tool](../../developers/tools/monitor.md), such as `tail -f app.log`, are decided in the same way. In Ask Permissions, a command that writes files also needs the rules `Edit` and `WriteFile`. In an untrusted folder, with `--safe-mode` and in the [tool execution sandbox](./sandbox.md), the model gets neither the shell tool nor the monitor tool unless a rule names it.
- **File edits** need a rule in Ask Permissions and Auto.

- **Subagents** start without a rule and always use the mode of the run, whatever their definition names. Each call of an in-process subagent is checked like a call of the main agent, while an external executor handles its own tool approvals. A definition with an external `executor`, `mcpServers` or `hooks` starts programs, so it needs a rule such as `Agent(name)`. Creating a Git worktree with `isolation: worktree` or launching in another worktree with `working_dir` also needs approval.
- **Skills** load without a rule if they have neither `allowedTools` nor `hooks`. Others need a rule such as `Skill(name)`, and so do custom commands and MCP prompts that the model calls.
- **Auto-Edit** approves file edits only. Web fetches and searches, reading files outside the workspace, scheduled tasks and messages to other agents need a rule, as in Ask Permissions.
- In **Auto**, the classifier judges the other calls that need a rule here, and in **YOLO** they are approved.

### Tool schemas in small context windows

`--max-tool-calls 0` limits tool execution; it does not remove tool schemas from
the model request. `--safe-mode` also keeps built-in tools and ignores the
settings-sourced `tools.eager` allowlist, so it is not a text-only mode.

Outside safe or bare mode, use [`tools.eager`](../configuration/settings#tools)
to defer unlisted, non-exempt tool schemas. An empty list defers all non-exempt
eager tools, but exempt tools and other schema-reveal paths can still contribute
to the request. With safe mode enabled, use `--exclude-tools <name,...>` to remove
unneeded built-in tools instead. Exclusions disable those tools, rather than
keeping them available through deferred discovery. Recheck the tool names and
resulting request after upgrading; the built-in set can change between releases.

Budget the complete serialized input, including system instructions, history and
tool schemas, together with the requested output. Deferral and output limits do
not guarantee that the input fits: an oversized initial request can still be
rejected before generation. Do not rely on a schema-size preflight warning to
establish compatibility with a provider's context limit.

## Safety in unattended runs

Headless / CI runs combined with `--yolo` (or `--approval-mode=yolo`) auto-approve every tool call, including `shell`, `write`, and `edit`. **`--yolo` does not enable a sandbox** — those tools run at the host process's privilege level. When Qwen Code detects this combination with no sandbox configured, it prints a one-line warning to stderr at startup. Suppress the warning with `QWEN_CODE_SUPPRESS_YOLO_WARNING=1` once you've reviewed the trade-off.

### What the repository can start

Outside the Docker and Podman whole-CLI sandboxes, a `qwen -p` run, a piped prompt and stream-JSON input start what the repository brings along in every approval mode:

- MCP servers from `.mcp.json` and `.qwen/settings.json`. Calls to their tools are decided like all others, so in Ask Permissions they need a rule such as `mcp__<server>` or the server's `trust` setting.
- Hooks from `.qwen/settings.json`. A hook can also approve calls.

Together with `tools.approvalMode`, which the repository's settings can also set, this means that a repository you cloned can run programs with your privileges on the first `qwen -p`. To prevent that:

- **Enable [folder trust](../configuration/trusted-folders.md)**, which is off by default. In a folder that you have not trusted, the repository's settings and hooks are ignored and no MCP server starts.
- Pass `--safe-mode` to ignore the repository's configuration, and your own hooks and MCP servers too, for one run.
- Reject single items: `qwen mcp reject <name>` for a server, or the approval prompt of an interactive session for a server or the hooks. Whatever you rejected stays off in later runs, also after it changed, and the run names it on stderr. The decision counts for that folder only, not for another clone of the repository.

Docker and Podman whole-CLI sandboxes use the existing project approval rules. In a container without a TTY, an unattended run lists project MCP servers skipped for lack of approval on stderr. Pipe the prompt into `qwen` to see this notice when launching from a terminal. When folder trust is enabled inside the sandbox, unattended project hooks also require trust in the target folder.

### Run-level budgets

Qwen Code can abort an unattended run when it crosses one of the following thresholds. Each is `-1` (unlimited) by default; setting any one is enough to bound runaway behavior. They are enforced cooperatively against the same `AbortController` that already carries SIGINT, so a budget abort emits a structured `FatalBudgetExceededError` (exit code **55**) — distinct from the turn-cap exit code 53 and SIGINT's 130 so CI scripts can branch on the reason.

| Flag                  | Settings key               | What it bounds                                                                                                                                                                                                |
| --------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--max-wall-time`     | `model.maxWallTimeSeconds` | Wall-clock duration of the whole run. Flag accepts `90` (s), `30s`, `5m`, `1h`, `1.5h` (fractional units supported). Minimum 1s — sub-second values are rejected as typos. Settings is seconds.               |
| `--max-tool-calls`    | `model.maxToolCalls`       | Cumulative top-level tool calls dispatched by the main run loop (counts successes _and_ failures — the model still consumes tokens on errors). See "Scope" below for subagent / structured-output exemptions. |
| `--max-session-turns` | `model.maxSessionTurns`    | Number of user/model/tool turns; pre-existing. Exits with code 53 on overrun (distinct from budget exit 55).                                                                                                  |

#### Scope

- **`--max-tool-calls` counts top-level dispatches only.** When the model calls the `agent` tool, the dispatch counts as **1**; inner tool calls performed by the spawned subagent are **not** counted. A model that funnels work through subagents can do unbounded inner work under a small top-level budget. Combine with `--exclude-tools agent` if you need a tighter cap.
- **`structured_output` is exempt from `--max-tool-calls`.** Under `--json-schema`, the model's terminal `structured_output` call is the "I'm done" contract, not real work — it doesn't count against `--max-tool-calls` so a budget-edge completion isn't aborted as a false positive. The exemption is unconditional (including failed Ajv validations), so a model stuck in a malformed-output retry loop is NOT bounded by `--max-tool-calls`; combine with `--max-session-turns` or `--max-wall-time` to cap retries.
- **`structured_output` is NOT exempt from `--max-session-turns`.** That counter is pre-existing and bumps for every turn including the terminal contract. Size `--max-session-turns` to `N+1` if you want to allow `N` real-work turns under `--json-schema`.
- **Single-shot vs `--input-format stream-json`:** in stream-json input mode the daemon resets the budget counters at the start of every user message; the budget is per-message, not per-process.
- **`qwen serve` / ACP sessions:** the daemon ACP session path does NOT currently consult `--max-wall-time` / `--max-tool-calls` from settings.json. These budgets only apply to single-shot `qwen -p` runs and to `--input-format stream-json` sessions. (`qwen serve` does emit the YOLO-no-sandbox warning at boot if `tools.approvalMode: 'yolo'` is set in settings.)

### Recommended combinations

- **Trusted, isolated environment (ephemeral CI runner, container):** `qwen -p "..." --yolo --max-session-turns N --max-wall-time 10m --output-format json`. Pin a turn budget and a wall-clock budget so a stuck agent can't burn through your CI minutes, and capture `--output-format json` for post-run usage / tool-call auditing.
- **Local machine or shared infra:** also pass `--sandbox` (or set `QWEN_SANDBOX=1`) so shell / write / edit tools run inside the sandbox image.
- **Long-running CI with retry-on-rate-limit:** combine `QWEN_CODE_UNATTENDED_RETRY=1` with `--max-wall-time`. The retry env keeps the run alive past transient 429 / 529 responses; the wall-clock budget ensures a persistently-failing provider can't extend the job indefinitely.
- **Bounded auditing / exploration:** for read-only tasks, `--max-tool-calls 25` caps how aggressively the model can grep / read. Combine with `--exclude-tools shell,write,edit` to make the bound meaningful.

## Examples

### Code review

```bash
cat src/auth.py | qwen -p "Review this authentication code for security issues" > security-review.txt
```

### Generate commit messages

```bash
result=$(git diff --cached | qwen -p "Write a concise commit message for these changes" --output-format json)
echo "$result" | jq -r '.[-1].result'
```

### API documentation

```bash
result=$(cat api/routes.js | qwen -p "Generate OpenAPI spec for these routes" --output-format json)
echo "$result" | jq -r '.[-1].result' > openapi.json
```

### Batch code analysis

```bash
for file in src/*.py; do
    echo "Analyzing $file..."
    result=$(cat "$file" | qwen -p "Find potential bugs and suggest improvements" --output-format json)
    echo "$result" | jq -r '.[-1].result' > "reports/$(basename "$file").analysis"
    echo "Completed analysis for $(basename "$file")" >> reports/progress.log
done
```

### PR code review

```bash
result=$(git diff origin/main...HEAD | qwen -p "Review these changes for bugs, security issues, and code quality" --output-format json)
echo "$result" | jq -r '.[-1].result' > pr-review.json
```

### Log analysis

```bash
grep "ERROR" /var/log/app.log | tail -20 | qwen -p "Analyze these errors and suggest root cause and fixes" > error-analysis.txt
```

### Release notes generation

```bash
result=$(git log --oneline v1.0.0..HEAD | qwen -p "Generate release notes from these commits" --output-format json)
response=$(echo "$result" | jq -r '.[-1].result')
echo "$response"
echo "$response" >> CHANGELOG.md
```

### Model and tool usage tracking

```bash
result=$(qwen -p "Explain this database schema" --include-directories db --output-format json)
total_tokens=$(echo "$result" | jq -r '.[-1].stats.models // {} | to_entries | map(.value.tokens.total) | add // 0')
models_used=$(echo "$result" | jq -r '.[-1].stats.models // {} | keys | join(", ") | if . == "" then "none" else . end')
tool_calls=$(echo "$result" | jq -r '.[-1].stats.tools.totalCalls // 0')
tools_used=$(echo "$result" | jq -r '.[-1].stats.tools.byName // {} | keys | join(", ") | if . == "" then "none" else . end')
echo "$(date): $total_tokens tokens, $tool_calls tool calls ($tools_used) used with models: $models_used" >> usage.log
echo "$result" | jq -r '.[-1].result' > schema-docs.md
echo "Recent usage trends:"
tail -5 usage.log
```

## Persistent Retry Mode

When Qwen Code runs in CI/CD pipelines or as a background daemon, a brief API outage (rate limiting or overload) should not kill a multi-hour task. **Persistent retry mode** makes Qwen Code retry transient API errors indefinitely until the service recovers.

### How it works

- **Transient errors only**: HTTP 429 (Rate Limit) and 529 (Overloaded) are retried indefinitely. Other errors (400, 500, etc.) still fail normally.
- **Exponential backoff with cap**: Retry delays grow exponentially but are capped at **5 minutes** per retry.
- **Heartbeat keepalive**: During long waits, a status line is printed to stderr every **30 seconds** to prevent CI runners from killing the process due to inactivity.
- **Graceful degradation**: Non-transient errors and interactive mode are completely unaffected.

### Activation

Set the `QWEN_CODE_UNATTENDED_RETRY` environment variable to `true` or `1` (strict match, case-sensitive):

```bash
export QWEN_CODE_UNATTENDED_RETRY=1
```

> [!important]
> Persistent retry requires an **explicit opt-in**. `CI=true` alone does **not** activate it — silently turning a fast-fail CI job into an infinite-wait job would be dangerous. Always set `QWEN_CODE_UNATTENDED_RETRY` explicitly in your pipeline configuration.

### Examples

#### GitHub Actions

```yaml
- name: Automated code review
  env:
    QWEN_CODE_UNATTENDED_RETRY: '1'
  run: |
    qwen -p "Review all files in src/ for security issues" \
      --output-format json \
      --yolo > review.json
```

#### Overnight batch processing

```bash
export QWEN_CODE_UNATTENDED_RETRY=1
qwen -p "Migrate all callback-style functions to async/await in src/" --yolo
```

#### Background daemon

```bash
QWEN_CODE_UNATTENDED_RETRY=1 nohup qwen -p "Audit all dependencies for known CVEs" \
  --output-format json > audit.json 2> audit.log &
```

### Monitoring

During persistent retry, heartbeat messages are printed to **stderr**:

```
[qwen-code] Waiting for API capacity... attempt 3, retry in 45s
[qwen-code] Waiting for API capacity... attempt 3, retry in 15s
```

These messages keep CI runners alive and let you monitor progress. They do not appear in stdout, so JSON output piped to other tools remains clean.

## Resources

- [CLI Configuration](../configuration/settings#command-line-arguments) - Complete configuration guide
- [Authentication](../configuration/auth.md) - Setup authentication
- [Commands](../features/commands) - Interactive commands reference
- [Tutorials](../quickstart) - Step-by-step automation guides
