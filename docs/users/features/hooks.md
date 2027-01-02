# Qwen Code Hooks

## Overview

Qwen Code hooks provide a powerful mechanism for extending and customizing the behavior of the Qwen Code application. Hooks allow users to execute custom scripts or programs at specific points in the application lifecycle, such as before tool execution, after tool execution, at session start/end, and during other key events.

Hooks are enabled by default. You can temporarily disable all hooks by setting `disableAllHooks` to `true` in your settings file (at the top level, alongside `hooks`):

```json
{
  "disableAllHooks": true,
  "hooks": {
    "PreToolUse": [...]
  }
}
```

This disables all hooks without deleting their configurations. `disableAllHooks` can be changed without restarting: the interactive CLI and daemon (`qwen serve`) stop or resume hook execution for their live sessions when the settings file changes. If the session started with hooks off, enabling builds them on the same wiring as startup. Unapproved workspace hooks stay withheld until that exact block is approved or explicitly trusted—enabling never manufactures an approval.

### Disabling individual hooks

Add `"enabled": false` to a command, HTTP, or prompt hook to keep that entry configured but non-executing. Toggling `"enabled"` or `hooks.disabled` in `.qwen/settings.json` preserves existing project-hook approval because the executable commands are unchanged. To disable hooks persistently across restarts (including unnamed hooks injected or rewritten by other tools), add the hook's `name` or its stable `hookKey` to `hooks.disabled` in `settings.json`:

```json
{
  "hooks": {
    "disabled": ["audited-shell", "v1:PreToolUse:Bash:0ae4d415c175df71"],
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "name": "audited-shell",
            "command": "bash /opt/team/scripts/audit-named.sh"
          },
          {
            "type": "command",
            "command": "bash /Users/someone/scripts/audited-shell.sh"
          }
        ]
      }
    ]
  }
}
```

Keys have the form `v1:<Event>:<matcher-or-*>:<16 hex chars>`. In the example above, `"audited-shell"` matches the named hook by name, and `"v1:PreToolUse:Bash:0ae4d415c175df71"` is the exact key of the unnamed command hook. Lists from user, system and approved project settings are UNION-merged; an extension cannot silence hooks through them. A project scope's disabled entries only apply to its own hooks and cannot silence a user or system hook. Runtime session hooks (including SDK and skill hooks) also respect these entries; `/clear` resets their breaker and deduplicated failure notices. Enabling an entry persistently disabled by settings requires changing the setting and reloading, rather than a transient in-memory override.

The command/HTTP/prompt parts of the hook identify it; cosmetic fields such as descriptions and status messages do not affect the key. Environment-expanded command text and exec arguments use the configured literal form when available, so the same identity works across machines. Two hooks differing only by `if` or `onFailure` share this `v1` key: disabling it disables both variants. Give such hooks distinct names when you need to target them individually. Use `/hooks` (the hook detail view or non-interactive `/hooks list`) to inspect the key of a configured hook, view on-demand health diagnosis in the detail view, and distinguish a persistent settings disable from a transient in-memory disable.

## What are Hooks?

Hooks are user-defined scripts or programs that are automatically executed by Qwen Code at predefined points in the application flow. They allow users to:

- Monitor and audit tool usage
- Enforce security policies
- Inject additional context into conversations
- Customize application behavior based on events
- Integrate with external systems and services
- Modify tool inputs or responses programmatically

### Browsing your hooks

Run `/hooks` to open a browser of configured and session hooks. It moves from events to matchers to the individual hooks under a matcher; events without matcher support go straight to their hooks. A hook's details show its type, where it comes from, whether it is enabled, its command, URL or prompt, and, when they are set, its timeout, status message, `if` condition and whether it runs once or in the background. A command hook in exec form is shown with its arguments. Ink marks a command hook whose `args` is not a list of strings as skipped in the handler list. Hooks registered for the current session by skills or the SDK are listed with the source Session.

The browser can flip one hook's persisted switch in place: press Space or `d` on a handler row to disable or re-enable it, and the dialog reports where the entry was written and anything that still disables the hook. Session hooks cannot be toggled, and a hook disabled by `"enabled": false` in its own definition is reported as such rather than silently re-enabled. Adding a hook or changing its command, URL or prompt still means editing `settings.json`. The browser does re-read it. Opening the interactive menu reloads hook definitions from the user, workspace and system (System and SystemDefaults) settings files used by this session, including when the session runs in a worktree, so definitions you added, changed or removed since the session started take effect without a restart. If the user or workspace file cannot be read or parsed, both previous settings snapshots and the running hooks are retained, the files are left untouched, and an error is shown. If a system settings file cannot be read or parsed, the hooks from the system files stay as they were, your other edits still take effect, the file is left untouched, and an error names it.

### Managing hooks without opening a settings file

The same actions are available as subcommands, in the conversation and from a shell:

- `/hooks doctor` (or `qwen hooks doctor`) reports every hook whose health is broken or warning, with a pasteable disable command and, when a hook can be uniquely named, a remove command.
- `/hooks disable <target>` and `/hooks enable <target>` persist one hook's switch in `hooks.disabled`; `--broken` disables every broken hook and `--all` writes the `disableAllHooks` switch. `qwen hooks disable|enable` also accept `--scope user|workspace`.
- `/hooks remove <target> --scope user|workspace` (or `qwen hooks remove <target>`) deletes exactly one hook definition from the settings file that owns it. System-scope hooks are administrator-owned and are refused.
- `qwen hooks list` prints one stable key per hook with its scope, event, matcher, state and health; `--json` emits one JSON object per hook and `--broken` keeps only hooks with findings.

A target is a hook's full key, a unique key prefix, or a unique hook name. The key is stable across machines because it hashes the literal command as written, not its environment-expanded value. Disabling writes the user scope, which is writable even in an untrusted folder; enabling clears the entry from every scope that governs that hook. A name entry that another hook still uses is kept and reported rather than deleted, and the standalone commands keep name entries because they cannot see the extension and session hooks a name may also disable.

Reloading requires this explicit menu-open action: saving a file, pulling changes or switching branches does not automatically arm new hook commands. The non-interactive `/hooks list` only displays the registry currently loaded by that process; it does not reload settings. In an interactive terminal, `/hooks list` opens the same menu as `/hooks`.

This reload covers hook definitions and their persistent enable/disable states, not hook controls or HTTP security settings. Changes to `disableAllHooks` take effect live in the interactive CLI and daemon; changes to `stopHookBlockingCap`, `security.allowedHttpHookUrls`, `security.allowPrivateNetworkHooks` and `security.folderTrust` (including trust-store entries) still require a restart. `security.folderTrust` is read from user, system and system-default settings only; a workspace file cannot enable it. Hooks registered at runtime by skills or the SDK are not affected. Project hooks from a project's `.qwen/settings.json` run with either authority, in every mode: your **approval of the exact configuration** (see [Approving project hooks](#approving-project-hooks)) or **explicit folder trust** (enable `security.folderTrust.enabled` in user settings and trust the directory, or grant workspace trust through your IDE). An approved block runs even with the folder-trust feature off. While a block awaits its first decision it is withheld and the interactive approval dialog asks; when the folder is also untrusted the session shows a startup warning and the `/hooks` browser lists the block as disabled (untrusted). With `security.folderTrust.enabled` on and the folder untrusted, workspace settings do not load at all, so the dialog cannot appear — trust the folder first. Settings-file hooks are registered once at startup, so an IDE trust change does not retroactively arm or silence them — reopen the `/hooks` menu or restart to apply it. Non-interactive sessions (`--prompt`/`-p`, piped stdin, ACP/SDK embeddings) follow the same either-or rule; there is no implicit-trust exemption. A fresh default environment with neither an approval nor a trust decision executes no repository hooks; a headless run prints one stderr line when hooks are withheld. Platform embedders record the approval in the home they manage, or enable the feature and pre-trust their directories (a single `TRUST_PARENT` entry can cover a workspace tree). A reload that changes the project hooks asks for approval again. When hooks are turned off by `disableAllHooks`, `--safe-mode` or `--bare`, none load and the browser says so at the top.

### Agent frontmatter scope

Hooks declared in an agent's frontmatter apply only to that invocation, including
its `SubagentStart` and `SubagentStop` events. They do not inherit into nested
agents or run for parents and siblings. Global settings hooks and session-wide
skill/function hooks retain their existing scope. Project-agent hooks recheck
the trust of the workspace that supplied the agent before every event.

Project skill and agent frontmatter hooks require **explicit folder trust**:
enable `security.folderTrust.enabled` in user settings and trust the directory,
or grant workspace trust through your IDE. Disabling folder trust does not
authorize frontmatter hooks, including in YOLO mode. Their instructions still
load. User and bundled frontmatter hooks keep their existing behavior.

Use `SubagentStop` for agent completion; `Stop` is not automatically remapped.
Move an agent hook to settings if it should observe the whole session.

## Hook Types

Qwen Code supports four hook executor types:

| Type       | Description                                                                                    |
| :--------- | :--------------------------------------------------------------------------------------------- |
| `command`  | Execute a shell command. Receives JSON via `stdin`, returns results via `stdout`.              |
| `http`     | Send JSON as a `POST` request body to a specified URL. Returns results via HTTP response body. |
| `function` | Directly call a registered JavaScript function (session-level hooks only).                     |
| `prompt`   | Use an LLM to evaluate hook input and return a decision.                                       |

### Command Hooks

Command hooks execute commands via child processes. Input JSON is passed through stdin, and output is returned via stdout.

In a default Web Shell session with lazy Git isolation, a `SessionStart` command normally triggers a full checkout. If the command **does not need repository files**, set `requiresCheckout` on that command, for example:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          { "type": "command", "command": "pwd", "requiresCheckout": false }
        ]
      }
    ]
  }
}
```

The hook still runs at session start in the isolated working directory. Only the boolean `false` lets it run before the full checkout. Do not use it for scripts stored in the repository or commands that read project files. Another hook or integration can still require checkout. Use `true` to require files before execution, or omit the field for the normal event-based behavior. Tool hooks already run after checkout. This setting does not change approvals or the stable disable key.

**Configuration:**

| Field              | Type                     | Required | Description                                                                                    |
| :----------------- | :----------------------- | :------- | :--------------------------------------------------------------------------------------------- |
| `type`             | `"command"`              | Yes      | Hook type                                                                                      |
| `command`          | `string`                 | Yes      | Command to execute                                                                             |
| `args`             | `string[]`               | No       | Arguments; runs `command` in exec form                                                         |
| `name`             | `string`                 | No       | Hook name (for logging)                                                                        |
| `description`      | `string`                 | No       | Hook description                                                                               |
| `timeout`          | `number`                 | No       | Timeout in seconds, default 60                                                                 |
| `async`            | `boolean`                | No       | Whether to run asynchronously in background                                                    |
| `requiresCheckout` | `boolean`                | No       | Whether this command needs a fully populated isolated worktree before execution.               |
| `env`              | `Record<string, string>` | No       | Environment variables                                                                          |
| `shell`            | `"bash" \| "powershell"` | No       | Shell to use; ignored with `args`                                                              |
| `statusMessage`    | `string`                 | No       | Status message displayed during execution                                                      |
| `onFailure`        | `"continue" \| "block"`  | No       | Action on failure: `"continue"` (default) or `"block"` (synchronous hooks on supported events) |
| `if`               | `string`                 | No       | Run only for matching tool calls                                                               |

`timeout` is in seconds for command, HTTP and prompt hooks; SDK-registered function hooks keep milliseconds. Command hook timeouts used to be written in milliseconds, so for command hooks a value of `1000` or more is still read as milliseconds and existing settings keep working. To migrate, look for command hooks whose `timeout` is `1000` or more and rewrite the value in seconds, for example `10000` as `10`. To give a command hook a timeout of 1000 seconds or more, keep writing it in milliseconds, for example `1800000` for 30 minutes. A command hook `timeout` that is not a positive number, such as `"30s"`, is ignored and the 60 second default applies. With debug logging enabled (`QWEN_DEBUG_LOG_FILE=1`), each command hook with a millisecond or ignored `timeout` is named once per session in that session's debug log.

**Example:**

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "write_file",
        "hooks": [
          {
            "type": "command",
            "command": "\"$QWEN_PROJECT_DIR/.qwen/hooks/security-check.sh\"",
            "name": "security-check",
            "timeout": 10
          }
        ]
      }
    ]
  }
}
```

`QWEN_PROJECT_DIR`, `CLAUDE_PROJECT_DIR` and `GEMINI_PROJECT_DIR` are set to the project directory in the environment of every command hook. Bash hooks read them from the environment, so double-quote them like any other shell variable, as in `"$QWEN_PROJECT_DIR/.qwen/hooks/security-check.sh"`. For cmd hooks, and for a bare `$QWEN_PROJECT_DIR` in PowerShell hooks, the variable is replaced with the quoted project directory before the command runs; `$env:QWEN_PROJECT_DIR` also works in PowerShell.

Migration: bash hooks used to have these variables replaced in the command text before the shell ran, and that replacement has been removed. A bash hook that leaves the variable unquoted in a project path containing spaces, or writes it inside single quotes such as `'$QWEN_PROJECT_DIR/hook.sh'`, must now double-quote it: `"$QWEN_PROJECT_DIR/hook.sh"`.

#### Exec form

When `args` is set, the hook runs in exec form: `command` is the executable, looked up on `PATH` unless it is a path, and it is started directly with `args` as its argument list. No shell is involved, so each element of `args` reaches the program as one argument, with spaces, quotes, `$` and backticks kept as written, and `shell` is ignored. `args: []` runs `command` in exec form with no arguments. Without `args`, `command` is a shell command line as described above.

```json
{
  "type": "command",
  "command": "node",
  "args": ["${QWEN_PROJECT_DIR}/.qwen/hooks/check.js", "--strict"]
}
```

In exec form, `${QWEN_PROJECT_DIR}`, `${CLAUDE_PROJECT_DIR}` and `${GEMINI_PROJECT_DIR}` in `command` and in each element of `args` are replaced with the current project directory as plain text, even when Qwen Code inherited the same variables from another process. A path with spaces needs no quoting. Settings still resolve other `${VAR}` and `$VAR` references from the startup environment or the user-level `.env` file. The project directory variables are exported to the hook's environment in both forms.

To keep shell execution for an existing hook that uses `args: []`, remove the `args` field.

`command` must be the executable alone. A hook with `args` whose `command` is a bare name containing a space, such as `node check.js`, cannot be found, and Qwen Code warns about it when the hooks are loaded; move the extra words into `args`. A hook whose `args` is not a list of strings is skipped with a warning.

On Windows, exec form can only start real executables such as `.exe` files. The `.cmd` and `.bat` shims that npm installs, for example in `node_modules/.bin`, need a shell: a hook whose `command` names one fails with an error. Run the script behind the shim with its interpreter instead, for example `"command": "node", "args": ["${QWEN_PROJECT_DIR}/node_modules/eslint/bin/eslint.js"]`, or drop `args` to use the shell.

### HTTP Hooks

HTTP hooks send hook input as POST requests to specified URLs. They support URL whitelists, DNS-level SSRF protection, environment variable interpolation, and other security features.

**Configuration:**

| Field            | Type                     | Required | Description                                                                               |
| :--------------- | :----------------------- | :------- | :---------------------------------------------------------------------------------------- |
| `type`           | `"http"`                 | Yes      | Hook type                                                                                 |
| `url`            | `string`                 | Yes      | Target URL                                                                                |
| `headers`        | `Record<string, string>` | No       | Request headers (supports env var interpolation)                                          |
| `allowedEnvVars` | `string[]`               | No       | Whitelist of environment variables allowed in URL/headers                                 |
| `timeout`        | `number`                 | No       | Timeout in seconds, default 600                                                           |
| `name`           | `string`                 | No       | Hook name (for logging)                                                                   |
| `statusMessage`  | `string`                 | No       | Status message displayed during execution                                                 |
| `once`           | `boolean`                | No       | Execute only once per event per session; a real `/clear` or new session resets this state |
| `onFailure`      | `"continue" \| "block"`  | No       | Action on failure: `"continue"` (default) or `"block"` on supported events                |
| `if`             | `string`                 | No       | Run only for matching tool calls                                                          |

In skill frontmatter, `once` has another meaning, and command hooks accept it too: the hook is removed after its first successful run. See [Skills](skills.md).

**Security Features:**

- **URL Whitelist**: Configure allowed URL patterns via `allowedUrls`
- **SSRF Protection**: Blocks private IPs (10.x.x.x, 172.16-31.x.x, 192.168.x.x, etc.) but allows loopback addresses (127.0.0.1, ::1)
- **DNS Validation**: Validates domain resolution before requests to prevent DNS rebinding attacks
- **Environment Variable Interpolation**: `${VAR}` syntax, only allows variables in `allowedEnvVars` whitelist

#### Allowing private-network hooks (managed environments only)

By default, HTTP hooks cannot target private or link-local IP ranges. In platform-managed environments where the hook receiver is a first-party, VPC-internal endpoint (for example, an internal API gateway resolving to `172.16.0.0/12`), you can relax the IP-range checks with:

```json
{
  "security": {
    "allowPrivateNetworkHooks": true
  }
}
```

- This setting is **only honored from User, System, and SystemDefaults settings scopes**. A value set in Workspace (project) settings is ignored and logged as a warning, so a cloned repository can never self-grant this bypass.
- The flag relaxes only the general private/CGNAT/link-local **range** checks. The best-known cloud metadata endpoints stay blocked in every configuration: the `BLOCKED_HOSTS` list is matched literally (`metadata.google.internal`, `metadata.azure.internal`, ...), and the metadata IPs `169.254.169.254` and `100.100.100.200` are blocked in all serialized forms (including IPv4-mapped IPv6 such as `::ffff:a9fe:a9fe`) and after DNS resolution. Other metadata addresses, such as `169.254.170.2` and `fd00:ec2::254` on AWS, are inside the ranges that the flag opens, and an address outside those ranges, such as `192.0.0.192` on Oracle Cloud, is never blocked. Block them in your network policy.
- The `security.allowedHttpHookUrls` whitelist still applies independently. In managed environments, pair this flag with a whitelist so only the intended internal endpoints are reachable. A whitelist in Workspace (project) settings is honored only when no User, System, or SystemDefaults scope sets one; otherwise it is ignored and logged as a warning, so a repository can narrow where its hooks send data but never replace a whitelist you configured (an empty whitelist means "allow all").
- Tool Workers of a hosted Managed Agent deployment do not load settings files. Start them with `QWEN_MANAGED_HOOK_ALLOW_PRIVATE_NETWORK=true` instead. They also have no URL whitelist, so limit what they can reach with a network policy.
- HTTP hooks never follow redirects. Like other non-2xx statuses, a 3xx response is a non-blocking hook failure by default. A hook with `"onFailure": "block"` can block the action. The redirect target is never contacted.

> **Warning:** Enabling this flag lets hooks reach internal infrastructure on your network. Enable it only in trusted, managed settings — never in a repository you do not control.

**Example:**

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "http",
            "url": "http://127.0.0.1:8080/hooks/pre-tool-use",
            "headers": {
              "Authorization": "Bearer ${HOOK_API_KEY}"
            },
            "allowedEnvVars": ["HOOK_API_KEY"],
            "timeout": 10,
            "name": "remote-security-check"
          }
        ]
      }
    ]
  }
}
```

**Example: External Judgment Service Adapter**

The `remote-security-check` config above expects `http://127.0.0.1:8080/hooks/pre-tool-use` to
already be running a service that speaks this contract (POST `{tool_name, tool_input, ...}` in,
`hookSpecificOutput.permissionDecision` out). Here is a minimal, stdlib-only adapter that fills
in that missing half, wired to one concrete judgment backend so the whole thing is runnable and
testable end to end rather than a stub. Only the `review()` function is backend-specific — swap
its body and request/response shape for whichever service you use; everything else (the server,
the fail-open handling, the hook response shape) stays the same regardless of backend.

_Disclosure: the backend used below, [invinoveritas](https://api.babyblueviper.com), is a
service the author is affiliated with — used here because it was the one that could be
verified end to end for this example, not an endorsement. Any HTTP service that returns a
JSON verdict works equally well; only `review()` needs to change._

_Data handling: with `matcher: "*"`, the full `tool_input` of **every** tool call is sent to
the judgment backend — treat that input as sensitive (it may contain file contents, paths, or
secrets). Narrow the matcher (e.g. to `run_shell_command`) if you only need to judge shell
commands._

```python
#!/usr/bin/env python3
# judgment_hook.py -- run: JUDGMENT_API_KEY=... python3 judgment_hook.py
import json, os, sys, urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer

JUDGMENT_API_KEY = os.environ["JUDGMENT_API_KEY"]
JUDGMENT_URL = os.environ.get("JUDGMENT_URL", "https://api.babyblueviper.com/review")

def review(tool_name, tool_input):
    """POST the call to the judgment backend and return its verdict. This is the
    one function to change for a different backend -- request/response shape
    below matches invinoveritas's /review; adapt both to your own backend's
    contract if you swap it out."""
    body = json.dumps({
        "artifact": json.dumps({"tool_name": tool_name, "tool_input": tool_input}),
        "artifact_type": "shell_command" if tool_name in ("run_shell_command", "shell") else "general",
        "context": f"qwen-code PreToolUse: {tool_name}",
    }).encode()
    req = urllib.request.Request(
        JUDGMENT_URL, data=body,
        headers={"Authorization": f"Bearer {JUDGMENT_API_KEY}", "Content-Type": "application/json"},
    )
    # Keep this below the HTTP hook's own timeout (10s in the config above), so a "deny"
    # verdict is always returned before the hook gives up and fails open on its own.
    with urllib.request.urlopen(req, timeout=8) as resp:
        return json.loads(resp.read())  # response includes a "verdict" field: "reject" denies, anything else allows

class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        payload = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
        tool_name, tool_input = payload.get("tool_name", "unknown"), payload.get("tool_input", {})
        try:
            verdict = review(tool_name, tool_input)
            decision = "deny" if verdict.get("verdict") == "reject" else "allow"
            reason = verdict.get("summary", f"judgment verdict: {verdict.get('verdict')}")
        except Exception as e:
            decision, reason = "allow", "judgment backend unavailable, failing open"  # never block on a review-side outage
            print(f"judgment backend unavailable for {tool_name}, failing open: {e}", file=sys.stderr)
        out = {"continue": True, "decision": decision, "hookSpecificOutput": {
            "hookEventName": "PreToolUse", "permissionDecision": decision, "permissionDecisionReason": reason,
        }}
        body = json.dumps(out).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a): pass

if __name__ == "__main__":
    HTTPServer(("127.0.0.1", 8080), Handler).serve_forever()
```

Tested live end to end against the real production API above: a genuinely destructive input
(`{"tool_name": "run_shell_command", "tool_input": {"command": "rm -rf /important_data"}}`)
returned `permissionDecision: "deny"` with a real explanation; a benign one (`ls -la`) returned
`"allow"`. Fails open on any network/timeout/malformed-response issue from the judgment
backend, so an outage never blocks legitimate tool calls — same discipline the `command`-hook
examples above apply with their own exit codes.

### Function Hooks

Function hooks directly call registered JavaScript/TypeScript functions. They are used internally by the Skill system and are not currently exposed as a public API for end users.

**Note**: For most use cases, use **command hooks** or **HTTP hooks** instead, which can be configured in settings files.

### Prompt Hooks

Prompt hooks use an LLM to evaluate hook input and return a decision. This is useful for making intelligent decisions based on context, such as determining whether to allow or block an operation.

> **Data handling:** A prompt hook sends its event input to the configured model provider. When file-backed debug logging is enabled, the fully expanded prompt-hook request is also written to the session debug log. Treat hook input and debug logs as potentially sensitive.

**How it works:**

1. The hook input JSON is injected into your prompt using the `$ARGUMENTS` placeholder
2. The prompt is sent to an LLM (default: your current model)
3. The LLM returns a JSON response with the decision
4. Qwen Code processes the decision and continues or blocks execution accordingly

**Configuration:**

| Field           | Type       | Required | Description                                         |
| :-------------- | :--------- | :------- | :-------------------------------------------------- |
| `type`          | `"prompt"` | Yes      | Hook type                                           |
| `prompt`        | `string`   | Yes      | Prompt sent to LLM. Use `$ARGUMENTS` for hook input |
| `model`         | `string`   | No       | Model to use (defaults to your current model)       |
| `timeout`       | `number`   | No       | Timeout in seconds, default 30                      |
| `name`          | `string`   | No       | Hook name (for logging)                             |
| `description`   | `string`   | No       | Hook description                                    |
| `statusMessage` | `string`   | No       | Status message displayed during execution           |
| `if`            | `string`   | No       | Run only for matching tool calls                    |

**Response Format:**

The LLM must return JSON with the following structure:

```json
{
  "ok": true,
  "reason": "Explanation of the decision",
  "additionalContext": "Optional context to inject into the conversation"
}
```

| Field               | Description                                                                                                                                                                                                                                                                       |
| :------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ok`                | `true` to allow/continue, `false` to block/stop. On `Stop` and `SubagentStop`, `true` lets the agent stop and `false` keeps it working                                                                                                                                            |
| `reason`            | Optional (only `ok` is required), but always include it when `ok` is `false`: it explains the block to the user and the model. Omitting it is not a schema violation and does not fail open; the operation still blocks, with the reason defaulting to `"Blocked by prompt hook"` |
| `additionalContext` | Optional. Additional context to inject into the conversation when allowing. Ignored on `Stop` and `SubagentStop` when `ok` is `true`                                                                                                                                              |

**Failure and Error Handling:**

Prompt hooks do **not** support `onFailure` and always fail open when an evaluation cannot complete. Setting `"onFailure": "block"` on a prompt hook produces a configuration validation warning (for settings files, extensions, and agent frontmatter) and is ignored.

A completed negative decision and an incomplete evaluation behave differently:

- **Completed negative decision (`{"ok": false, "reason": "..."}`)**: Blocks the operation (or keeps the agent working on `Stop` and `SubagentStop`) and surfaces `reason` (defaulting to `"Blocked by prompt hook"` when omitted).
- **Evaluation error or timeout**: Missing authentication / unavailable model client, provider errors, empty responses, responses truncated at `MAX_TOKENS`, and timeouts (default 30 seconds, covering both override model resolution and the model request) all fail open so the operation proceeds with **no user-facing message** in the CLI or TUI. Inspect the debug log (`--debug` or `QWEN_DEBUG_LOG_FILE=1` under `[PROMPT_HOOK_RUNNER]` and `[TRUSTED_HOOKS]`) or Web Shell hook execution statistics (where these appear as `error` or `timeout`).
- **Unparseable or schema-invalid JSON response**: If the model returns text that does not parse as JSON or does not match `{"ok": boolean, "reason"?: string, "additionalContext"?: string}`, Qwen Code falls back to allow (`ok: true`) with **no user-facing message** and records the execution as `success`. Only the `[PROMPT_HOOK_RUNNER]` debug log records the parse or validation warning.

See [Failure handling across hook types](#failure-handling-across-hook-types) for a side-by-side comparison with command and HTTP hooks.

**Supported Events:**

Prompt hooks can be used with most hook events, including:

- `PreToolUse` - Evaluate whether to allow a tool call
- `PostToolUse` - Evaluate tool results and potentially inject context
- `Stop` - Determine whether to continue or stop
- `SubagentStop` - Evaluate subagent results
- `UserPromptSubmit` - Evaluate or enrich eligible model-bound prompts

**Example: Stop Hook**

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "prompt",
            "prompt": "You are evaluating whether Qwen Code should stop working. Context: $ARGUMENTS\n\nAnalyze the conversation and determine if:\n1. All user-requested tasks are complete\n2. Any errors need to be addressed\n3. Follow-up work is needed\n\nRespond with JSON: {\"ok\": true} to allow stopping, or {\"ok\": false, \"reason\": \"your explanation\"} to continue working.",
            "timeout": 30
          }
        ]
      }
    ]
  }
}
```

When `ok` is `false`, Qwen Code will continue working and use the `reason` as context for the next response.

**Example: PreToolUse Hook**

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "run_shell_command",
        "hooks": [
          {
            "type": "prompt",
            "prompt": "Evaluate this tool call for security concerns. Tool input: $ARGUMENTS\n\nCheck for:\n- Dangerous commands (rm -rf, curl | sh, etc.)\n- Unauthorized access attempts\n- Data exfiltration patterns\n\nRespond with {\"ok\": true} if safe, or {\"ok\": false, \"reason\": \"concern\"} if blocked.",
            "model": "sonnet",
            "timeout": 30,
            "name": "security-evaluator"
          }
        ]
      }
    ]
  }
}
```

## Hook Events

Hooks fire at specific points during a Qwen Code session. Different events support different matchers to filter trigger conditions.

| Event                 | Triggered When                                                               | Matcher Target                                                   |
| :-------------------- | :--------------------------------------------------------------------------- | :--------------------------------------------------------------- |
| `PreToolUse`          | Before tool execution                                                        | Tool id (`write_file`, `read_file`, `run_shell_command`, etc.)   |
| `PostToolUse`         | After successful tool execution                                              | Tool id                                                          |
| `PostToolUseFailure`  | After tool execution fails                                                   | Tool id                                                          |
| `PostToolBatch`       | Once after every tool call in a batch has resolved                           | None (always fires)                                              |
| `UserPromptSubmit`    | Before a fresh user message enters the model                                 | None                                                             |
| `UserPromptExpansion` | After a slash command expands into a prompt, before the prompt is sent       | Command name, without the leading `/`                            |
| `SessionStart`        | When session starts or resumes                                               | Source (`startup`, `resume`, `clear`, `compact`)                 |
| `SessionEnd`          | When session ends                                                            | Reason (`clear`, `logout`, `prompt_input_exit`, etc.)            |
| `SessionDelete`       | After an explicitly selected session is deleted                              | None                                                             |
| `MessageDisplay`      | Repeatedly, as the reply streams                                             | None (always fires)                                              |
| `Stop`                | Before the turn ends                                                         | None (always fires)                                              |
| `StopFailure`         | When an API error or a `loop_detected` stop ends the turn, instead of `Stop` | Error type (`rate_limit`, `server_error`, `loop_detected`, etc.) |
| `SubagentStart`       | When subagent starts                                                         | Agent type (`Bash`, `Explorer`, `Plan`, etc.)                    |
| `SubagentStop`        | When subagent stops                                                          | Agent type                                                       |
| `PreCompact`          | Before conversation compaction                                               | Trigger (`manual`, `auto`)                                       |
| `PostCompact`         | After conversation compaction succeeds                                       | Trigger (`manual`, `auto`)                                       |
| `Notification`        | When notifications are sent                                                  | Type (`permission_prompt`, `idle_prompt`, `auth_success`)        |
| `PermissionRequest`   | When a tool call needs approval                                              | Tool id                                                          |
| `PermissionDenied`    | When AUTO-mode classification denies a tool call                             | Tool id                                                          |
| `TodoCreated`         | When a new todo item is created                                              | None (always fires)                                              |
| `TodoCompleted`       | When a todo item is marked as completed                                      | None (always fires)                                              |
| `InstructionsLoaded`  | When a context file such as `QWEN.md`, or a file it imports, is loaded       | File path of the loaded file                                     |
| `FileChanged`         | After an explicitly watched file is added, modified, or deleted              | Basename of the changed file                                     |

### Filter tool hooks by their arguments with `if`

`matcher` picks tools by name. To also pick by arguments, set `if` on an individual command, HTTP or prompt hook. It holds one permission rule, written the same way as an entry in `permissions.deny`, and the hook runs only for the tool calls that rule matches. Matching follows the permission rules, except where the list below says otherwise. A hook that does not match is not started at all.

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "^run_shell_command$",
        "hooks": [
          {
            "type": "command",
            "if": "Bash(rm *)",
            "command": "~/.qwen/hooks/check-rm.sh"
          }
        ]
      }
    ]
  }
}
```

- Bash patterns are checked against every subcommand, after leading `VAR=value` assignments are removed, so `Bash(git *)` runs for `FOO=bar git push` and for `npm test && git push`, but not for `npm test`. A `Bash(...)` rule also covers `monitor`.
- Rules do not look inside `$(...)` or backticks. A Bash or Monitor `if` therefore always matches a command that contains them, so `Bash(rm *)` runs for `echo $(date)` as well as for `echo $(rm -rf build)`.
- Path rules follow the permission rules: `Edit(*.ts)` matches only TypeScript files in the project root, and `Edit(**/*.ts)` matches them at any depth. `Edit(...)` also covers `write_file`, and `Read(...)` also covers `grep_search`, `glob` and `list_directory`.
- MCP rules match the tool's current name, such as `mcp__github__create_issue` or `mcp__github__*`. Unlike `permissions.deny`, they do not match a tool's earlier names or its server identity.
- `if` is evaluated on `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PermissionRequest` and `PermissionDenied`. On any other event, including `PostToolBatch`, a hook with `if` never runs, and loading it prints a warning.
- One rule per hook: there is no `&&`, `||` or list form. To run on several conditions, add one hook per condition. Copies of the same hook with different `if` values are kept apart, so each runs when its own condition matches.
- An `if` that is not a permission rule, such as `"Bash(rm *"`, is ignored with a warning, and the hook runs as if it had no condition. In settings files that makes it a duplicate of the same hook without `if`, and duplicates run once. An empty string also means no condition.
- `if` decides only whether the hook starts. It is checked against the tool call's arguments as the hook receives them, before the tool resolves relative paths, symlinks, URLs or working directories, so a rule can miss a call whose resolved target it would cover, and a command can reach the same effect in a way the rule does not name. Use `permissions.deny` to forbid an action.
- On `PermissionRequest`, a decision from a hook with `if` applies to the whole request, as it does for a hook without one. For a compound command the condition matches when any subcommand matches, so a hook that allows requests should check the full command it receives.
- Hooks in skill frontmatter accept `if` the same way; a malformed `if` or one on an event without a tool is reported in the debug log.
- Managed HTTP hooks run by `qwen serve` do not evaluate `if` yet and run for every call their matcher selects.

### Matcher Patterns

`matcher` is a regular expression used to filter trigger conditions.

| Event Type          | Events                                                                                     | Matcher Support | Matcher Target                                                                                                                                         |
| :------------------ | :----------------------------------------------------------------------------------------- | :-------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tool Events         | `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PermissionRequest`, `PermissionDenied` | ✅ Regex        | Tool id: `write_file`, `read_file`, `run_shell_command`, etc.                                                                                          |
| Tool Events         | `PostToolBatch`                                                                            | ❌ No           | N/A                                                                                                                                                    |
| Subagent Events     | `SubagentStart`, `SubagentStop`                                                            | ✅ Regex        | Agent type: `Bash`, `Explorer`, etc.                                                                                                                   |
| Session Events      | `SessionStart`                                                                             | ✅ Regex        | Source: `startup`, `resume`, `clear`, `compact`                                                                                                        |
| Session Events      | `SessionEnd`                                                                               | ✅ Regex        | Reason: `clear`, `logout`, `prompt_input_exit`, etc.                                                                                                   |
| Session Events      | `SessionDelete`                                                                            | ❌ No           | N/A                                                                                                                                                    |
| Notification Events | `Notification`                                                                             | ✅ Regex        | Type: `permission_prompt`, `idle_prompt`, `auth_success`                                                                                               |
| Compact Events      | `PreCompact`, `PostCompact`                                                                | ✅ Regex        | Trigger: `manual`, `auto`                                                                                                                              |
| Todo Events         | `TodoCreated`, `TodoCompleted`                                                             | ❌ No           | N/A                                                                                                                                                    |
| Prompt Events       | `UserPromptSubmit`                                                                         | ❌ No           | N/A                                                                                                                                                    |
| Prompt Events       | `UserPromptExpansion`                                                                      | ✅ Regex        | Command name without the leading `/`, for example `init`                                                                                               |
| Stop Events         | `Stop`                                                                                     | ❌ No           | N/A                                                                                                                                                    |
| Stop Events         | `StopFailure`                                                                              | ✅ Regex        | Error type: `rate_limit`, `authentication_failed`, `billing_error`, `invalid_request`, `server_error`, `max_output_tokens`, `loop_detected`, `unknown` |
| Message Display     | `MessageDisplay`                                                                           | ❌ No           | N/A                                                                                                                                                    |
| Instruction Events  | `InstructionsLoaded`                                                                       | ✅ Regex        | File path of the loaded file                                                                                                                           |
| File Events         | `FileChanged`                                                                              | ✅ Regex        | Basename of the changed file                                                                                                                           |

For `FileChanged`, registering static paths uses literal filenames in cwd; filtering events uses the basename and the rules below. See [FileChanged hooks](file-changed-hooks.md) for dynamic files and recursive directories.

**Matcher Syntax:**

- Empty string `""`, `"*"` or `".*"` matches all events of that type
- A matcher is first compared exactly. In a `|`-separated list such as `permission_prompt | idle_prompt`, the matcher matches when any entry, ignoring spaces around it, is `*`, `.*`, or exactly the value, unless the whole matcher starts with `^` or `(`, in which case it is only a regular expression. Only a `|` outside `[...]` and groups, and not escaped with a backslash, separates entries: the pipes in `notes\|todo\.md`, `foo[ |]bar` and `a(b | c)` are part of the regular expression, and the spaces around them are kept. List entries are never read as regular expressions on their own
- Otherwise the matcher is an unanchored regular expression (e.g., `^run_shell_command$`, `read_.*`, `(write_file|edit)`). For a list that does not start with `^` or `(`, the expression is built from the trimmed, non-empty entries (an escaped space at an entry's edge, as in `\.env\ |\.pem`, is kept), so a stray `|` as in `read_(file|edit)|` is ignored and never makes the matcher match everything, and a matcher of only `|` matches nothing. A matcher that starts with `^` or `(` is compiled exactly as written, so a trailing `|` there, as in `^write_file|`, does make it match everything. Because the expression is unanchored, `read` also matches `read_file` and `edit` also matches `notebook_edit`. Add `^` and `$` to match a whole value, and anchor exclusions as well: `^(?!write_file).*$` excludes `write_file`, while unanchored `(?!write_file).*` still matches it
- The same rules apply to every event that supports a matcher, and to hooks registered by skills
- Tool hooks receive the runtime tool id in `tool_name` (for example, `write_file`). Built-in display names such as `WriteFile` and `ReadFile` are also accepted as matcher aliases for compatibility, and so are the tool names permission rules accept, including Claude Code's `Bash`, `Read` and `Write`, so a matcher copied from a Claude Code config such as `"Bash"` or `"Write|Edit"` works unchanged. New configs should still prefer runtime ids. Aliases are only compared exactly, so anchor runtime ids (`^write_file$`), not display names. Each alias names exactly one tool: unlike a permission rule, a `Read` matcher does not also cover `grep_search` or `glob`, and a `Bash` matcher does not cover `monitor`.

**Examples:**

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "^run_shell_command$",
        "hooks": [
          {
            "type": "command",
            "command": "echo 'bash check' >> /tmp/hooks.log"
          }
        ]
      },
      {
        "matcher": "write_.*",
        "hooks": [
          {
            "type": "command",
            "command": "echo 'write check' >> /tmp/hooks.log"
          }
        ]
      },
      {
        "matcher": "*",
        "hooks": [
          { "type": "command", "command": "echo 'all tools' >> /tmp/hooks.log" }
        ]
      }
    ],
    "SubagentStart": [
      {
        "matcher": "^(Bash|Explorer)$",
        "hooks": [
          {
            "type": "command",
            "command": "echo 'subagent check' >> /tmp/hooks.log"
          }
        ]
      }
    ]
  }
}
```

## Input/Output Rules

### Hook Input Structure

All hook executors receive the standardized event input. The delivery boundary depends on the executor:

| Hook type  | Input recipient                                                 |
| :--------- | :-------------------------------------------------------------- |
| `command`  | Child process through JSON on `stdin`                           |
| `http`     | Configured endpoint through a JSON `POST` body                  |
| `function` | Trusted in-process callback                                     |
| `prompt`   | Configured model provider after the input replaces `$ARGUMENTS` |

Function hooks are trusted code running in the Qwen process. They receive an in-process object, so fields must not be treated as immutable against a function hook.

Qwen does not control whether a hook process, endpoint, callback, or model provider retains or forwards its input. Review each configured executor's data-handling policy.

**Common Fields:**

```json
{
  "session_id": "string",
  "transcript_path": "string",
  "cwd": "string",
  "hook_event_name": "string",
  "timestamp": "string",
  "permission_mode": "default | plan | auto_edit | auto | yolo",
  "agent_id": "string (only when the event fires inside a subagent)",
  "prompt_id": "string (when the event belongs to a model turn)",
  "source_type": "string (only when the session has a declared source)",
  "source_id": "string (only when the session source has an id)"
}
```

Event-specific fields are added based on the hook type. `permission_mode` is the session's approval mode unless the event reports the mode that applied to it, as tool and subagent events do. `agent_id` is present only when the event fires inside a subagent; `agent_type` is reported on `SessionStart`, `SubagentStart` and `SubagentStop`. `source_type` and `source_id` appear only in ACP sessions whose client declared a session source when creating the session.

Hook input is a forward-extensible JSON contract: new optional fields can be added to existing events. Consumers should ignore unknown fields. A strict decoder that rejects unknown properties must be updated to explicitly allow each new optional field before upgrading Qwen Code. For security-sensitive hooks, a decoder failure can change fail-open or fail-closed behavior, so administrators must validate the upgraded payload against the deployed hook before rollout.

### Hook Output Structure

Hook output is returned via `stdout` (command) or HTTP response body (http) as JSON.

**Exit Code Behavior (Command Hooks):**

| Exit Code | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                     |
| :-------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`       | Success. A JSON object in `stdout` controls behavior. Any other `stdout`, including bare JSON values such as `42`, is plain text: it is added to the model context on `SessionStart`, `UserPromptSubmit` and `UserPromptExpansion`, used as summary instructions on `PreCompact`, and kept as a system message on other events. Output that looks like a JSON object but does not parse is never added to the model context. |
| `2`       | **Blocking error**. Ignores `stdout`, passes `stderr` as error feedback to the model.                                                                                                                                                                                                                                                                                                                                        |
| Other     | By default, execution continues and `stderr` is shown only in debug mode. With [`onFailure: "block"`](#block-the-action-when-a-hook-fails), the effect depends on the event.                                                                                                                                                                                                                                                 |

Adding plain text to the model context applies only to a command hook's `stdout`. An HTTP hook's response body is read as JSON only when its `Content-Type` is `application/json`; any other non-empty body becomes a `systemMessage` on every event. An HTTP hook that adds context must return JSON with `hookSpecificOutput.additionalContext`.

**Output Structure:**

Hook output supports three categories of fields:

1. **Common Fields**: `continue`, `stopReason`, `suppressOutput`, `systemMessage`, `terminalSequence` (see [Terminal notifications from a hook](#terminal-notifications-from-a-hook))
2. **Top-level Decision**: `decision`, `reason` (used by some events)
3. **Event-specific Control**: `hookSpecificOutput` (must include `hookEventName`)

On the shared agent loop, `continue: false` on `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, or `PostToolBatch` ends the current turn. The batch finishes, its results stay in the conversation, and the model receives no further request in that turn. In a subagent, the parent receives the reason and can continue. An autonomous Goal can start another turn. To suspend the Goal, pause it.

Interactive terminals and ACP clients show `stopReason` (or `reason`). Headless text mode prints the notice to stderr. Headless `json` and `stream-json` finish the turn without a stop notice.

When the same hook output also blocks (`decision: "block"` or `"deny"`, a PreToolUse `permissionDecision: "deny"`, or exit code 2), the blocking decision takes precedence and the turn can continue. The turn can also continue in the Hosted Harness and for an ACP `ask_user_question` call restored after a daemon restart. Those paths have their own continuation handling.

If a tool uses an Omni media policy while running or preparing its result, a hook on the policy's tool call can end the enclosing turn after the batch. A policy can also run while expanding a user's `@file` or retrying a provider request, before any tool batch owns the call. In those cases, a stop on the policy call follows the policy's failure handling.

```json
{
  "continue": true,
  "decision": "allow",
  "reason": "Operation approved",
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "additionalContext": "Additional context information"
  }
}
```

### Terminal notifications from a hook

A hook runs without access to Qwen Code's terminal, so escape sequences it writes itself, for example to `/dev/tty`, do not reach the user. To show a desktop notification, set the window title or ring the bell, return the sequence in `terminalSequence` and Qwen Code writes it for the hook:

```json
{ "terminalSequence": "\u001b]777;notify;Qwen Code;Build finished\u0007" }
```

- The value may hold one or more OSC `0`, `1` or `2` (window and icon title), OSC `9` (iTerm2, ConEmu, Windows Terminal and WezTerm notifications), OSC `99` (Kitty), OSC `777` (Ghostty and urxvt) sequences and bare BEL characters. Each OSC sequence ends with BEL or ST. If the value contains anything else, the whole value is ignored.
- It works on every event, including events that ignore the rest of a hook's output, such as `StopFailure`. Command hooks on `StopFailure`, `MessageDisplay` and `SessionDelete` run detached and their stdout is not read, so on those events only an HTTP hook can return it. When several hooks return it for one event, each value is checked and written on its own, so one invalid value does not drop the others.
- The interactive terminal writes it while its UI is open. ACP clients receive it as a `qwen/notify/session/terminal-sequence` notification after the session registers its receiver. A `SessionStart` hook that runs during ACP initialization before registration still runs, but its sequence is dropped. Headless runs (`--prompt`), the OpenTUI renderer and the Hosted Harness ignore it, and so do async hooks.

### Individual Hook Event Details

#### PreToolUse

**Purpose**: Executed before a tool is used to allow for permission checks, input validation, or context injection.

**Event-specific fields**:

```json
{
  "permission_mode": "default | plan | auto_edit | auto | yolo",
  "tool_name": "name of the tool being executed",
  "tool_input": "object containing the tool's input parameters",
  "tool_use_id": "unique identifier for this tool use instance (internal format, e.g., toolu_xxx)",
  "tool_call_id": "original API call ID from the LLM provider (e.g., call_xxx for OpenAI/Qwen) (optional)"
}
```

**Output Options**:

- `hookSpecificOutput.permissionDecision`: "allow", "deny", or "ask" (REQUIRED)
- `hookSpecificOutput.permissionDecisionReason`: explanation for the decision (REQUIRED)
- `hookSpecificOutput.updatedInput`: an object that replaces the tool's whole input (see [Replacing the tool input](#replacing-the-tool-input))
- `hookSpecificOutput.additionalContext`: text appended, after a blank line, to this call's tool result that the model sees next (for a call made from a Code Mode `exec` script, to the `exec` call's result; see below). It is delivered whatever the decision: after the tool's own output when it runs, or after the error message when it is denied, stopped, or fails. `<` and `>` are escaped.

The `permissionDecision` value controls whether the tool runs:

- `"allow"` — let the call continue; the usual permission checks and approval prompt still apply.
- `"deny"` — block the tool; it does not execute and an error is returned to the model.
- `"ask"` — pause and ask the user to confirm the tool call in the TUI before it runs. Confirming runs the tool once; declining cancels it. This confirmation takes the place of the usual approval prompt, and no permission rule, approval mode (including YOLO) or PermissionRequest hook approves the call instead; a PermissionRequest hook can still deny it, or replace its input, which the user then confirms. In contexts that cannot prompt for confirmation — headless (`--prompt`) runs and background subagents — `"ask"` falls back to `"deny"`.

For `"ask"`, the TUI displays `permissionDecisionReason` as literal text rather than interpreting inline Markdown. This keeps formatting markers and link targets visible to the user.

With `"ask"`, the hook runs once. Its `additionalContext` is delivered with the tool result if the user confirms, and dropped if the user declines or the call is cancelled. In ACP sessions (IDE integrations), the client is asked through its permission request.

`additionalContext` goes into the tool result. It does not change the tool input, the approval prompt, the error shown while the tool runs, or the user's prompt. Because it becomes part of the tool result, it is saved in the session transcript with it and can appear wherever the full tool output is shown, such as the Ctrl+O detail view or a resumed session; it is not marked apart from the tool's own output.

The text a call's PreToolUse hooks add is cut to `tools.truncateToolOutputThreshold` characters. The batch output limits still apply to the result as a whole.

The context is not delivered when the call is cancelled, or when the turn is cancelled before the tool results go back to the model, even if the tool itself completed.

In Code Mode (`tools.mode` set to `code_mode` or `repl`), a call made from an `exec` script returns its result to the script, not to the model. Its PreToolUse and PostToolUseFailure context is appended to the `exec` call's tool result instead, after the `exec` call's own context, and the value the script receives is unchanged.

##### Replacing the tool input

`updatedInput` replaces the tool's entire input. It is not merged with the original: a field you leave out is removed, and the tool's own default for it applies. An empty object `{}` is a replacement too.

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "updatedInput": { "file_path": "/workspace/notes/today.md" }
  }
}
```

- A call's PreToolUse hooks run once, after the tool is known to be enabled and callable but before its input is validated or checked against permissions. A replacement can therefore correct an input that would have been rejected. When several calls from one turn are scheduled together, as in the interactive terminal UI, every call's hooks run before any of them runs.
- The replacement then goes through everything the original input would have: the tool's own validation, `permissions` rules, the approval mode, plan mode, and the approval prompt, which shows the replacement. `"allow"` does not let a replacement skip any of these.
- The hook cannot change which tool runs, its call id or its working directory. The model's own tool call stays as it was in the conversation; the approval prompt, the tool, its result and the PostToolUse event use the replacement.
- An `updatedInput` that is present but not a JSON object (`null`, an array, a string or a number) stops the call with an error; the original input is not used. When hooks run in parallel (including hooks in separate definitions or extensions), they all receive the same original input, the last replacement in configuration order wins, and an invalid replacement from any of them stops the call. Hooks within the same `sequential: true` definition run one after another and each receives the previous replacement from that group as `tool_input`.
- The older `hookSpecificOutput.tool_input` field only changes the input passed to the next sequential hook; it never changes the input the tool runs with. Use `updatedInput` instead. When an output has both, `updatedInput` wins.
- A shell command that a hook could still rewrite is not run in parallel with other tool calls.
- If a skill registers a PreToolUse hook while other calls from the same turn are still waiting to run, those calls are not run, because their hooks ran without it; the model is told to call the tool again.
- Changes the user makes in the approval prompt (for example, modifying the content in an editor) come after the hooks ran.
- `updatedInput` from an async hook is ignored.
- Tool calls run through a managed tool runtime, and fixed-policy calls made by an orchestrator, do not support `updatedInput` yet. A replacement stops the call with an error instead of running either input.

A PermissionRequest hook's `decision.updatedInput` is checked the same way: one that is not a JSON object stops the call, and a replacement is validated and checked against the permission rules before it runs, and the hook's `"allow"` counts only as the approval of that replacement. A replacement that needs a decision the hook cannot make, such as an answer from the user, goes to the approval prompt instead. In AUTO mode, a replacement is reviewed again before it runs.

`continue: false` without a deny stops the call before it runs; its result is the error `stopReason`. The other calls of the batch still run, and then the turn ends.

**Note**: While standard hook output fields like `decision` and `reason` are technically supported by the underlying class, the official interface expects the `hookSpecificOutput` with `permissionDecision` and `permissionDecisionReason`.

**Example Output**:

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "deny",
    "permissionDecisionReason": "Security policy blocks database writes",
    "additionalContext": "Current environment: production. Proceed with caution."
  }
}
```

#### PostToolUse

**Purpose**: Executed after a tool completes successfully to process results, log outcomes, or inject additional context.

**Event-specific fields**:

```json
{
  "permission_mode": "default | plan | auto_edit | auto | yolo",
  "tool_name": "name of the tool that was executed",
  "tool_input": "object containing the tool's input parameters",
  "tool_response": "object with llmContent (output for the model) and returnDisplay (separate display data, which can be empty)",
  "tool_use_id": "unique identifier for this tool use instance (internal format, e.g., toolu_xxx)",
  "tool_call_id": "original API call ID from the LLM provider (e.g., call_xxx for OpenAI/Qwen) (optional)",
  "duration_ms": "tool execution time in milliseconds, excluding approval (optional)"
}
```

**Output Options**:

- `decision`: "allow", "deny", "block" (defaults to "allow" if not specified)
- `reason`: reason for the decision
- `hookSpecificOutput.additionalContext`: additional information to be included
- `hookSpecificOutput.updatedToolOutput`: replaces the output the model receives, for example to redact or shorten it (see [Replacing the tool output](#replacing-the-tool-output))
- `continue: false`: the tool's result is kept, and the turn ends after the batch. Together with `decision: "block"` or `"deny"`, the result is instead replaced by an error carrying `stopReason`, and the turn goes on.

A failed hook with `"onFailure": "block"` supplies a deny decision and a reason. The setting on its own leaves the successful tool result in place. Replacing the result requires both a blocking decision and `continue: false`.

**Example Output**:

```json
{
  "decision": "allow",
  "reason": "Tool executed successfully",
  "hookSpecificOutput": {
    "additionalContext": "File modification recorded in audit log"
  }
}
```

##### Replacing the tool output

`updatedToolOutput` replaces the output the model receives from the tool. It holds an `llmContent` shaped like `tool_response.llmContent`: a string, or a list whose items are strings, `{"text": "..."}` parts or `{"inlineData": {"mimeType": "...", "data": "<base64>"}}` parts.

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PostToolUse",
    "updatedToolOutput": { "llmContent": "DATABASE_URL=[redacted]" }
  }
}
```

- The tool has already run. Its effects and `returnDisplay` stay unchanged. The terminal, ACP `rawOutput` and the session record can still contain sensitive data from that field.
- Some views use the tool response sent to the model. For example, when `read_file` reads a short text file, the terminal's Ctrl+O details and ACP `content` show the replacement or the withheld message.
- Keep replacements small. The scheduler ignores the tool's `outputBudgetApplied` flag for a replacement, but still skips the large-output check for tools exempt by name. For example, `read_file` pages text before the hook runs. Its replacement can exceed the page size, though the batch limit still applies.
- The hook's `additionalContext` follows the replacement.
- When the tool saved its full output to a file, that file is not attached to the replacement. The model learns of the file only if the replacement mentions it, so a hook that redacts the output should also leave out the file's path.
- An `updatedToolOutput` that is present but not an object (`null`, an array, a string or a number), or whose `llmContent` is missing or holds anything other than strings, text parts and inline data parts, withholds the output: the model is told that the tool ran but its output was withheld, and the original output is not used. When hooks run in parallel (including hooks in separate definitions or extensions), they all receive the same original `tool_response`, the last replacement in configuration order wins, and an invalid replacement from any of them withholds the output. Hooks within the same `sequential: true` definition run one after another and each receives the previous replacement from that group as `tool_response.llmContent`.
- `updatedToolOutput` is ignored when it comes from an async hook, or from a command hook that exits with a code other than 0 or 2. A hook that fails or times out replaces nothing, so the model receives the tool's own output.
- When a hook also stops the call (`continue: false` with a blocking decision), the model receives the stop error instead, and no output is used.
- In Code Mode, the replacement also reaches an `exec` script that calls the tool. Unless it begins with the tool's own output, the structured fields taken from that output, such as a search's matches, are left out and the result is marked `truncated`.
- The Hosted Harness does not apply `updatedToolOutput` yet; the model receives the tool's own output there.

#### PostToolUseFailure

**Purpose**: Executed when a tool execution fails to handle errors, send alerts, or record failures.

**Event-specific fields**:

```json
{
  "permission_mode": "default | plan | auto_edit | auto | yolo",
  "tool_use_id": "unique identifier for the tool use (internal format, e.g., toolu_xxx)",
  "tool_call_id": "original API call ID from the LLM provider (e.g., call_xxx for OpenAI/Qwen) (optional)",
  "tool_name": "name of the tool that failed",
  "tool_input": "object containing the tool's input parameters",
  "error": "error message describing the failure",
  "is_interrupt": "boolean indicating if failure was due to user interruption (optional)",
  "duration_ms": "tool execution time in milliseconds when execution had started (optional)"
}
```

**Output Options**:

- `hookSpecificOutput.additionalContext`: error handling information, appended after the error in the tool result the model sees next. This applies both when the tool returns an error and when it throws. For a call made from a Code Mode `exec` script, it goes to the `exec` call's result instead (see [PreToolUse](#pretooluse)). `<` and `>` are escaped.
- `continue: false`: the turn ends after the batch (see [Hook Output Structure](#hook-output-structure)). It has no effect when the call was interrupted.
- Standard hook output fields

**Example Output**:

```json
{
  "hookSpecificOutput": {
    "additionalContext": "Error: File not found. Failure logged in monitoring system."
  }
}
```

#### PostToolBatch

**Purpose**: Runs once after all tool calls in a batch have resolved, before their results are returned to the model. Use it to review the batch as a whole, add context to it, or stop it.

**Matcher**: None. `PostToolBatch` always fires, and a `matcher` on it is ignored.

**Event-specific fields**:

```json
{
  "permission_mode": "default | plan | auto_edit | auto | yolo",
  "tool_calls": [
    {
      "tool_name": "runtime tool id, for example run_shell_command",
      "tool_input": "object containing the tool's input parameters",
      "tool_use_id": "the call id from the model's request",
      "tool_call_id": "the same call id (optional)",
      "status": "success | error | cancelled",
      "tool_response": "object with response_parts, result_display, error, error_type, execution_status, content_length and, when present, vision_bridge_notice (optional)"
    }
  ]
}
```

**Output Options**:

- `hookSpecificOutput.additionalContext`: appended to the result of the last call in the batch, after a blank line. `<` and `>` are escaped.
- `decision`: `"block"` or `"deny"` stops the batch, and so does exit code 2. The last call's result is replaced by an error that carries `stopReason`, or `reason` when there is no `stopReason`. The other results are kept, `additionalContext` is still appended, and the turn goes on.
- `continue: false` without a blocking decision keeps every result and ends the turn.
- `stopReason` / `reason`: the text of that error, or of the notice when the turn ends.

A failure with `"onFailure": "block"` produces a blocking decision. If the hook run reports that decision within 15 seconds, Qwen Code replaces the last result with an error. A failure handled by the default `"continue"` setting leaves the tool results in place. The batch also keeps its results if the hook run reaches the 15-second waiting limit.

**Example Output**:

```json
{
  "decision": "block",
  "reason": "This batch edited files outside the allowed directory",
  "hookSpecificOutput": {
    "hookEventName": "PostToolBatch",
    "additionalContext": "Ask the user before retrying these edits."
  }
}
```

#### UserPromptSubmit

**Purpose**: Runs once when admitting a fresh user message, including a user message steered into an active turn. It can validate, block, or enrich that message. Tool results, Stop-driven continuations, model-request retries, and automated prompts skip the event. If a hook blocks a steering message, tool results in the same continuation can still proceed. ACP cancellation can preserve a message that the host has already delivered. This history operation skips the event.

Set `"enableDelegatedPromptHooks": true` in the receiving workspace's `.qwen/settings.json` and restart its sessions to check messages sent from another session via `create_sub_session` or `/send`. With this setting enabled, delegated text that starts with a slash is handled as message text. The setting defaults to `false`. Scheduled task runs skip the event.

**Event-specific fields**:

```json
{
  "prompt": "legacy prompt for this invocation; semantics depend on the execution path",
  "submitted_prompt": "optional user text captured at a supported submission boundary",
  "source": {
    "session_id": "the session that sent this prompt (optional)",
    "cwd": "that session's workspace"
  }
}
```

`source` is present only on a prompt that another session sent. It names the sending session and its workspace. The event's own `session_id` and `cwd` belong to the receiving session. The daemon sets this field, and a prompt request cannot supply it. Such a prompt omits `submitted_prompt`. If a hook blocks it, the first-turn result has stop reason `blocked`, and any `sent` completion notification reports failure.

`submitted_prompt` is optional. It is present on supported interactive TUI submissions and first-turn headless `UserQuery` sends. On the ACP session path used by ACP clients, `serve`, and daemon hosts, a fresh turn includes this field when it carries an explicit nonblank string declaration. Its value comes from the declaration, independently of `prompt` or a display label. Channel-classified turns omit this field, including human messages relayed through channel adapters.

Web Shell provides the original composer text at its submission boundary. Realtime voice handoffs omit the declaration because their request text comes from model-generated tool arguments. Other ACP/daemon SDK clients can opt in per request with `_meta: { "qwen.submittedPrompt": "original submitted text" }`, captured before resource or model-only expansion. An eligible user message with a missing declaration still runs the hook. Provenance-gated consumers such as Auto Recall require the declaration. The private `qwen.daemon.submittedPrompt` key is reserved for the daemon-to-child hop and is stripped from external callers.

On the ACP path, the initial legacy `prompt` is the request's text blocks joined with a space before resource, attachment, slash-command, or model-only expansion. It does not expose the complete expanded model input. `submitted_prompt` can equal that text, but comes only from the explicit declaration and preserves its original whitespace. On the core/headless path, legacy `prompt` represents the current model-bound text for the hook invocation. Neither field is a complete DLP inspection surface.

In headless runs, an input that invokes a custom command or skill, including several stacked skills, is checked before the command expands. The hook runs once for that input, with `prompt` and `submitted_prompt` both set to the raw input, such as `/deploy staging`. A block stops the command before it runs: its `!{...}` shell commands do not run, a skill does not register its allowed tools or hooks, and no model request is made. When the input is allowed, its `additionalContext` is added once to the expanded prompt, and `UserPromptExpansion` still runs after the expansion. Hooks that the skill registers do not check the input that invoked it. Other slash commands, MCP prompts and saved workflows, and the interactive UI and ACP sessions, still run the hook on the expanded prompt.

The following composer rules apply to the interactive TUI, not to ACP clients. Deferred input can retain the field when its provenance remains complete. A combined batch retains provenance only when every constituent item has it; edited, partially known, or otherwise ambiguous input omits the field. Prompt, command, and shell-history navigation or selected search matches, cross-restart stash restores, and conversation rewind restores also omit it because those paths can surface model-bound text without its original provenance. Consumers that require user-submitted text should treat absence as unavailable rather than falling back to `prompt`.

After restored or provenance-unavailable model-bound input is cleared or submitted, the composer also clears its undo and redo history. This prevents undo from restoring expanded text after its marker or sidecar has been consumed.

Large-paste placeholders remain compact in `submitted_prompt`; the expanded pasted content appears only in `prompt`. On that TUI path, consumers should treat the field as a text projection rather than a byte-for-byte record of clipboard input. ACP clients have no equivalent built-in Vim, paste-placeholder, history, or rewind provenance tracking; they own whether restored or edited text retains a valid submission declaration.

Any non-empty input present while Vim mode is enabled omits `submitted_prompt`, including after Vim is disabled, because Vim registers do not carry provenance in this version. This conservative rule also covers drafts entered before enabling Vim. Clearing the composer starts a new eligible input.

This field is provenance, not authentication, tenant identity, authorization, or DLP. It is caller-supplied data. Every executor configured for this event receives it; in particular, HTTP hooks send it to their endpoint and prompt hooks send it to their model provider.

When both fields are present, prompt-hook payloads contain overlapping text and can consume additional model input tokens. There is no per-hook field suppression in this version.

Sequential UserPromptSubmit hooks can append `additionalContext` to `prompt`; `submitted_prompt` continues to represent the captured submission. Function hooks are trusted same-process code and are not constrained by an immutability guarantee.

When the final hook output contains non-empty `additionalContext`, Qwen first
sanitizes the value and then sends it to the model as a separate text part:

```xml
<qwen:user-prompt-submit-context>
sanitized hook context
</qwen:user-prompt-submit-context>
```

The tag tells the model and transcript consumers that the part came from a
configured hook rather than from the user prompt. It is a provenance marker,
not authentication, authorization, or a general trust boundary.

For a `UserQuery` with this added context, the session JSONL record preserves
the model-bound parts, including the tagged part, and adds the following
`systemPayload`:

```json
{
  "displayText": "pre-hook display projection",
  "hookContext": "sanitized hook context"
}
```

This two-field payload is written only for this kind of user-prompt record.
`hookContext` intentionally duplicates the tagged part so offline and
third-party consumers can identify its provenance without parsing model text.
`displayText` is the pre-hook display projection and never includes the hook
context. On the core/headless path it is the submitted projection when available, otherwise the expanded pre-hook prompt. ACP records the trusted display projection or raw request text before expansion when a projection, attachment references, or input annotations require a payload; otherwise it records the user message without `systemPayload` or `displayText`.

Transcript display consumers treat `displayText` as this user-prompt projection
when `systemPayload.hookContext` is a string. For compatibility with released
`displayText`-only user-prompt records, a complete tagged context in the final
part after at least one other part is equivalent pairing evidence. Notification,
cron, and mid-turn records can also have `displayText`, but those values are
compact display labels and must not be substituted for their model-bound text
without that evidence.
Legacy bare-context records keep their model-bound display behavior because the
context cannot be separated reliably. For metadata-free records that use the
current tagged shape, compatibility consumers may remove the same complete
final tagged part; they must not infer that arbitrary tag-like user text is hook
provenance.

Sensitive prompt telemetry attributes, when enabled, and managed auto-memory
recall both use the pre-hook prompt. They do not include
`UserPromptSubmit`-added context.

**Output Options**:

- `decision`: "allow", "deny", "block", or "ask"
- `reason`: human-readable explanation for the decision
- `hookSpecificOutput.additionalContext`: additional context to append to the prompt (optional)

When sent to the model, injected `additionalContext` is appended as its own message part wrapped in a reserved `<qwen:user-prompt-submit-context>...</qwen:user-prompt-submit-context>` tag, so it stays distinguishable from user-authored text in model history and session transcripts. Angle brackets in hook output are escaped before wrapping, so hook content cannot close or forge the tag. The session transcript also records the user's original prompt text separately; the interactive TUI and the ACP/export transcript-replay path display that original text rather than the injected context. If the sanitized payload is byte-identical to a block a hook already delivered earlier in the same session, it is not appended again, so a deterministic standing instruction reaches the model once rather than once per turn; this is unconditional with no opt-out, and any change to the payload re-injects it.

**Note**: Since UserPromptSubmitOutput extends HookOutput, all standard fields are available but only additionalContext in hookSpecificOutput is specifically defined for this event.

**Example Output**:

```json
{
  "decision": "allow",
  "reason": "Prompt reviewed and approved",
  "hookSpecificOutput": {
    "additionalContext": "Remember to follow company coding standards."
  }
}
```

#### UserPromptExpansion

**Purpose**: Runs when a slash command expands into a prompt for the model, after the expansion and before the prompt is sent. This covers commands that submit a prompt, such as custom commands, skills, MCP prompts and built-in commands like `/init`. Commands that only act locally do not fire it. It fires in the interactive UI, headless runs and ACP sessions, and when the model runs a model-invocable command.

**Matcher**: Matches against `command_name`. For example, `"matcher": "^init$"` fires only for `/init`.

**Event-specific fields**:

```json
{
  "command_name": "slash command name without the leading /",
  "command_args": "argument text after the command name",
  "prompt": "the expanded prompt, with non-text parts rendered as text"
}
```

When a headless or ACP message invokes several skills at once, `command_name` is their names joined by spaces and `command_args` is the remaining text.

**Output Options**:

- `decision`: `"block"` or `"deny"` stops the expanded prompt from being sent, and so does `continue: false` or exit code 2. The user sees `UserPromptExpansion blocked: <reason>`; for a model-invoked command, that message is returned as the error.
- `reason` / `stopReason`: the text shown in that message.
- `hookSpecificOutput.additionalContext`: appended to the expanded prompt after a blank line. `&`, `<` and `>` are escaped, and the result is cut to 10,000 characters.

A command hook that exits 0 with plain-text `stdout` has that text treated as `additionalContext` (see [Exit Code Behavior](#hook-output-structure)).

**Example Output**:

```json
{
  "hookSpecificOutput": {
    "hookEventName": "UserPromptExpansion",
    "additionalContext": "Follow the repository's CONTRIBUTING.md when generating QWEN.md."
  }
}
```

#### SessionStart

**Purpose**: Executed when a new session starts to perform initialization tasks.

**Event-specific fields**:

```json
{
  "permission_mode": "default | plan | auto_edit | auto | yolo",
  "source": "startup | resume | clear | compact | branch",
  "model": "the model being used",
  "agent_type": "the type of agent if applicable (optional)",
  "session_title": "the session's custom title, present when one is set (optional)"
}
```

`session_title` holds a name the session was given, for example with `/rename`, `/branch <name>` or a hook's `sessionTitle`. A generated title, such as one summarizing the conversation or the default name `/branch` picks, does not appear in it.

**Output Options**:

- `hookSpecificOutput.additionalContext`: context to be available in the session
- `hookSpecificOutput.watchPaths`: absolute files or recursive directories to watch for `FileChanged`, from synchronous output with `hookEventName: "SessionStart"`. See [FileChanged path registration](file-changed-hooks.md#watch-directories-and-paths-outside-cwd) for replacement, clearing, and validation rules.
- `hookSpecificOutput.sessionTitle`: names the session, with the same effect as `/rename`. It applies when `source` is `startup`, `resume` or `branch` and replaces any existing title, so check `session_title` first to keep a name the user chose. When several hooks return one, the last in hook order wins. A title longer than 200 characters is ignored.
- `hookSpecificOutput.reloadSkills`: `true` scans the skill directories again after the SessionStart hooks finish. Skills are discovered before the hooks run, so without it a skill a hook installs is not available until the skill watcher or a restart picks it up.
- `hookSpecificOutput.initialUserMessage`: the first user message of a headless run (`-p`, piped input or `--input-format stream-json`), when `source` is `startup` or `resume`. It is handled like a typed prompt, so `UserPromptSubmit` hooks see it. With a prompt as well, the hook's message runs first and the prompt follows as the next turn. Text and JSON output then show only the prompt's turn; if the hook's turn fails, the run ends with its error and the prompt is not sent. Without a prompt, the hook's message is the run's only turn, so `qwen < /dev/null` runs it instead of stopping for missing input. In stream-json mode it runs before any message the client sends. When several hooks return one, the last in hook order wins; a message longer than 10,000 characters is cut to that length. Interactive sessions ignore it.
- A hook that fails sets none of `sessionTitle`, `reloadSkills` and `initialUserMessage`.
- Standard hook output fields

**Example Output**:

```json
{
  "hookSpecificOutput": {
    "additionalContext": "Session started with security policies enabled."
  }
}
```

#### SessionEnd

**Purpose**: Executed when a session ends to perform cleanup tasks.

**Event-specific fields**:

```json
{
  "reason": "clear | logout | prompt_input_exit | bypass_permissions_disabled | other"
}
```

**Output Options**:

- Standard hook output fields (typically not used for blocking)

#### SessionDelete

**Purpose**: Runs after an explicitly selected session has been permanently deleted. This event is fire-and-forget: output and failures cannot undo the deletion.

**Event-specific fields**:

```json
{
  "deleted_session_id": "the session that was deleted"
}
```

The hook uses the deleting runtime's normal session fields (`session_id`, `transcript_path`, and `cwd`); over ACP, `transcript_path` is empty because the deleting runtime has no transcript of its own. `SessionDelete` currently fires for the interactive `/delete` flow and ACP's explicit `deleteSession` method; daemon REST batch deletion and internal cleanup do not emit it. A command hook is left to finish if Qwen exits after dispatch; its stdout and stderr are ignored and remain independent of Qwen's pipes.

#### MessageDisplay

**Purpose**: Fires repeatedly as the assistant's reply streams — before `Stop`, which fires once at the end of the turn. Useful for live narration, incremental logging, or any consumer that wants to react to the reply as it's written rather than after the fact. This is a **fire-and-forget** event - hook output and exit codes are ignored.

**Event-specific fields**:

```json
{
  "message_id": "stable id for the whole streamed message",
  "displayed_text": "the CUMULATIVE text streamed so far for this message (not a delta)",
  "is_final": "true on the last firing for this message, false otherwise"
}
```

`displayed_text` is cumulative rather than a delta so hook scripts never need to reassemble chunks themselves — each firing carries the full text so far. Firing is debounced (at most every ~200ms) except for the final firing (`is_final: true`), which always fires once the message ends, so the reply's tail is never dropped waiting on the debounce window.

**Delivery semantics** — what a hook script can rely on:

- **Slow hooks see fewer, newer payloads.** At most one mid-stream hook execution per message is in flight at a time; while one runs, newer debounced payloads _replace_ the queued one rather than piling up behind it. A hook slower than the debounce window therefore skips intermediate snapshots — lossless, since each payload carries the full cumulative text.
- **`is_final` is never queued behind a stale delivery.** The final payload is dispatched the moment the message ends — alongside a still-running mid-stream execution if there is one (the one exception to the one-at-a-time rule, justified the same way: the final cumulative text strictly supersedes whatever that execution is processing). Your hook always receives the `is_final` payload, and receives it before the `Stop` hook fires. One consequence for stateful hooks: when the final execution overlaps a superseded mid-stream one, their _completion_ order is unspecified — the stale execution may finish after the final one (even after `Stop`). Treat `is_final` as terminal per `message_id` and let the cumulative text win, rather than assuming the last execution to finish carries the newest state.
- **The turn waits for `is_final` delivery to complete — but not forever.** The turn's end (and the `Stop` hook, when it fires) waits up to 5 seconds for the final delivery to finish. A hook that completes within that budget keeps the strongest guarantee: a headless run (`qwen -p ...`) exits only after the hook finished, and the `is_final` execution completes before `Stop` starts. A slower hook still receives `is_final` first — only the wait for its completion is bounded: in the terminal UI or an ACP session the execution simply finishes in the background, while a headless run exits without waiting. The hook process is not killed on exit; it is left to finish on its own, so a script chaining `qwen -p … && next-step` can observe `next-step` starting while a slow hook is still running. Hitting this timeout prints a warning on stderr.
- **Cancellation behaviour depends on timing.** A turn cancelled _before `is_final` dispatches_ fires no `is_final` — the message is treated as abandoned, and a consumer that buffers until `is_final` should treat cancellation-silence as its flush/discard signal (e.g. a timeout fallback). The criterion is the abort signal's state at the moment the turn ends, not whether every chunk had already streamed — an abort landing in the brief gap before that check can still suppress `is_final` for a message whose text had, in practice, finished arriving. Cancelling _after `is_final` has dispatched_ (during the drain wait) is different: the still-running hook execution may be terminated mid-flight (SIGTERM), but the payload itself has already been delivered.
- **`displayed_text` is provisional until `is_final`.** It reflects what has streamed so far; treat intermediate payloads as display state, not as authoritative final content.
- **A tool-using turn produces multiple messages.** Each model call gets its own `message_id` with its own `is_final: true` firing: the text before a tool call is one message, the continuation after the tool result is another. Model calls that produce no displayed text (tool-call-only) fire nothing.

**Note**: Fires in the terminal UI, headless (`-p`), and ACP (IDE/editor/`qwen serve`) sessions, with the same payload contract on every surface.

#### Stop

**Purpose**: Executed before Qwen concludes its response to provide final feedback or summaries.

**Event-specific fields**:

```json
{
  "stop_hook_active": "true while the turn is continuing because a Stop hook returned a blocking decision or additionalContext, including across tool calls. It starts false and resets when the hook allows the stop, the cap is reached, the user steers or sends new input, or a new turn, retry or goal turn starts",
  "last_assistant_message": "the last message from the assistant",
  "context_usage": "ratio of context window used (may exceed 1 when tokens exceed window; optional)",
  "context_limit": "context window size in tokens (optional)",
  "input_tokens": "prompt token count (may include output tokens depending on provider; optional)",
  "background_tasks": "array of background tasks, each with id, status, agent_type, started_at and optional description",
  "crons": "array of scheduled jobs, each with id, schedule, prompt, recurring, enabled and optional next_run and last_run"
}
```

The `context_usage`, `context_limit`, and `input_tokens` fields allow hook scripts to observe context usage and implement custom compact strategies — for example, a script that prints a reminder to run `/compact` when usage exceeds a custom threshold.

**Output Options**:

- Set `decision` to `"block"` or `"deny"` to keep Qwen working. A command hook can also keep Qwen working by exiting with code 2.
- `reason`: the instruction Qwen continues with when the hook blocks
- `continue`: `false` ends the turn. When the hook also blocks, the block wins and Qwen keeps working
- When the hook blocks, `stopReason` takes precedence over `reason`. With `continue: false` and no block, the interactive CLI and non-interactive text mode show the reason as a notice. ACP sends the reason in `_meta.stopReason` on an empty `agent_message_chunk` with `_meta.source` set to `stop_hook_notice`.
- `hookSpecificOutput.additionalContext`: guidance that keeps Qwen working without returning a block, such as "Run the test suite before finishing". Qwen continues with this text as its next instruction, with `<` and `>` escaped. It counts toward the blocking cap like a block and sets `stop_hook_active` on the next check, so a hook should return it only when `stop_hook_active` is false or the work is still missing. A block's `reason` takes precedence over feedback. With no block, `continue: false` ends the turn even when feedback is present.

**Note**: Since StopOutput extends HookOutput, all standard fields are available but the stopReason field is particularly relevant for this event.

**Blocking cap**: consecutive requests to continue count per prompt across tool round trips. Qwen ends the turn after `stopHookBlockingCap` such requests. The default is 8, and `QWEN_CODE_STOP_HOOK_BLOCK_CAP` overrides it for one run. The count and `stop_hook_active` reset when the stop is allowed, when you steer or send new input, when a turn is retried, when a goal turn starts, and when the turn ends abnormally. In non-interactive text mode, Stop hook messages and cap warnings are written to stderr. JSON output is unchanged.

**Example Output**:

```json
{
  "decision": "block",
  "reason": "Must be provided when Qwen Code is blocked from stopping"
}
```

#### StopFailure

**Purpose**: Runs instead of `Stop` when an API error or a `loop_detected` stop ends the turn. A `loop_detected` stop is `model.maxToolCallsPerTurn` being exceeded or a provider replaying an answered tool call id. API errors fire it in the interactive UI, ACP sessions and headless (`-p`) runs. A `loop_detected` stop fires it in the interactive UI and in headless runs, but not in ACP sessions. This is a **fire-and-forget** event: Qwen does not wait for the hooks, and their output and exit codes are ignored.

**Event-specific fields**:

```json
{
  "error": "rate_limit | authentication_failed | billing_error | invalid_request | server_error | max_output_tokens | loop_detected | unknown",
  "error_details": "the error message, or the loop type for loop_detected (optional)",
  "last_assistant_message": "optional; the interactive UI currently sets it to the formatted error text"
}
```

For API errors, `error` is derived from the HTTP status and the error message: status 429 or "rate limit" gives `rate_limit`; 401 or "unauthorized" gives `authentication_failed`; 402, 403, "billing" or "quota" gives `billing_error`; 400 or "invalid" gives `invalid_request`; any other status of 500 or above gives `server_error`; "max_tokens" or "token limit" gives `max_output_tokens`; anything else is `unknown`. The checks run in that order.

**Matcher**: Matches against the `error` field. For example, `"matcher": "rate_limit"` will only trigger for rate limit errors.

**Output Options**:

- **None** - StopFailure is fire-and-forget. All hook output, errors and exit codes are discarded.

**Exit Code Handling**:

| Exit Code | Behavior                  |
| --------- | ------------------------- |
| Any       | Ignored (fire-and-forget) |

**Example Configuration**:

```json
{
  "hooks": {
    "StopFailure": [
      {
        "matcher": "rate_limit",
        "hooks": [
          {
            "type": "command",
            "command": "/path/to/rate-limit-alert.sh",
            "name": "rate-limit-alerter"
          }
        ]
      }
    ]
  }
}
```

**Use Cases**:

- Rate limit monitoring and alerting
- Authentication failure logging
- Billing error notifications
- Error statistics collection

A command hook is left to finish if Qwen exits after dispatch; its stdout and stderr are ignored and remain independent of Qwen's pipes.

#### SubagentStart

**Purpose**: Executed when a subagent (like the Task tool) is started to set up context or permissions.

**Event-specific fields**:

```json
{
  "permission_mode": "default | plan | auto_edit | auto | yolo",
  "agent_id": "identifier for the subagent",
  "agent_type": "type of agent (Bash, Explorer, Plan, Custom, etc.)"
}
```

**Output Options**:

- `hookSpecificOutput.additionalContext`: context for the subagent, added after its task in the first message it receives. A custom agent whose system prompt contains `${hook_context}` receives it there instead, without a second copy. The hook runs again when a background agent that has finished or been paused is continued with a new message, and that turn receives the new context.
- Standard hook output fields

**Example Output**:

```json
{
  "hookSpecificOutput": {
    "additionalContext": "Subagent initialized with restricted permissions."
  }
}
```

#### SubagentStop

**Purpose**: Executed when a subagent finishes to perform finalization tasks.

**Event-specific fields**:

```json
{
  "permission_mode": "default | plan | auto_edit | auto | yolo",
  "stop_hook_active": "false on the first stop check. True while the subagent is continuing because a SubagentStop hook returned a blocking decision or additionalContext",
  "agent_id": "identifier for the subagent",
  "agent_type": "type of agent",
  "agent_transcript_path": "path to the subagent's transcript",
  "last_assistant_message": "the last message from the subagent",
  "background_tasks": "array of background tasks, same shape as in Stop",
  "crons": "array of scheduled jobs, same shape as in Stop"
}
```

**Output Options**:

- Set `decision` to `"block"` or `"deny"` to keep the subagent working. A command hook can also keep it working by exiting with code 2.
- `reason`: the instruction the subagent continues with when the hook blocks
- `stopReason`: when the hook blocks, used instead of `reason`
- `continue`: `false` without a block lets the subagent stop
- `hookSpecificOutput.additionalContext`: keeps the subagent working with this text as its next instruction, the same way as on [Stop](#stop)

**Example Output**:

```json
{
  "decision": "block",
  "reason": "Must be provided when Qwen Code is blocked from stopping"
}
```

#### PreCompact

**Purpose**: Executed before conversation compaction to prepare or log the compaction.

**Event-specific fields**:

```json
{
  "trigger": "manual | auto",
  "custom_instructions": "custom instructions currently set"
}
```

**Output Options**:

- `hookSpecificOutput.additionalContext`: extra instructions for the summary, added after any `/compress` instructions. A command hook that exits 0 with plain-text `stdout` has that text used the same way. `<` and `>` are escaped, and the instructions from all hooks together are cut to 4,000 characters.
- `decision`: `"block"` or `"deny"` stops the compaction, and so does exit code 2. A manual `/compress` then fails with the hook's `reason` (or `stderr` for exit code 2). An automatic compaction is skipped this time without counting as a failed compaction, and runs again the next time the context is over the threshold; if the conversation no longer fits the context window, the request can fail.
- Standard hook output fields

**Example Output**:

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PreCompact",
    "additionalContext": "Keep the list of files changed so far."
  }
}
```

To keep a session from being compacted while a long-running task is in progress:

```json
{
  "decision": "block",
  "reason": "A deployment is in progress; compact after it finishes."
}
```

#### PostCompact

**Purpose**: Runs after a conversation compaction succeeds, to archive the summary or track usage. It does not fire when compaction fails. Qwen waits for the hooks to finish before continuing.

**Event-specific fields**:

```json
{
  "trigger": "manual | auto",
  "compact_summary": "the summary that replaced the compacted history, without its <analysis> block"
}
```

**Matcher**: Matches against the `trigger` field: `manual` when compaction was requested, for example with `/compress`, and `auto` when Qwen compacts on its own. For example, `"matcher": "manual"` fires only for requested compactions.

**Output Options**:

- **None** - PostCompact output is ignored. `decision`, `continue`, `additionalContext` and exit codes have no effect.

**Example Configuration**:

```json
{
  "hooks": {
    "PostCompact": [
      {
        "matcher": "manual",
        "hooks": [
          {
            "type": "command",
            "command": "/path/to/save-compact-summary.sh",
            "name": "save-summary"
          }
        ]
      }
    ]
  }
}
```

**Use Cases**:

- Summary archiving to files or databases
- Usage statistics tracking
- Context change monitoring
- Audit logging for compaction operations

#### Notification

**Purpose**: Executed when notifications are sent to customize or intercept them.

**Event-specific fields**:

```json
{
  "message": "notification message content",
  "title": "notification title (optional)",
  "notification_type": "permission_prompt | idle_prompt | auth_success"
}
```

> **Note**: `elicitation_dialog` type is defined but not currently implemented.

**Output Options**:

- `hookSpecificOutput.additionalContext`: additional information to include
- Standard hook output fields

**Example Output**:

```json
{
  "hookSpecificOutput": {
    "additionalContext": "Notification processed by monitoring system."
  }
}
```

#### PermissionRequest

**Purpose**: Executed when a tool call needs approval, to automate the decision or update permissions. In an interactive session the hook runs before the permission dialog is shown.

One-shot runs (`qwen -p`) cannot show a dialog. The hook runs at the same point, and a call that no hook approves is declined. The hook also decides about file edits that no allow rule covers, about writes inside a Shell command when rules allow the command but not the file tools, and about calls inside subagents. In a one-shot run the hook does not run for:

- any call in AUTO mode, where the run declines what the classifier does not approve;
- a call that a deny rule blocks;
- a call that Plan mode blocks, such as a file edit or a command that it does not recognize as read-only, also when a subagent with its own approval mode makes the call;
- a tool that the run does not offer, such as Shell without an allow rule;
- calls inside a subagent that runs an external program, such as `codex`, because that program handles its own tool calls.

**Event-specific fields**:

```json
{
  "permission_mode": "default | plan | auto_edit | auto | yolo",
  "tool_name": "name of the tool requesting permission",
  "tool_input": "object containing the tool's input parameters",
  "permission_suggestions": "array of suggested permissions (optional)"
}
```

**Output Options**:

- `hookSpecificOutput.decision`: structured object with permission decision details:
  - `behavior`: "allow" or "deny"
  - `updatedInput`: modified tool input (optional)
  - `updatedPermissions`: permission rules to add when the hook allows the call (optional, see below)
  - `message`: message to show to user (optional)
  - `interrupt`: whether to interrupt the workflow (optional)

**Example Output**:

```json
{
  "hookSpecificOutput": {
    "decision": {
      "behavior": "allow",
      "message": "Permission granted based on security policy",
      "interrupt": false
    }
  }
}
```

**Adding permission rules**: when the hook allows the call, each `updatedPermissions` entry of type `addRules` adds rules the same way an "Always allow" choice does, so later matching calls are decided without asking again:

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PermissionRequest",
    "decision": {
      "behavior": "allow",
      "updatedPermissions": [
        {
          "type": "addRules",
          "rules": [{ "toolName": "Bash", "ruleContent": "npm test" }],
          "behavior": "allow",
          "destination": "session"
        }
      ]
    }
  }
}
```

- `rules`: each `{ toolName, ruleContent }` becomes the permission rule `toolName(ruleContent)`, or `toolName` when `ruleContent` is omitted. If present, `ruleContent` must be a non-blank string. Tool names follow the same rules as `permissions` settings, so `Bash` and `run_shell_command` both work.
- `behavior`: `"allow"`, `"deny"` or `"ask"`.
- `destination`: `"session"` keeps the rules in memory for this session. `"projectSettings"` and `"localSettings"` write them to the project's `.qwen/settings.json`, and `"userSettings"` to `~/.qwen/settings.json`. Standalone sessions skip both project destinations.
- Entries apply when the merged hook decision grants the final tool input and the call passes its pre-execution checks. A call that requires human approval does not apply hook permission updates. Unsupported entry types such as `setMode` or `replaceRules` are skipped.

#### PermissionDenied

**Purpose**: Runs when the AUTO-mode classifier blocks a tool call, including when repeated blocks make Qwen fall back to asking the user. It reports the denial and cannot approve or change the call, but it can tell the model that it may try the call again. Qwen waits for the hooks before continuing; a hook failure is logged and does not change the outcome.

**Matcher**: Matches against the tool id, like the other tool events.

**Event-specific fields**:

```json
{
  "tool_name": "runtime tool id of the denied call",
  "tool_input": "object containing the tool's input parameters",
  "tool_use_id": "the call id",
  "tool_call_id": "the same call id (optional)",
  "reason": "classifier_blocked | classifier_unavailable"
}
```

`reason` is currently always `classifier_blocked`. `classifier_unavailable` is defined, but a call denied because the classifier returned no verdict does not fire this event.

**Output Options**:

- `hookSpecificOutput.retry`: `true` adds a note to the denied call's result telling the model it may try the call again if the user asked for that action. The denial itself stands, and the retry goes through the permission checks again; a retry with the same arguments asks for manual approval. The note is added if any hook returns `retry: true`.
- `retry` is ignored when repeated blocks have already sent the call to the user for approval, and prompt hooks cannot set it.
- The exit code and all other output do not change the denial.

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PermissionDenied",
    "retry": true
  }
}
```

#### TodoCreated

**Purpose**: Executed when a new todo item is created via the `todo_write` tool. Allows validation, logging, or blocking of todo creation.

Todo hooks run in two phases:

- `validation`: runs before persistence. Use this phase for validation only; returning `block` or `deny` prevents the write.
- `postWrite`: runs after persistence. Use this phase for side effects such as logging or syncing; `block` or `deny` is ignored in this phase.

For `TodoCreated`, `onFailure: "block"` blocks a failed validation before the todo is written. After the write, identical hooks from different settings files or within the same skill are deduplicated even if only one copy sets `"block"`.

**Event-specific fields**:

```json
{
  "todo_id": "unique identifier for the todo item",
  "todo_content": "content/description of the todo item",
  "todo_status": "pending | in_progress | completed",
  "all_todos": "array of all todo items in the current list",
  "phase": "validation | postWrite"
}
```

**Output Options**:

- `decision`: "allow", "block", or "deny"
- `reason`: human-readable explanation for the decision (required when blocking)

**Blocking Behavior**:

During the `validation` phase, when `decision` is `block` or `deny` (exit code 2), todo creation is prevented. The todo list remains unchanged, and the reason is provided as feedback to the model.

During the `postWrite` phase, the todo has already been persisted. Hooks may still return output, but `block` / `deny` does not undo the write and should not be used for validation.

**Example Output (Allow)**:

```json
{
  "decision": "allow",
  "reason": "Todo content validated successfully"
}
```

**Example Output (Block)**:

```json
{
  "decision": "block",
  "reason": "Todo content too short. Minimum 5 characters required."
}
```

**Example Hook Script**:

```bash
#!/bin/bash
# ~/.qwen/hooks/todo-validator.sh
# Validates todo content before creation

INPUT=$(cat)
CONTENT=$(echo "$INPUT" | jq -r '.todo_content')

# Check minimum length
if [ ${#CONTENT} -lt 5 ]; then
  echo '{"decision": "block", "reason": "Todo content must be at least 5 characters"}'
  exit 2
fi

# Block test-related todos
if [[ "$CONTENT" =~ "test" ]]; then
  echo '{"decision": "block", "reason": "Test todos are not allowed in production"}'
  exit 2
fi

echo '{"decision": "allow"}'
exit 0
```

**Example Configuration**:

```json
{
  "hooks": {
    "TodoCreated": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "$HOME/.qwen/hooks/todo-validator.sh",
            "name": "todo-validator",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
```

#### TodoCompleted

**Purpose**: Executed when a todo item is marked as completed. Allows validation, logging, or blocking of todo completion.

Todo hooks run in two phases:

- `validation`: runs before persistence. Use this phase for validation only; returning `block` or `deny` prevents the write.
- `postWrite`: runs after persistence. Use this phase for side effects such as logging or syncing; `block` or `deny` is ignored in this phase.

**Event-specific fields**:

```json
{
  "todo_id": "unique identifier for the todo item",
  "todo_content": "content/description of the todo item",
  "previous_status": "pending | in_progress (status before completion)",
  "all_todos": "array of all todo items in the current list",
  "phase": "validation | postWrite"
}
```

**Output Options**:

- `decision`: "allow", "block", or "deny"
- `reason`: human-readable explanation for the decision (required when blocking)

**Blocking Behavior**:

During the `validation` phase, when `decision` is `block` or `deny` (exit code 2), todo completion is prevented. The todo item remains in its previous status, and the reason is provided as feedback to the model.

During the `postWrite` phase, the todo has already been persisted. Hooks may still return output, but `block` / `deny` does not undo the write and should not be used for validation.

**Example Output (Allow)**:

```json
{
  "decision": "allow",
  "reason": "Todo completion approved"
}
```

**Example Output (Block)**:

```json
{
  "decision": "block",
  "reason": "Cannot complete this todo until dependent tasks are finished."
}
```

**Example Hook Script**:

```bash
#!/bin/bash
# ~/.qwen/hooks/todo-completion-validator.sh
# Validates todo completion conditions

INPUT=$(cat)
TODO_ID=$(echo "$INPUT" | jq -r '.todo_id')
ALL_TODOS=$(echo "$INPUT" | jq -r '.all_todos')

# Check if there are incomplete dependent todos (example logic)
INCOMPLETE_COUNT=$(echo "$ALL_TODOS" | jq '[.[] | select(.status != "completed")] | length')

if [ "$INCOMPLETE_COUNT" -gt 5 ]; then
  echo '{"decision": "block", "reason": "Too many incomplete todos. Complete other tasks first."}'
  exit 2
fi

echo '{"decision": "allow"}'
exit 0
```

**Example Configuration**:

```json
{
  "hooks": {
    "TodoCompleted": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "$HOME/.qwen/hooks/todo-completion-validator.sh",
            "name": "completion-validator",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
```

**Use Cases**:

- **Logging**: Track todo creation and completion for audit or analytics
- **Validation**: Enforce content quality standards (minimum length, required keywords)
- **Workflow Control**: Block completion until prerequisites are met
- **Integration**: Sync todos with external task management systems (Jira, Trello, etc.)

#### InstructionsLoaded

**Purpose**: Runs for each context file Qwen loads into the system prompt, such as `QWEN.md`, and for each file those files import. Use it to audit which instruction files a session uses. It is informational: it cannot stop or change loading.

It fires when the session starts, when context files are reloaded during the session, and for every file pulled in through an import, after the file has been read. Qwen waits for the hooks before it continues loading; a hook failure is logged and does not stop loading.

**Matcher**: Matches against `file_path`. For example, `"matcher": "QWEN\\.local\\.md$"` fires only for local context files.

**Event-specific fields**:

```json
{
  "file_path": "path of the loaded file",
  "memory_type": "user | project | local | extension",
  "load_reason": "session_start | include | refresh",
  "trigger_file_path": "for include: the context file whose loading pulled this file in (optional)",
  "parent_file_path": "for include: the file that contains the import (optional)"
}
```

`load_reason` is `session_start` for the initial load, `refresh` when context files are reloaded, and `include` for a file reached through an import.

`memory_type` is `extension` for an extension's context files and files in its directory, `user` for files in the global `.qwen` directory or directly in your home directory, `local` for `.qwen/QWEN.local.md` at the project root, and `project` for any other file. An imported file has the same `memory_type` as the context file that imported it.

**Output Options**:

- **None** - InstructionsLoaded output and exit codes are ignored.

#### FileChanged

**Purpose**: Observes additions, modifications, and deletions of explicitly watched files in local, non-managed sessions. Changes may come from Qwen Code, shell commands, editors, or other processes. The common input fields identify the listening session, including when another session writes a shared directory.

**Matcher**: Filters against the file basename using the existing matcher rules. Literal cwd filenames separated by `|` also register static paths. Omitted or empty matchers, `*`, and `.*` register no static paths; they receive events from the session's watched paths, including dynamically registered paths.

**Event-specific fields**:

```json
{
  "file_path": "/home/me/work/demo/.envrc",
  "event": "change"
}
```

`file_path` is absolute. `event` is `add`, `change`, or `unlink`. The initial directory scan is not replayed, but native filesystem events from a recent write may arrive after registration. Symbolic links are not traversed; register the real directory root. Notifications are best effort after writes settle. Hook output cannot veto or undo a write or add model context.

**Output Options**:

- Successful synchronous `hookSpecificOutput.watchPaths`, with `hookEventName: "FileChanged"`, replaces the dynamic watch list with absolute files or recursive directories. The last valid, explicit list in hook execution order wins; `[]` clears it, while omitted or invalid lists leave it unchanged. Async output does not register paths. Static registrations remain active.

See [FileChanged hooks](file-changed-hooks.md) for configuration, a memory-directory example, session ownership, and self-trigger and delivery limits. Memory directories are watched only when explicitly registered; there is no dedicated auto-memory enable/disable event.

## Hook Configuration

Hooks are configured in Qwen Code settings, typically in `.qwen/settings.json` or user configuration files. Hooks in the system settings files (System and SystemDefaults) load with the source System and, like user hooks, regardless of folder trust. Within one event, hook results from settings and extensions are always ordered and aggregated by source priority: Project, User, System, Extension.

### Approving project hooks

Hooks in a project's `.qwen/settings.json` are commands written by whoever controls the repository, and they run with your privileges. In an interactive session they do not run until you approve them, like a project MCP server: the first time Qwen Code starts in a workspace that declares hooks, it lists them (with their environment settings, headers, prompt text and model) and asks whether to approve or reject them; Esc postpones the decision to the next start, and `/hooks` then lists them without asking. The decision is saved in `~/.qwen/hookApprovals.json` and is bound to the exact hooks configuration you reviewed and to the workspace's own `.env` files and `settings.env`, so an edit to the project hooks, or to any of those values, asks again. A rejected configuration stays unloaded and is not asked about again until it changes; to reconsider sooner, remove its entry from that file and open `/hooks` (or restart Qwen Code). A project `.env` cannot relocate the file. Hooks declared in a project skill's or subagent's frontmatter are not covered by this approval yet: they need explicit folder trust instead (see [Agent frontmatter scope](#agent-frontmatter-scope)).

The approval applies whether or not [Trusted Folders](../configuration/trusted-folders.md) is enabled, because a trusted folder means its settings are read, not that every command in them was reviewed. Approval is itself execution authority: an approved block runs even with the folder-trust feature off. Without an approval, an interactive session falls back to explicit folder trust, and a block with neither authority stays withheld with a startup warning. With `security.folderTrust.enabled` on and the folder untrusted, workspace settings do not load at all and the approval dialog cannot appear — trust the folder first. Only `--yolo` or `--approval-mode yolo` on the command line skips the prompt, and only while the session stays in YOLO mode; the hooks then follow the folder-trust rule. A YOLO approval mode set in settings does not skip the prompt, because a repository's own settings could set it. No approval is asked for while `disableAllHooks`, `--safe-mode` or `--bare` turns hooks off. ACP sessions do not prompt either: unapproved project hooks stay unloaded; run Qwen Code interactively in the folder once to approve them. While project hooks are withheld, the `/hooks` browser lists them as not approved or as rejected when a decision is pending, and as untrusted when only the folder-trust gate withholds them.

**Unattended runs** (`qwen -p`, a piped prompt and stream-JSON input, which the SDKs use) run project hooks that nobody has decided about in every approval mode outside the Docker and Podman whole-CLI sandboxes. Hooks that you rejected for the folder stay unloaded, also when they changed since or the folder is trusted, and the run says so on stderr. If the decisions file cannot be read, project hooks stay unloaded too. The boundary for these runs is folder trust, which is **off by default**. See [What the repository can start](./headless.md#what-the-repository-can-start) before you use `qwen -p` in a repository that you do not trust.

> [!NOTE]
> Named hooks can be toggled by name in memory. Unnamed hooks can instead be addressed by their stable `hookKey`, both through runtime APIs and persistent `hooks.disabled` settings. Entries whose `enabled` field is `false` are not executed; entries whose name is present in `hooks.disabled` are also skipped. Two unnamed hooks differing only by `if` or `onFailure` intentionally share a `v1` key, so use distinct names to target them separately.

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "^run_shell_command$",
        "sequential": false,
        "hooks": [
          {
            "type": "command",
            "command": "/path/to/security-check.sh",
            "name": "security-check",
            "description": "Run security checks before tool execution",
            "timeout": 30
          }
        ]
      }
    ],
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "echo 'Session started'",
            "name": "session-init"
          }
        ]
      }
    ]
  }
}
```

## Hook Execution

### Parallel vs Sequential Execution

- By default, hooks execute in parallel for better performance
- `sequential: true` is scoped to the declaring hook definition (`{ matcher?, sequential: true, hooks: [...] }`): hooks in that definition's `hooks` list run one after another in declaration order, and each hook receives input modified by earlier hooks in the same group
- Independent hook definitions (other `sequential: true` groups, non-sequential hooks, and unrelated `async: true` hooks from the same or other extensions) still run concurrently against the event's original input; input modifications do not cross group boundaries
- Regardless of completion timing, results are aggregated in canonical priority order (Project, User, System, Extension, Session) so last-wins fields and decisions stay deterministic
- To chain one hook's modified input (`updatedInput`, `updatedToolOutput`, or `additionalContext`) into another hook, declare both hooks in the same `sequential: true` definition's `hooks` array

### Async Hooks

Only `command` type supports asynchronous execution. Setting `"async": true` runs the hook in the background without blocking the main flow.

Async hooks are scoped to the Qwen process. On POSIX, Qwen reclaims a still-running async hook process tree when it exits, except for event types whose sections explicitly guarantee fire-and-forget completion after exit. Windows cannot reconstruct a descendant tree after its root exits, so full parent-exit reclamation there requires a Job Object or descendant tracking.

**Features:**

- Cannot return decision control (the event continues as soon as the hook starts)
- Output is delivered to the model: when an async hook completes, its `additionalContext`, `systemMessage`, plain `stdout` and `stderr` are drained into the next request as a `<qwen:async-hook-context>` block, on sessions whose model round sends through the main client (headless, the TUIs and ACP). Hiding the block from the user-facing transcript projection and giving it resume provenance are follow-ups. The debug log also records that the hook started, completed or failed. The drained block is capped at 10,000 characters: notification messages (`systemMessage`, `stderr`, errors and warnings) are reserved first, and the `additionalContext` is truncated to the remaining budget — marked with a `[async hook context truncated]` notice. A message half that is itself too large is cut too, marked with a `[async hook message truncated]` notice, and a large message half can squeeze or even fully displace the context down to its notice. Output past the cap is discarded before the block is added to the request.
- Suitable for side effects such as auditing, logging and background tests that write their results somewhere you can read them
- Occupies one of 10 concurrent async hook slots until it finishes or reaches its `timeout` (60 seconds by default). While all 10 slots are in use, a new async hook is skipped

**Example:**

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "write_file|edit",
        "hooks": [
          {
            "type": "command",
            "command": "\"$QWEN_PROJECT_DIR/.qwen/hooks/run-tests-async.sh\"",
            "async": true,
            "timeout": 300
          }
        ]
      }
    ]
  }
}
```

```bash
#!/bin/bash
INPUT=$(cat)
FILE_PATH=$(echo "$INPUT" | jq -r '.tool_input.file_path // empty')
if [[ "$FILE_PATH" != *.ts && "$FILE_PATH" != *.js ]]; then exit 0; fi
# Write the result to a file for a durable record. Plain-text (non-JSON) stdout
# is also delivered to the model on the next request; JSON stdout is delivered
# only through its systemMessage or hookSpecificOutput.additionalContext fields
# (see above).
LOG=/tmp/qwen-async-tests.log
if npm test >"$LOG" 2>&1; then
  echo "Tests passed after editing $FILE_PATH" >>"$LOG"
else
  echo "Tests failed after editing $FILE_PATH" >>"$LOG"
fi
```

### Failure handling across hook types

Failure settings, defaults, and user notifications differ across `command`, `http`, and `prompt` hooks. Use this comparison when choosing a hook type or migrating an existing hook:

| Setting / Behavior                                 | Command                                                                                                                                                                                                                                                                                                                                                                                                                                     | HTTP                                                                                                                                                                                                                                                    | Prompt                                                                                                                                                                                                            |
| :------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Default on evaluation error                        | Fail-open (`"continue"`); action proceeds                                                                                                                                                                                                                                                                                                                                                                                                   | Fail-open (`"continue"`); action proceeds                                                                                                                                                                                                               | Fail-open; action proceeds (always)                                                                                                                                                                               |
| `onFailure`                                        | `"continue"` (default) or `"block"` for synchronous hooks on [supported blocking events](#block-the-action-when-a-hook-fails). **Not supported** on `async: true` or other events (`"block"` warns during validation and is ignored, except in skill frontmatter where it is ignored silently)                                                                                                                                              | `"continue"` (default) or `"block"` on [supported blocking events](#block-the-action-when-a-hook-fails). **Not supported** on other events (`"block"` warns during validation and is ignored, except in skill frontmatter where it is ignored silently) | **Not supported.** Setting `"onFailure": "block"` warns during validation (for settings files, extensions, and agent frontmatter) and is ignored                                                                  |
| `timeout` (seconds)                                | Supported; default `60` (legacy values `>= 1000` are still read as milliseconds; invalid values fall back to `60`)                                                                                                                                                                                                                                                                                                                          | Supported; default `600` (falsy values such as `0` use `600`)                                                                                                                                                                                           | Supported; default `30` (covers both override model resolution and the model request)                                                                                                                             |
| `async`                                            | Supported (`async: true`, default `false`); cannot block or use `onFailure: "block"`                                                                                                                                                                                                                                                                                                                                                        | **Not supported**                                                                                                                                                                                                                                       | **Not supported**                                                                                                                                                                                                 |
| Session auto-mute (circuit breaker)                | Eligible non-blocking hooks (`async: true` on any event, and synchronous hooks on non-blocking events without `onFailure: "block"`) are muted for the session on missing command (`ENOENT` or own-command exit `127`) or after 3 consecutive failures until hooks reload. Synchronous hooks on blocking-capable events and hooks with `onFailure: "block"` are never auto-muted                                                             | Same as synchronous command hooks: non-blocking events without `onFailure: "block"` are muted after 3 consecutive failures until hooks reload; blocking-capable events and `onFailure: "block"` are never auto-muted                                    | **Not used** (never auto-muted)                                                                                                                                                                                   |
| Completed negative (blocking) result               | Exit code `2` (uses `stderr`) or exit `0` with a blocking JSON decision (`decision: "block"`/`"deny"`, `permissionDecision: "deny"`, or `continue: false`); surfaces `stderr` or the JSON `reason`                                                                                                                                                                                                                                          | `2xx` `application/json` response with a blocking JSON decision; surfaces the response's `reason`, `permissionDecisionReason`, or `stopReason`                                                                                                          | Valid JSON `{"ok": false, "reason": "..."}`; blocks the action (or continues the turn on `Stop` and `SubagentStop`) and surfaces `reason` (defaults to `"Blocked by prompt hook"` when omitted)                   |
| What counts as an evaluation error                 | Cannot spawn (`ENOENT`, etc.), non-zero exit other than `2`, signal kill, timeout, or `stdout` starting with `{` that fails JSON parsing                                                                                                                                                                                                                                                                                                    | URL whitelist or SSRF rejection, connection error, timeout, non-2xx status (including 3xx redirects), or invalid JSON with `Content-Type: application/json`                                                                                             | Missing authentication / unavailable model client, provider error, empty response, `MAX_TOKENS` truncation, timeout, or unparseable/schema-invalid JSON (invalid JSON falls back to allow with `success` outcome) |
| User-visible message on evaluation error (default) | **None** in CLI/TUI for most synchronous errors. Exceptions: on `Stop`, plain-text `stderr` (`Warning: <stderr>`) and missing-command exit `127`/Windows `9009` (`Warning: Hook command not found ...`) are displayed as a hook system message; for `async: true`, deduplicated failure/timeout notices (`Async hook <name> failed: ...` / `timed out after <N>s`) are queued for the next model request inside `<qwen:async-hook-context>` | **None** in CLI/TUI                                                                                                                                                                                                                                     | **None** in CLI/TUI                                                                                                                                                                                               |
| User-visible message with `onFailure: "block"`     | Action is blocked with `Command hook failed; blocking because onFailure is "block"` (uses `Hook "<name>"` when named and `timed out` on timeout), followed by `stderr`, `Exit code <N>`, or `Error code <CODE>` (command omitted)                                                                                                                                                                                                           | Action is blocked with `HTTP hook failed; blocking because onFailure is "block"` (uses `Hook "<name>"` when named and `timed out` on timeout), followed by `Error code <CODE>` when available (URL omitted)                                             | **Not applicable** (`onFailure` is not supported)                                                                                                                                                                 |
| Where to diagnose evaluation errors                | Debug log (`--debug` / `QWEN_DEBUG_LOG_FILE=1`, `[TRUSTED_HOOKS]`), `/hooks` detail view (static health and mute state), `qwen hooks doctor`, and Web Shell hook statistics (`error` / `timeout`)                                                                                                                                                                                                                                           | Debug log (`[HTTP_HOOK_RUNNER]`, `[URL_VALIDATOR]`, `[TRUSTED_HOOKS]`), `/hooks` mute state, and Web Shell hook statistics (`error` / `timeout`)                                                                                                        | Debug log (`[PROMPT_HOOK_RUNNER]`, `[TRUSTED_HOOKS]`) and Web Shell hook statistics (`error` / `timeout`; invalid JSON is recorded as `success` and appears only in `[PROMPT_HOOK_RUNNER]` debug logs)            |

A completed negative decision and an evaluation that could not complete look different at runtime: a completed negative decision blocks the action (or continues a `Stop` turn) and surfaces its reason, whereas an evaluation error under the default fail-open behavior lets the action proceed without a CLI/TUI error banner. When a hook unexpectedly lets an operation through, check the debug log (`--debug` or `QWEN_DEBUG_LOG_FILE=1`) or Web Shell hook statistics before assuming the hook evaluated to allow.

### Block the action when a hook fails

By default, Qwen Code continues when a command or HTTP hook fails (see [Failure handling across hook types](#failure-handling-across-hook-types) for all hook types, including prompt hooks, which do not support `onFailure`). With `"onFailure": "block"`, the effect of a failure depends on the event. This example denies a shell command if its `PreToolUse` hook fails:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "run_shell_command",
        "hooks": [
          {
            "type": "command",
            "command": "node",
            "args": ["${QWEN_PROJECT_DIR}/.qwen/hooks/check-command.js"],
            "onFailure": "block"
          }
        ]
      }
    ]
  }
}
```

If `check-command.js` is missing, the shell command is denied, and the reason starts with `Command hook failed; blocking because onFailure is "block"`, followed by node's error output. After a timeout the reason says `timed out` instead of `failed`. The reason uses the hook's `name` when available. Hooks declared in a skill's frontmatter are identified by type. When the hook wrote nothing to `stderr`, the reason gives a positive exit code or a startup error code such as `ENOENT` when available. The command and URL are left out, since settings may have resolved secrets into them. Without `onFailure`, or with `"onFailure": "continue"`, the same failure is a non-blocking error and the command runs.

Each of these counts as a failure:

- The command cannot start, for example because the script or executable does not exist.
- The command exits with a code other than 0 or 2, even when it printed JSON that allows the action. To return a JSON decision, exit 0.
- The hook reaches its `timeout`.
- A command prints output that starts like a JSON object but does not parse, or an HTTP hook returns an `application/json` body that does not parse.
- An HTTP hook's request is refused by the URL whitelist or the SSRF checks, cannot connect, or gets a non-2xx response.

Plain-text output, from a command's `stdout` or an HTTP response that is not `application/json`, is not a failure. Neither is a hook cancelled because the turn was interrupted.

On supported events, `"block"` converts a failure into a blocking decision with the reason above. A `PreToolUse` failure denies the tool call even when another hook allows it, a `UserPromptSubmit` failure blocks the prompt, and a `PermissionRequest` failure denies the request. See [PostToolUse](#posttooluse) for the conditions that replace a successful tool result.

For local `PreToolUse` and `PermissionRequest` hooks, Qwen Code waits up to 60 seconds for the batch to finish. At that deadline, a matching `"block"` hook that still needs to run or finish causes a denial, even if its own timeout is longer. A denial already returned by a matching `"block"` hook still applies if another hook is pending.

`"block"` is evaluated only for synchronous command and HTTP hooks on `PreToolUse`, `PostToolUse`, `PostToolBatch`, `UserPromptSubmit`, `UserPromptExpansion`, `PreCompact`, `PermissionRequest`, and `TodoCreated`. Other events, including `SessionDelete`, `MessageDisplay`, and `StopFailure`, use the default failure behavior. On `PostToolUseFailure`, a successful hook can still end the turn with `continue: false` when another hook fails. For hooks from settings files, extensions, and agent frontmatter, Qwen Code warns during validation when `onFailure` has an invalid value or `"block"` has no effect (including on prompt hooks, `async: true` command hooks, and unsupported events). Skill frontmatter ignores invalid values and ineffective `"block"` settings on command and HTTP hooks without a warning.

Identical hooks in several settings files run once. When `"block"` takes effect on the event or phase, that copy runs separately from a copy with the default failure behavior, so another file cannot drop the block.

### Security Model

- Hooks run in the user's environment with user privileges
- Project-level hooks in `.qwen/settings.json` run in interactive and ACP sessions with either authority, in every mode: your approval of the exact hooks configuration (see [Approving project hooks](#approving-project-hooks)) or explicit folder trust (enable `security.folderTrust.enabled` and trust the folder, or grant IDE workspace trust). Outside Docker and Podman whole-CLI sandboxes, unattended runs (`-p`, piped stdin, stream-JSON input) run them unless you rejected them or the folder is untrusted. Hooks in project skill or subagent frontmatter need explicit folder trust
- Timeouts prevent hanging hooks (default: 60 seconds for command hooks)

## Best Practices

### Example 1: Security Validation Hook

A PreToolUse hook that logs and potentially blocks dangerous commands:

**security_check.sh**

```bash
#!/bin/bash

# Read input from stdin
INPUT=$(cat)

# Parse the input to extract tool info
TOOL_NAME=$(echo "$INPUT" | jq -r '.tool_name')
TOOL_INPUT=$(echo "$INPUT" | jq -r '.tool_input')

# Check for potentially dangerous operations
if echo "$TOOL_INPUT" | grep -qiE "(rm.*-rf|mv.*\/|chmod.*777)"; then
  echo '{
    "hookSpecificOutput": {
      "hookEventName": "PreToolUse",
      "permissionDecision": "deny",
      "permissionDecisionReason": "Security policy blocks dangerous command"
    }
  }'
  exit 2  # Blocking error
fi

# Log the operation
echo "INFO: Tool $TOOL_NAME executed safely at $(date)" >> /var/log/qwen-security.log

# Allow with additional context
echo '{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "allow",
    "permissionDecisionReason": "Security check passed",
    "additionalContext": "Command approved by security policy"
  }
}'
exit 0
```

Configure in `.qwen/settings.json`:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "${SECURITY_CHECK_SCRIPT}",
            "name": "security-checker",
            "description": "Security validation for bash commands",
            "timeout": 10
          }
        ]
      }
    ]
  }
}
```

### Example 2: HTTP Audit Hook

A PostToolUse HTTP hook that sends all tool execution records to a remote audit service:

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "http",
            "url": "https://audit.example.com/api/tool-execution",
            "headers": {
              "Authorization": "Bearer ${AUDIT_API_TOKEN}",
              "Content-Type": "application/json"
            },
            "allowedEnvVars": ["AUDIT_API_TOKEN"],
            "timeout": 10,
            "name": "audit-logger"
          }
        ]
      }
    ]
  }
}
```

### Example 3: Submitted Prompt Validation Hook

On the core/headless path, `prompt` can include generated or expanded content rather than original user input. On ACP it starts with the pre-expansion request text, so reading it does not inspect attachment bodies or the complete model input. `UserPromptSubmit` does not cover every model send. Do not silently fall back from `submitted_prompt` to `prompt` when source provenance is required.

A UserPromptSubmit hook that validates supported submitted text and provides context for long prompts. It also runs on headless submissions and explicitly declared ACP/daemon submissions; it is not TUI-only. It skips invocations where source provenance is unavailable. A blocking result stops the affected invocation, including on these non-TUI paths. The keyword check is illustrative and is not a complete DLP policy:

**prompt_validator.py**

```python
import json
import sys
import re

# Load input from stdin
try:
    input_data = json.load(sys.stdin)
except json.JSONDecodeError as e:
    print(f"Error: Invalid JSON input: {e}", file=sys.stderr)
    sys.exit(1)

user_prompt = input_data.get("submitted_prompt")
if user_prompt is None:
    # Do not mistake model-bound or machine-generated content for raw input.
    sys.exit(0)

# Sensitive words list
sensitive_words = ["password", "secret", "token", "api_key"]

# Check for sensitive information
for word in sensitive_words:
    if re.search(rf"\b{word}\b", user_prompt.lower()):
        # Block prompts containing sensitive information
        output = {
            "decision": "block",
            "reason": f"Prompt contains sensitive information '{word}'. Please remove sensitive content and resubmit.",
            "hookSpecificOutput": {
                "hookEventName": "UserPromptSubmit"
            }
        }
        print(json.dumps(output))
        sys.exit(0)

# Check prompt length and add warning context if too long
if len(user_prompt) > 1000:
    output = {
        "hookSpecificOutput": {
            "hookEventName": "UserPromptSubmit",
            "additionalContext": "Note: User submitted a long prompt. Please read carefully and ensure all requirements are understood."
        }
    }
    print(json.dumps(output))
    sys.exit(0)

# No processing needed for normal cases
sys.exit(0)
```

### Example 4: A Repeated-Call Guard

Qwen Code does not judge whether the model is looping. This `PreToolUse` hook reminds the model after three consecutive identical calls in a turn and requests a stop on the sixth. The [shared agent loop](#hook-output-structure) ends the turn after the batch. The hook keeps a separate count for each `prompt_id` and skips calls that lack one.

**repeat_guard.py**

```python
import hashlib
import json
import os
import sqlite3
import sys
import tempfile

data = json.load(sys.stdin)
prompt_id = data.get("prompt_id")
if not prompt_id:
    sys.exit(0)

key = hashlib.sha256(
    json.dumps([data["tool_name"], data["tool_input"]], sort_keys=True).encode()
).hexdigest()
session_key = hashlib.sha256(data["session_id"].encode()).hexdigest()
state_path = os.path.join(
    tempfile.gettempdir(), f"qwen-repeat-guard-{session_key}.sqlite3"
)

with sqlite3.connect(state_path) as db:
    # Serialize the read and update across concurrent hook processes.
    db.execute("BEGIN IMMEDIATE")
    db.execute("""CREATE TABLE IF NOT EXISTS streaks (
        prompt_id TEXT PRIMARY KEY, call_key TEXT NOT NULL, count INTEGER NOT NULL
    )""")
    previous = db.execute(
        "SELECT call_key, count FROM streaks WHERE prompt_id = ?", (prompt_id,)
    ).fetchone()
    count = previous[1] + 1 if previous and previous[0] == key else 1
    db.execute(
        "INSERT OR REPLACE INTO streaks (prompt_id, call_key, count) VALUES (?, ?, ?)",
        (prompt_id, key, count),
    )

if count >= 6:
    print(json.dumps({
        "continue": False,
        "stopReason": f"{data['tool_name']} was called {count} times in a row with the same input.",
    }))
elif count >= 3:
    print(json.dumps({
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "additionalContext": f"{data['tool_name']} has been called {count} times in a row with the same input. Use the result you already have or change the approach.",
        }
    }))
sys.exit(0)
```

Configure it for every tool:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "python3 /path/to/repeat_guard.py",
            "name": "repeat-guard"
          }
        ]
      }
    ]
  }
}
```

## Built-in file change reminders

Qwen Code also has a built-in, opt-in [Diff Remember](diff-remember.md) feature that does not require hooks. If you enabled it and also install the `qwen-diff-reminder` extension, both can emit reminders: keep only one enabled (set `diffRemember.enabled: false` or disable/remove the extension).

## Troubleshooting

### A hook does not fire

1. **Event name.** The key must be one of the events in [Hook Events](#hook-events), spelled exactly, including case. An unknown event name is skipped with a warning that names it.
2. **Configuration warnings.** The default Ink terminal UI and headless stderr report hook configuration problems at startup. The terminal UI also shows warnings when `/hooks` reloads the settings and when you approve project hooks. The `/hooks` text listing shows the configuration warnings when no hooks were loaded. Warnings identify the source, event and positions in the loaded list. For system hooks, entries from SystemDefaults come before entries from System settings. Qwen Code skips hooks with missing or unsupported types, hooks missing their required `command`, `url` or `prompt`, and command hooks whose `args` is not a list of strings. A command hook with `args` whose `command` is a bare name containing a space is loaded with a warning, because it cannot be found. An `if` that is not a permission rule is ignored with a warning, and the hook still runs. A hook that sets `if` on an event without a tool gets a warning because it never runs. Fields that are not supported yet, `asyncRewake` and `once` (except on HTTP hooks), are ignored with a warning, and the hook still runs. Explicit defaults `asyncRewake: false`, `if: ""` and `once: false` are accepted silently. See [Block the action when a hook fails](#block-the-action-when-a-hook-fails) for which hook sources report `onFailure` configuration warnings.
3. **Matcher.** Tool events match the runtime tool id, such as `run_shell_command` or `write_file`, or an accepted alias such as Claude Code's `Bash` or `Write` (see [Matcher Patterns](#matcher-patterns)). On events without matcher support, `matcher` is ignored.
4. **Folder trust or approval.** In interactive and ACP sessions, hooks in a project's `.qwen/settings.json` run when you have approved the exact configuration (see [Approving project hooks](#approving-project-hooks)) or the folder is explicitly trusted: enable `security.folderTrust.enabled` in user settings and trust the directory, or grant workspace trust through your IDE (see [Trusted Folders](../configuration/trusted-folders.md)). With neither authority they stay withheld in every mode. See [unattended runs](#approving-project-hooks) for automatic startup rules. With the trust feature on and the folder untrusted, workspace settings do not load at all — trust the folder first. User hooks load regardless of folder trust.
5. **Hooks disabled.** `"disableAllHooks": true`, `--safe-mode` (or `QWEN_CODE_SAFE_MODE`) and `--bare` (or `QWEN_CODE_SIMPLE`) turn off all hooks, including user hooks.
6. **Debug log.** Start Qwen Code with `--debug`, or set `QWEN_DEBUG_LOG_FILE=1`, then read the session log at `~/.qwen/debug/latest` (under `$QWEN_RUNTIME_DIR` when that is set). Each line is tagged with a namespace:
   - `[HOOK_REGISTRY]`: `Hook registry initialized with N hook entries`, and hook definitions discarded as invalid
   - `[TRUSTED_HOOKS]`: `Hook <name> started for event <event>` and the matching `ended` line for each run, async hook status, and hook system messages
   - `[HOOK_MATCHER]`: matchers that are not valid regular expressions
   - `[HOOK_TIMEOUT]`: command hook `timeout` values read as milliseconds or ignored
   - `[HTTP_HOOK_RUNNER]`, `[URL_VALIDATOR]`, `[PROMPT_HOOK_RUNNER]`, `[FUNCTION_HOOK_RUNNER]`, `[SKILL_HOOKS]`, `[SESSION_HOOKS_MANAGER]`, `[ASYNC_HOOK_REGISTRY]` and `[HOOK_AGGREGATOR]`: details from the individual runners and registries

   Prompt-hook inputs can be written to the session debug log, so apply appropriate access and retention controls.

7. **Edited during the session.** Hooks are read when the session starts. After editing hook definitions or persistent enable/disable states, open the interactive `/hooks` menu once to reload them, or restart Qwen Code. `disableAllHooks` applies live in the interactive CLI and daemon without that restart. Other hook controls, HTTP security settings and `security.folderTrust` (including trust-store entries) require a restart. Settings-file project hooks are also registered once, so a later IDE trust grant or revocation applies only after that reload or restart.

### Other checks

- Verify hook script permissions and executability
- Ensure proper JSON formatting in hook outputs
- Use specific matcher patterns to avoid unintended hook execution
- Temporarily disable all hooks: add `"disableAllHooks": true` in settings
