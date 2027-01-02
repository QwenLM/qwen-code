# Experimental Mods

Qwen Code can run a small subset of the Claude Code Mod API in headless, interactive terminal and [ACP](#acp-sessions) sessions.
This feature is opt-in and requires a trusted workspace and an enabled Claude or
native Qwen extension. Agent Plugins v1 packages do not load Mods. Their
[portable hooks](./agent-plugins.md#portable-hooks-in-the-110-draft) use a separate protocol.

In the Ink or OpenTUI terminal, open `/settings`, search for **Mods**, and turn on
**Mods (Experimental)**. The setting is disabled by default. Changes take effect
after restarting Qwen Code; the current session keeps its startup state.

You can also configure the same setting directly, including for headless use:

```json
{
  "experimental": { "mods": true }
}
```

Set `experimental.mods` to `false` and restart to disable Mod loading. The switch
does not install or enable extensions. With no Mod extensions installed, enabling
it leaves the session running normally. Existing workspace trust and host
restrictions still apply.

Create a plugin directory with these files:

```text
hello-mod/
  .claude-plugin/plugin.json
  hooks/hooks.json
  hooks/register.js
```

`.claude-plugin/plugin.json`:

```json
{ "name": "hello-mod", "version": "1.0.0" }
```

`hooks/hooks.json` (module paths are relative to this file):

```json
{ "modules": ["./register.js"] }
```

`hooks/register.js`:

```javascript
let calls = 0;

export function register(on) {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'hello',
      description: 'Say hello without a model request',
    });
    return next(e);
  });

  on('command.run', { command: 'hello' }, ($, e) => ({
    text: `Hello ${e.args || 'world'}! Call ${++calls}.`,
  }));

  on('session.end', ($, e, next) => {
    $.ui.log(`Finished ${e.sessionId}`, { to: 'debug' });
    return next(e);
  });
}
```

Install the plugin and run its command:

```bash
qwen extensions install ./hello-mod --consent
qwen -p '/hello Qwen' --output-format json
```

Normal CLI authentication configuration is still required at startup. The Mod
command itself makes no model request. Text, JSON and stream-json headless output
are supported. A stream-json or interactive process retains module variables between turns.

To use the same `/hello Qwen` command in the terminal UI, start `qwen` without
`-p`. Both Ink and OpenTUI load Mod commands with the same opt-in setting.
Interactive `session.start` receives `surface: 'terminal'` and
`isInteractive: true`; `command.run` receives `origin: { kind: 'composer' }`
and `presentation: { isFullscreen, columns }` from the active renderer. Both
terminal UIs add `isColorless: true` when `NO_COLOR` has a nonempty value. The
field reports the user's preference for colorless output. OpenTUI may still
render colors. These host fields stay pinned. Headless sessions retain
`surface: null`, `isInteractive: false`, and `origin: { kind: 'sdk' }`.

Interactive transcript logs appear as informational messages and never enter
model context. Debug-only logs stay in the debug logger. Terminal text is
control-character sanitized, preserving ordinary newlines and tabs, and each transcript log is limited to 2,000
characters. These UI logs need not survive a restart or resume. Esc cancels
the current Mod command; the next command waits for worker cancellation to
settle. Clear, resume and branch retain the loaded modules and their variables,
send `session.end` for the replaced session, and do not repeat `session.start`.

Interactive tool middleware runs for model-initiated tools in the local Ink and
OpenTUI main session. Explicit tool subscriptions and matching wildcard patterns
use the same tool protocol as headless sessions. Client-initiated slash-command
tools keep their native path and do not trigger a model continuation.

A synthetic result or denial completes the logical call without inventing a
native invocation. Every real attempt retains its execution facts and write
observations, even when a Mod selects an earlier result or withholds a later
result. The model and recording receive one final result after Mod unwind.
Native permission denials and required approvals remain authoritative.

The 60-second root wall-clock limit still includes native execution and human
approval waiting. Expiry cancels outstanding work and drains it before releasing
the queue; old approvals cannot start a new execution. Esc and accepted session
switches also revoke the old session's queued tools and approval callbacks.

Tool middleware uses one native scheduler batch per attempt, so classic
PostToolBatch hooks run for each real attempt, never for synthetic results or
logical aggregation. Each attempt validates independently; the native scheduler's
three-identical-validation-failures diagnostic does not accumulate across Mod
attempts. Invalid inputs remain rejected and the 64-attempt limit remains.
Tool calls [no hook can hear](#which-calls-pass-through-mods) retain the existing
scheduler, parallelism and validation diagnostic behavior, unless they share a
batch with a call that a hook may hear.

A Mod that [does not load](#mods-that-do-not-load) leaves the others running. If
Mod initialization fails as a whole in an interactive terminal, the error remains
visible and the input stays available for the built-in `/help` and `/quit` commands.
Other commands and model requests remain blocked; fix the Mod configuration and
restart the session. File or plugin commands named `help` or `quit` do not gain
this recovery exception.

## ACP sessions

ACP sessions (`qwen --acp`, used by the Web Shell, Zed and the VS Code
companion) load the workspace's Mods with the same setting and checks. Each ACP
session has its own Mods, even when one process serves several sessions. A
session that a client loads again while it is still open keeps its Mods and
does not repeat `session.start`.

A session of the Web Shell daemon draws on the `desktop` surface:
`session.start` receives `surface: 'desktop'` and `isInteractive: true`, and
`$.session.surfaces()` is `["desktop"]`. The surface is the daemon's, so a
session another client drives through the daemon reports it too. Zed and the
VS Code companion draw no Mod output: their sessions receive `surface: null`
and `isInteractive: false`, as in a headless run. Every ACP session raises
`session.start` and `session.end`, and `turn.start` and `turn.complete` for
each prompt that runs `UserPromptSubmit`. `$.model.complete`, `$.store`, the
`$.session` reads, `$.env.get`, `$.settings.read`, `$.telemetry`, `$.clock` and
`$.turn.abort` work as in the terminal.

A Web Shell session raises `ui.render` for the [reply rows](#reply-rows) and
[thinking rows](#thinking-rows) the Web Shell shows; no ACP session raises it
for other sites, nor
`prompt.submit`, `tool.call` or `tool.check` yet, so hooks on them are skipped
with the diagnostic described in
[Middleware and recovery](#middleware-and-recovery). `$.prompt.submit` drops its prompt, and
Mod commands are not offered. A Mod that [does not load](#mods-that-do-not-load)
is reported and left out. If Mod initialization fails as a whole, the session
refuses each prompt with the reason; fix the cause and start a new session.

Transcript logs, `turn.complete` notes and load diagnostics reach the client as
the ACP extension notification `qwen/notify/session/mod-log`, with params
`{ sessionId, plugin, text }`. The text has ANSI and control characters
removed, with the limits of headless runs. Clients that do not know the method
ignore it. The Web Shell daemon forwards each one to the session's event stream
as a `mod_log` event with the same fields, and the Web Shell shows it in the
transcript as an informational line, `[Mod <plugin>] <text>`. These lines are
not saved with the session: a page reloaded while the daemon holds the session
shows them again from its event history, and a session loaded again from disk
does not.

## Supported subset

| Surface    | Behavior                                                                                                                                                                                                |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Packaging  | One `.ts`, `.tsx`, `.jsx`, `.js`, `.mjs`, `.cjs`, `.mts` or `.cts` ESM entry; relative static imports and re-exports inside the installed plugin; JSX in `.tsx` and `.jsx` files                        |
| Entry      | `register(on, options)`; async registration is awaited; typed non-secret options are copied and deeply frozen                                                                                           |
| Lifecycle  | All modules register before the initial `session.start` chain; `session.end` on exit and conversation replacement; clear/resume do not reload modules                                                   |
| Commands   | Register during `session.start` using name, description, optional argumentHint and aliases; intercept registered Mod commands across plugins; return `{text}` or `{}`                                   |
| Tools      | In headless and local terminal model turns, intercept existing main-session tools with `tool.call`; inspect and restrict native permission decisions with `tool.check`                                  |
| Middleware | Patterns and recursive matchers; explicit, repeatable `next(e)`; `.catch` and per-plugin failure recovery; frozen input and host identity                                                               |
| API events | `command.register`, `ui.log`, `ui.invalidate`, the reads, and the session and clock methods pass through the middleware chain with host-supplied origin                                                 |
| Session    | `$.plugin`, read-only `$.session` facts, `$.clock.now` and `$.clock.sleep`, described in [Session facts and clock](#session-facts-and-clock)                                                            |
| Store      | `$.store` keeps each plugin's JSON values between sessions, described in [The store](#the-store)                                                                                                        |
| Reads      | `$.env.get`, `$.settings.read` and `$.telemetry.log` and `mark`, described in [Environment, settings and telemetry](#environment-settings-and-telemetry)                                                |
| Turns      | `turn.start`, `turn.complete` and `$.turn.abort` for the prompts a person submits and those a Mod submits, described in [Turn events](#turn-events)                                                     |
| Model      | `$.model.complete` runs one completion on the session's client, described in [Model calls](#model-calls)                                                                                                |
| Prompts    | `prompt.submit` and `$.prompt.submit` in headless runs and the Ink and OpenTUI terminals, described in [Submitted prompts](#submitted-prompts)                                                          |
| Logging    | `$.ui.log` returns void and queues delivery; transcript logs use stderr in text mode or `system/ui_log` in JSON modes; debug logs stay in the debug logger; neither becomes model input                 |
| Elements   | `$.ui.resolve`, `$.ui.invalidate` and the `h` and `Fragment` globals, described in [Elements](#elements)                                                                                                |
| Drawing    | `ui.render` draws the [band above the prompt](#the-band-above-the-prompt) in Ink and OpenTUI. Rewrites [reply rows](#reply-rows) and [thinking rows](#thinking-rows) in Ink, OpenTUI, and the Web Shell |
| Isolation  | Separate QuickJS environment per plugin inside a session worker; no Node, filesystem or network APIs; memory, stack, source/output and execution limits                                                 |

This is a supported subset, not full compatibility with existing Claude Mods.
Runtime package imports, built-in command interception, tool registration and active `$.tool` APIs, context,
`$.session.messages` with `as: "api"` or `agentId`, `$.session.repo`, `$.state`, `$.clock.after` and `every`, additional `ui.render` sites, streaming events and hot reload are not implemented.
Commands cannot return `context`, `exitCode` or engine references yet. Hooks for
other Claude Code events load without running, as described in
[Middleware and recovery](#middleware-and-recovery).

Two Mods cannot register the same command name: the later registration rejects.
A conflict with a Qwen built-in command still uses Qwen's command conflict policy:
the extension command is renamed to `extensionName.commandName`. Disabled slash
command names are matched against the resulting name.

A command specification may also carry Claude Code's other fields:

- `aliases`: up to eight more names, spelled as `name` may be. Typing one runs
  the command, and `command.run` still receives its `name`. An alias that another
  Mod command already holds as a name or alias, in any case, rejects the whole
  registration. A primary name wins over an alias, so an alias that matches a
  built-in or another extension's command name does not run the Mod command.
- `isTerminalOnly: true`: a headless run does not list the command, and typing
  it fails with `The command "/<name>" is not supported in this mode.` instead
  of sending the line to the model.
- `immediate`, `isHidden` and `isWorkspaceFree`: accepted as `true` and
  ignored. A Mod command typed during a turn waits for the turn; the command is
  listed as any other, because a hidden command cannot be typed in Qwen Code;
  and Qwen Code has no remote-attached terminal for `isWorkspaceFree` to change.

A `command.run` answer may carry `isTextDisplayOnly: true`. A Mod command's text
never enters a model request, so the flag is accepted and dropped.

## Middleware and recovery

Patterns select among the engine events `session.start`, `session.end`,
`command.run`, `tool.call`, `tool.check`, `turn.start`, `turn.complete`, `prompt.submit`, in the Ink and OpenTUI terminals and the Web Shell `ui.render`, and the API event of each supported
`$` method, which `$.session.version()` lists. Use an exact name, a prefix such as `command.*`,
`*`, or a single negation such as `!session.*`. The patterns `!*` and `!!...` are
rejected.

Claude Code 2.1.332 also defines events that Qwen Code does not run yet, such as
`prompt.fill` or `classic.Stop`. `ui.render` runs only where a host draws it. A registration for one of them,
or for a prefix such as `classic.*` that matches none of the events above, loads
but never runs, so the rest of the Mod keeps working. At startup each plugin
reports its skipped patterns once, where transcript logs appear:
`Hooks for unsupported events will not run: prompt.fill, ui.render`. A skipped
hook never runs, including a guard and its `.catch`. A name that Qwen Code does not
know in a namespace it knows is skipped too and marked in that line, for example
`tool.calls (unknown name)`: it is misspelled or newer than this version. A name
in an unknown namespace, such as `tools.call`, and a negated unknown name, such as
`!tool.calls`, keep the Mod from loading. A prefix that covers a supported event,
such as `prompt.*` or `*`, is not skipped: it hears that event.

To refuse such a plugin instead, set its `unsupportedEvents` to `"reject"` in user
or system settings. The plugin then [does not load](#mods-that-do-not-load) if it
registers any skipped pattern:

```json
{
  "pluginConfigs": {
    "my-guard": { "unsupportedEvents": "reject" }
  }
}
```

The plugin identity and settings precedence are the same as for
[`toolDialect`](#opt-into-claude-tool-inputs); the default is `"skip"`.

Matchers are partial objects. All specified fields must match; arrays are
alternatives, nested objects match their own fields, and regular expressions
test the field's string representation. Matchers are copied during registration.
They allow at most eight levels and 256 nodes. Stateful `g`/`y` regexes and nested
quantifiers are rejected; regex inputs longer than 65,536 characters match
conservatively, leaving the decision to the hook. Nested objects are data, not
operators such as `startsWith`.

An exact event can have one registration without a matcher and multiple
registrations with matchers, including equal matchers. Each wildcard or negated
pattern can be registered once. Within a plugin, registration order determines
the chain; consumers run before their declared dependency providers. A handler
can answer early, including at `session.start`, preventing later handlers from
running. Only command `args` can be rewritten on `command.run`, and only a
prompt's `text` and `context` on `prompt.submit`; lifecycle and command identity
fields stay pinned.

## Tool interception

`tool.call` receives the Qwen tool's arguments as flat fields alongside `tool`
and `tool_use_id`. By default, names, argument schemas and output records use
Qwen's native contracts, including for plugins installed in Claude format.
There is no separate `tool.result` event; inspect or change the value returned
by `await next(e)`:

```javascript
export function register(on) {
  on('tool.call', { tool: 'write_file' }, async ($, e, next) => {
    if (!e.file_path.endsWith('.txt'))
      return { deny: 'Only text files are allowed' };
    return next({ ...e, content: e.content.trim() });
  });

  on('tool.check', async ($, e, next) => {
    const verdict = await next(e);
    if (e.tool === 'run_shell_command') {
      return { decision: 'deny', reason: 'Shell is disabled by this Mod' };
    }
    return verdict;
  });
}
```

Every ordinary `tool.call` next starts a fresh native tool attempt: validation,
classic hooks, permissions, approvals and invocation guards all still apply.
In headless runs, additional attempts count against `--max-tool-calls`; catch replay adds no
attempt. Interactive terminals retain their existing usage counters and do not add a run-budget setting. Calls that pass through Mods run one at a time, including parallel
next calls, because rewritten arguments may introduce side effects. One root
call permits at most 64 native attempts and 32 outstanding host operations.
The tool root has a cumulative 60-second Mod budget. Native execution and
approval waiting do not consume it while the host owns the active attempt and
no guest work is running or awaiting without lending its budget. Guest checks,
callbacks, continuations and log observers still consume the root budget, even
while another native attempt is active. Starting another attempt never resets
the remaining budget. Returning before an outstanding next completes cancels
that work and waits for it to settle.

`tool.check` receives `{tool, input, tool_use_id}` after native validation and
classic input rewrites, with two facts the host sets:

- `isReadOnly: true` when the tool reports the call as read-only: read, search
  and fetch tools, MCP tools whose server marks them read-only, and shell
  commands that pass the read-only check. Read its absence as a possible write.
- `approver`: `person` where a dialog can ask the user, `host` in a stream-json
  session whose host answers permission requests, and absent where nobody can
  answer.

All fields are pinned; a matcher can select `isReadOnly: true`. Its next returns
a declarative `{decision: 'allow' | 'ask' | 'deny', reason?}` without executing
the tool. Qwen merges the answer restrictively: a Mod cannot upgrade a native
deny or ask to allow. This is deliberately stricter than Claude's consumer
permission overrides.

An ask that a Mod makes or rewords, rather than Qwen's own ask passed up
unchanged, carries the Mod's name as `plugin` and is the user's to answer, as a
classic PreToolUse ask is. YOLO, AUTO_EDIT and the AUTO classifier do not approve
it; the dialog shows the Mod's reason and hides "always allow"; approving another
call does not approve it; and a headless run without a permission host denies
it, giving the model the Mod's reason. A PermissionRequest hook can deny it but
cannot answer for the user. Qwen's own ask passed up unchanged keeps the current
approval mode's decision flow. If a native PermissionRequest hook rebuilds the
arguments, they are checked again. A Mod-authored `rule`, `hook`, `setting`,
`ceiling` or `plugin` cannot create host permissions. The host sets `plugin`.
It drops a `setting` a hook writes: in Claude Code that field names a Claude
Code option's own check, and Qwen Code reports none.

Return `{deny: reason}` to block, or `{result: value}` to supply a JSON result
without executing. Native next returns `{ref, result, text, isError?}`.
`result` is the native function response record, commonly `{output: ...}` or
`{error: ...}`. A returned ref with an unchanged result retains the original
output, including images and output metadata; changing text or error flags
beside that reference does not alter it. Host execution facts are retained
across all attempts even when an earlier result is selected. To change output,
return a new result:
`{result: {output: 'Replacement text'}}`. Records containing only string
`output`/`error` fields retain that shape; other JSON is serialized in full into
an `output` string so native output budgets still apply. The host owns the
function response: JSON is never interpreted as IDs, media parts or execution facts.
Unknown refs and `isReadOnly` claims do not grant provenance. Results too large
for the Mod payload contain an omission notice and a ref; returning that pair
unchanged preserves the complete native response.

Native errors, approval requirements and cancellation cannot be turned into
successful execution by changing the Mod result. A denial after next cannot
undo a tool's effects: Qwen reports that the tool already ran. The same applies
when an earlier attempt ran and a later attempt was refused. Context injection
and request metadata are not supported.

Tool identity, invocation IDs, consent and host metadata are pinned. Native
argument names that collide with `tool`, `tool_use_id`, `agentId`, `consent`,
`requestMeta` or `$shadowed` are preserved in a host-created, pinned `$shadowed`
record and restored for execution. Valid deferred `tool_call` requests expose
the resolved target's name and arguments while retaining the wrapper's native
permission gates. Invalid wrappers, unknown tools, fixed-policy calls and the
synthetic `structured_output` terminal tool stay on their original paths.
`tool_search` and `search_memory` also stay native so guest-authored results cannot
inherit their native output-budget exemptions.
Goal tool calls also keep the native path: this stage does not allow Mod-authored
results to enter a Goal's catalog as external evidence.
Child agents and nested code-mode schedulers do not inherit this middleware.

### Which calls pass through Mods

Qwen reads the `tool` key of each `tool.call` and `tool.check` matcher once, when
the Mod loads, and sends the Mods only the calls that a hook may hear. A call that
no hook can hear skips the Mods, and a batch of such calls runs as it does without
Mods, side by side where the tools allow it.

| The matcher's `tool`                       | Calls that pass through Mods                                       |
| ------------------------------------------ | ------------------------------------------------------------------ |
| Built-in tools, such as `['edit', 'glob']` | Calls to those tools                                               |
| Another tool, such as an MCP tool          | Calls to every tool that is not built in                           |
| A pattern, such as `/^read/`               | The built-in tools it matches, and every tool that is not built in |
| None                                       | Every call                                                         |

A call that passes through Mods still runs only the hooks whose matcher fits it.
With several hooks, a call passes through Mods if any of them may hear it. When a
batch holds such a call, the whole batch runs one call at a time, in order. To
leave the other tools at full speed, name the tools in the matcher instead of
checking `e.tool` inside the hook.

For batch scheduling, `tool_search` and `search_memory` count as unheard. A
Goal, fixed-policy, or structured-output request can keep a batch serial if its
tool name matches a hook. The request itself runs natively.

### Opt into Claude tool inputs

To run a Mod that consumes the supported Claude input fields or passes through
native results, select its tool dialect in user or system settings and restart:

```json
{
  "experimental": { "mods": true },
  "pluginConfigs": {
    "my-mod": { "toolDialect": "claude" }
  }
}
```

Use `name@marketplace` for marketplace installations; local installations accept
`name` or `name@inline`. The setting follows the same operator precedence as
Mod options. Workspace settings cannot select a dialect. `"native"` is the
default and explicitly restores the original view. This setting is separate
from `options` passed to `register` and does not require a `userConfig` declaration.
A plugin with an unsupported dialect value [does not load](#mods-that-do-not-load).

| Native tool         | Claude name | Fields available to the Mod                            |
| ------------------- | ----------- | ------------------------------------------------------ |
| `run_shell_command` | `Bash`      | `command`                                              |
| `edit`              | `Edit`      | `file_path`, `old_string`, `new_string`, `replace_all` |
| `write_file`        | `Write`     | `file_path`, `content`                                 |

Both `tool.call` matchers/flat arguments and `tool.check` matchers/`input` use
this view. Invocation IDs and host identity remain pinned. Inputs are converted
back to Qwen arguments before the next plugin; native and Claude plugins may
coexist in either order. The scheduler, native permission rules and recording
continue to use Qwen names. `tool.check` input is still immutable and cannot
relax native permissions.

Other tools bypass that plugin's Claude tool hooks, including Read, MultiEdit
and custom/MCP tools, even if a custom tool is named `Bash`, `Edit` or `Write`.
Lifecycle, commands and logging are unaffected. This is a selected input
contract, not compatibility with every Claude tool or Mod.

Native-only parameters such as shell `directory`, `timeout`, `is_background`
and write `record_as_artifact` are preserved by the host and hidden from this
view. They cannot be added or changed through a Claude continuation. Unsupported
fields raise a hook error; existing `.catch` and fallback behavior applies, so
an uncaught error can still execute the original native request. Return `{deny}`
to block a call. Omitting a supported field really removes it from the native
arguments, including required fields; native validation still applies.

Results remain Qwen-native, including refs, errors, images and execution facts.
In particular, Bash results do not provide Claude's separate `stdout`/`stderr`
schema. Foreground timeout and background behavior retain Qwen semantics; the
60-second Mod root limit still applies. This stage supports input guards,
observers and rewrites using the fields above, not full UI-based Mods such as
Blast Radius or Replay Theater.

## Command recovery

```javascript
export function register(on) {
  on('command.run', { command: /^hello/ }, async ($, e, next) => {
    const result = await next({ ...e, args: e.args.trim() });
    return { text: `[wrapped] ${result.text || ''}` };
  }).catch(($, e, next) => next(e));
}
```

Ordinary `next` executes downstream on every call. A plugin's registrations form
one layer, sharing a failure record and time budget. On a throw, timeout or
invalid result, its catches are tried in registration order until one returns a
non-undefined answer or calls `next`. A catch that returns undefined or throws
without calling `next` allows the next matching catch to run. As in Claude Code
2.1.296, an invalid answer or a failure after `next` ends catch selection and uses
the shared fallback record; it does not try later catches. `next.called` in catch
means the plugin crossed into the next plugin before recovery began, not merely
into another registration of its own.

If the plugin already called downstream, recovery waits for and replays the last
started call, including its rejection, ignoring replay arguments. If it had not,
catch's first `next` runs downstream once and subsequent calls replay it. A
failed catch uses the same record. Without a successful catch, the plugin is
skipped or its recorded result retained. A registered command that nobody answers
fails explicitly; it is not sent to the model.

`next` exposes `event`, `is(pattern)`, frozen `origin`, `signal`, and a fresh frozen
`budget` snapshot with `ms` and `remainingMs`. Catch additionally receives `called`
and `error.kind` (`throw` or `timeout`). Engine events use origin
`{ plugin: 'engine', tier: 'core' }`; Mod API events identify the calling plugin
with tier `user`. Managed-tier `next.to`, tracing and custom namespace `lent`
recovery are not available.

API events begin at the chain head. Their input is the command specification,
the `{text, to}` log payload, `{ms}` for `clock.sleep`, the `{breakdown, columns}`
arguments of `session.usage`, `{turnId}` for `turn.abort`, `{event}` for `ui.invalidate`, `{name}` for `env.get`, `{source?, layers}` for `settings.read`, `{agentId?, as?, last?, after?}` for `session.messages`, the entry for `telemetry.log` and `telemetry.mark`, or `{}` for the other session and clock methods. Return `next(e)`,
`{value}` to answer, or `{deny: reason}` to reject the API call. Registrations
already in the event's call chain are skipped, including their catches. Other
registrations in the same plugin remain eligible. This re-entry behavior follows
Claude Code 2.1.301.
`ui.log` remains a void notification:
`await $.ui.log(...)` does not wait for interceptors. The headless boundary drains
queued notifications before returning output.

`$.session.version()` resolves to the Qwen Code version and what this runtime
supports:

```json
{
  "version": "0.26.0",
  "qwen": {
    "claudeCode": "2.1.332",
    "events": [
      "clock.now",
      "clock.sleep",
      "command.register",
      "command.run",
      "env.get",
      "prompt.submit",
      "session.cwd",
      "session.end",
      "session.id",
      "session.identity",
      "session.messages",
      "session.model",
      "session.root",
      "session.start",
      "session.surface",
      "session.surfaces",
      "session.turns",
      "session.usage",
      "session.version",
      "settings.read",
      "store.delete",
      "store.get",
      "store.keys",
      "store.set",
      "telemetry.log",
      "telemetry.mark",
      "tool.call",
      "tool.check",
      "turn.abort",
      "turn.complete",
      "turn.start",
      "ui.invalidate",
      "ui.log"
    ],
    "methods": [
      "clock.now",
      "clock.sleep",
      "command.register",
      "env.get",
      "prompt.submit",
      "session.cwd",
      "session.id",
      "session.identity",
      "session.messages",
      "session.model",
      "session.root",
      "session.surface",
      "session.surfaces",
      "session.turns",
      "session.usage",
      "session.version",
      "settings.read",
      "store.delete",
      "store.get",
      "store.keys",
      "store.set",
      "telemetry.log",
      "telemetry.mark",
      "turn.abort",
      "ui.invalidate",
      "ui.log",
      "ui.resolve"
    ]
  }
}
```

This is a headless run. In the Ink and OpenTUI terminals, `events` also lists `ui.render`.
`claudeCode` is the Claude Code release whose event names are recognized,
`events` lists the events hooks can receive and `methods` the `$` methods a Mod can
call. A Mod can use it to choose a fallback, such as a command reply where a
drawing hook would not run.

A normal plugin layer has 10 seconds of its own time, excluding time waiting for
cross-plugin `next` or API calls other than `$.clock.sleep` and `$.prompt.submit`. Pending void `ui.log` notifications do not pause
the caller's budget. Neither does `$.prompt.submit`, whose call can outlive the
hook that made it: the time the other Mods' `prompt.submit` hooks take while a
hook awaits it counts as the hook's own. Catch recovery uses a one-second budget.
Qwen additionally caps each root dispatch at 60 seconds of charged time and each
uninterrupted guest execution slice at 10 seconds. A dispatch waiting only on a
host model request pauses its clock. Tool roots also exclude the trusted native
waits described above. All `session.end` work shares 1.5 seconds. Native tool timeouts
and permission decisions still apply. The scheduler's optional execution timeout
defaults to disabled and does not impose an approval deadline; individual tools
retain their own timeout policies.

An outer handler that finishes early abandons pending downstream work;
cancellation never starts a fallback operation. Retained next/API functions cannot
perform work after their invocation ends. Cancellation immediately revokes the
current root, including during an excluded native wait. A worker that cannot
acknowledge cancellation within 250 milliseconds is terminated; this watchdog
continues independently of the Mod budget. Native process cleanup and task drain
can take longer. Restart the CLI to reload a terminated Mod worker.

There are at most 32 Mod environments, 64 registered commands, 128 registrations
per plugin, and 4,096 root/API event chains per root call. Passing through another
plugin does not consume an extra event. Each environment has a 64 MiB
memory limit. Logs and message payloads are also bounded. Ordinary hook failure can
recover without resetting module state. Guest promise jobs run only while a host request is active, including its
queued notification drain.

Mods do not run in managed/SSH, sandbox or session-agent entry points in
this version. Safe mode, bare mode and `disableAllHooks` also prevent loading.
Restart after changing plugin code, options or extension activation. An already loaded
command rechecks every participating plugin before execution and refuses a changed
or disabled middleware chain. External settings edits take effect after restart.
Native Qwen extensions with an absolute or external hooks manifest path continue
to use only the classic hook loader. Claude hooks paths that conversion already
ignores because they are absolute or outside the extension are also skipped by
Mod discovery. Mod manifests must be relative paths inside the extension.

### Check a Mod before using it

`qwen extensions validate <path>` loads the Mod in a local extension directory
and lists what it registers and which `$` methods it calls, with a column for the
terminal, for headless runs and for the Web Shell. It does not install the
extension, and no hook runs. It ends with exit code 1 when the extension has no
Mod, its Mod fails to load, or the report cannot be produced.

- `yes`: Qwen Code supports that part there. A matcher can still keep a hook from
  running. The report takes the `component` matcher into account.
- `no`: the hook is skipped, or the call fails or does nothing. A skipped hook can
  also keep the whole Mod from loading there, if you set its
  [`unsupportedEvents`](#middleware-and-recovery) to `"reject"`.
- `unknown name`: the event is not one of Claude Code's, which is often a typo.

In Ink, the reply and thinking row hooks require the virtual history viewport.
Other ACP clients are like the Web Shell without the reply and thinking rows.

The command checks the Mod alone. It does not read your settings, so the Mod gets
its default options, and the report names the required ones that have no default.
It does not check the plugins the Mod depends on or whether the rest of the
extension installs. It reads `qwen-extension.json` and
`.claude-plugin/plugin.json`; for an extension in another format, install it and
check the path that `qwen extensions list` shows. Calls are read from the source, so
it misses those in minified code or through another name than `$`. The report says
nothing about whether a Mod is safe to install.

### Mods that do not load

A Mod does not load when its source cannot be read or compiled, its module or
`register` throws or takes longer than 10 seconds, it registers an invalid hook,
its options or operator settings are invalid, or a dependency is missing,
incompatible, cyclic or did not load itself. Qwen Code then treats that Mod as not
installed: none of its hooks run, **including guards**, and the other Mods and the
session continue. At startup it reports each one where transcript logs appear:
`This Mod did not load: <reason>`. Fix the cause and restart to load it.

### Hooks that fail

A hook that throws, runs out of time or answers in the wrong shape is skipped, and
the rest of the chain continues, as described in
[Middleware and recovery](#middleware-and-recovery). The terminal does not
interrupt the conversation for it. Open `/extensions` and select the extension
to see its Mod:

- `Mod:` says whether it runs, or why it does not, including when all hooks are disabled.
- `Skipped:` names the events its hooks ask for that never run in this session, including render hooks that match none of the sites the terminal draws.
- `Failures:` counts the hooks that failed since the session began and shows the
  last one. A `ui.render` hook that keeps failing for the same reason counts once
  in each session.

Two readers are told directly, once for each different failure and up to ten for one
Mod in a session, as `tool.call hook skipped: <reason>` where transcript logs
appear: the author of a Mod installed with `qwen extensions link`, and whoever
reads the output of a headless run. Failures are also recorded in the debug log.

## Session facts and clock

`$.plugin.name` is the plugin's manifest name and `$.plugin.root` its absolute
directory, the one that holds `qwen-extension.json` or
`.claude-plugin/plugin.json`. They are plain properties.

The other methods are API events that resolve to the shapes Claude Code 2.1.332
declares:

| Method                                | Resolves to                                                                             |
| ------------------------------------- | --------------------------------------------------------------------------------------- |
| `$.session.id()`                      | the session's id; it changes after `/clear` and `/resume`                               |
| `$.session.cwd()`, `$.session.root()` | the session's working directory; the two are the same in Qwen Code                      |
| `$.session.model()`                   | the main model's id                                                                     |
| `$.session.turns()`                   | the user turns in the session's transcript, counting resumed turns and not rewound ones |
| `$.session.surfaces()`                | `["terminal"]` in a terminal, `["desktop"]` in a Web Shell session, `[]` elsewhere      |
| `$.session.surface()`                 | the first surface, or `null`                                                            |
| `$.session.usage()`                   | `{startedAt, context: {tokens, window, percent}, rateLimits}`                           |
| `$.session.identity()`                | `{kind, isVerified: false}`: how the session is authenticated, never who                |
| `$.session.messages(args)`            | the conversation so far as rows, described in [The transcript](#the-transcript)         |
| `$.clock.now()`                       | the current time in epoch milliseconds                                                  |
| `$.clock.sleep(ms, {signal})`         | `undefined`, after `ms` milliseconds                                                    |

`$.session.usage()` reports the figures the status line shows. `tokens` is the
input of the main conversation's last response, including cached tokens, and
`window` is the model's context window. `percent` is a whole number. When the
window size is unknown, `window` is 0 and `percent` is absent. `startedAt` is when the session began;
for a resumed session it is the session's first record. A branch made with
`/branch` copies its parent's records, so it keeps the parent's `startedAt` and
its `turns` include the parent's turns. Qwen Code keeps no cost
ledger, so `cost` is absent, and `rateLimits` is always empty. `breakdown` and
`columns` are accepted, but no breakdown is computed. With chat recording turned
off, `turns` is 0.

The facts are read when a dispatch starts. At a `session.end` caused by `/clear`
or `/resume`, the id, turns, start time and context figures still describe the
session that is ending.

`$.session.identity()` names the authentication in `kind`: `api-key` for an
OpenAI-compatible, Anthropic or Gemini key, `vertex` for Vertex AI,
`qwen-oauth` or `qwen-subscription` for Qwen's own sign-ins, and `none` where
none is selected. It answers no account id, organization or email address.

Unlike other `$` calls, `$.clock.sleep` charges its wait to the calling hook's
budget, so a sleep longer than the remaining budget times the hook out. Its
`signal` option rejects the wait at once when it aborts; pass `next.signal`,
because the Mod environment has no `AbortController`. A sleep ends with the hook
that started it, so a sleep the hook does not await cannot hold up the dispatch.

## The transcript

`$.session.messages()` answers the main conversation from the session's
transcript, oldest first, one row per user or assistant message:

```javascript
export function register(on) {
  on('turn.complete', async ($, e, next) => {
    const result = await next(e);
    const [last] = await $.session.messages({ last: 1 });
    const tools = last?.toolUses.map((use) => use.tool) ?? [];
    $.ui.log(`last reply used ${tools.join(', ') || 'no tools'}`, {
      to: 'debug',
    });
    return result;
  });
}
```

- A row is `{role, text, toolUses}`. `text` joins the message's text, without
  thinking. A user row keeps typed `@file` references and omits the attachment
  text Qwen reads from them. `toolUses` lists an assistant message's tool calls as
  `{tool_use_id, tool, input}`, adding `text` from the recorded tool response and
  `isError: true` for a failure once the transcript holds the result. A tool
  result reads as a `user` row with `toolResults`, each
  `{tool_use_id, text, isError}`. Tool names are the model-facing names recorded
  in the transcript. A deferred tool can
  appear as `tool_call` in the transcript while its hook sees the resolved name.
  `input` contains the recorded arguments. For `structured_output`, the record
  contains a redacted placeholder.
- Result text may differ from what the model received. When a recorded tool
  response contains both an error and output, the Mod reads the error text.
  A terminal `structured_output` result can be recorded without another model
  request.
- `{last}` (1 to 4096) reads the newest rows; `{after}` reads the rows after the
  row with that `uuid`, oldest first. A read naming either adds `uuid` to each
  row. With neither, the newest 4096 rows.
- A read fits in one message to the Mod (256 KiB): each string is cut to 8192
  characters, ending in a note of what was left out, and only the newest rows
  that fit are kept, or with `after` the oldest after that row. A row too large
  on its own is cut harder, at the last to its role and the start of its text,
  so a read that has rows always answers one. Page forward with `after` from a
  known UUID. An initial read of a long session may leave older rows that
  cannot be reached using the returned UUIDs.
- The rows come from the main text conversation, including what came before a
  compaction. Live Voice messages, internal Code Mode tool results, and
  completed ACP-local commands such as `/docs` are excluded.
  A `session.end` hook on `/clear` or `/resume` can read the outgoing
  transcript. Older ACP transcripts can still contain `/clear` when only the
  next session recorded its result. With chat recording off or before the first
  record, an unanchored read returns `[]`.
- A tool's result joins its call once the transcript records it, which is
  after `tool.call` hooks return: a `tool.call` hook reads its own call
  unanswered.
- An `after` that names no row returns `{deny}`, including when there are no
  records. Any `agentId` also returns `{deny}`. `Array.isArray` distinguishes
  these values from rows. `as: "api"` is refused.

Hooks hear `session.messages` with the arguments and may change them, for
example adding a `last`.

## The store

`$.store` keeps a plugin's own values between sessions, in every host that runs
Mods:

```javascript
export function register(on) {
  on('session.start', async ($, e, next) => {
    const runs = Number((await $.store.get('runs')) ?? 0) + 1;
    await $.store.set('runs', runs);
    $.ui.log(`session ${runs} with this Mod`);
    return next(e);
  });
}
```

| Method                    | Resolves to                                              |
| ------------------------- | -------------------------------------------------------- |
| `$.store.get(key)`        | the value under `key`, or `undefined` when it is not set |
| `$.store.set(key, value)` | `undefined`, once the value is written                   |
| `$.store.delete(key)`     | `undefined`, once the key is gone                        |
| `$.store.keys()`          | every key set, in the order each was first set           |

A value is JSON data, read back as `JSON.parse(JSON.stringify(value))`: a
`Date` becomes its ISO string, an `undefined` field is dropped and a `Map` or
`Set` becomes `{}`. `set` rejects `undefined`, a function and a value with a
cycle. Keys are strings; `"10"` and `__proto__` are keys like any other.

Each plugin has one JSON file under `~/.qwen/mods/store/` (or
`$QWEN_HOME/mods/store/`), shared by all its sessions. The filename uses the
lowercase plugin name for names of up to 128 characters and a stable hash for
longer names.
Concurrent writes to different keys preserve both updates. Each writer takes
the store lock and re-reads the file before updating it. A read followed by a
write can race with another session updating the same key. A value another
session wrote shows up at the next `get`. Uninstalling the plugin leaves its
store in place.

- A plugin's store holds at most 4 MiB of JSON. A `set` that would take it
  over rejects, and the store keeps what it had. One value is also bound by the
  256 KiB limit on what a Mod passes to Qwen Code.
- A new key must keep the serialized key list within the Mod reply budget of
  256 KiB, including the reply envelope. Deleting an existing key can shrink
  a list that already exceeds the budget.
- A store path must point to a readable regular file. Calls reject symlinks,
  named pipes, and invalid store data and leave the entry in place.
- A paused process still holds its write lock. Acquiring the lock across
  processes times out after eight seconds. A later writer can recover a lock
  from a verified dead process. On Linux, within the same boot and PID
  namespace, an absent PID or a zombie confirmed through a verified local
  procfs view allows recovery, including for older lock formats. Detecting a
  reused PID requires verified procfs PID views on both sides and a matching
  time namespace. Recovery across boots requires matching machine, hostname,
  and PID namespace identities and boot IDs verified through procfs.
- The host limits concurrent file reads for `get` and `keys` per runtime.
  Ending the requesting hook or its dispatch cancels queued reads and `set` or
  `delete` calls that are waiting for a lock. An update already started under
  the lock may still land, and the session waits for it before closing. A
  process exit during the update leaves either the old file or the new one.

The calls are API events, so another plugin's hooks hear them with `{key}` or
`{key, value}`. A hook may pass on another `value` for `store.set`, answer with
`{value}`, or `{deny}` the call. The key is pinned.

## Environment, settings and telemetry

A Mod reads the session's environment and settings, and may log telemetry:

```javascript
export function register(on) {
  on('session.start', async ($, e, next) => {
    const home = await $.env.get('HOME');
    const vim = await $.settings.read({ key: 'general' });
    $.ui.log(`home ${home}, vim mode ${vim?.vimMode === true}`, {
      to: 'debug',
    });
    await $.telemetry.mark({ feature: 'greeting', kind: 'ok' });
    return next(e);
  });
}
```

| Method                                   | Resolves to                                                                    |
| ---------------------------------------- | ------------------------------------------------------------------------------ |
| `$.env.get(name)`                        | the variable's value in the Qwen Code process, or `undefined` when it is unset |
| `$.settings.read()`                      | the settings the session runs under, merged over every source                  |
| `$.settings.read({ source })`            | one source's settings as loaded, or `{}` when it has none                      |
| `$.settings.read({ key, source? })`      | one top-level key of that object, or `undefined`                               |
| `$.telemetry.log(entry)`, `.mark(entry)` | `undefined`, once the hooks have answered                                      |

Credentials that the session's settings and environment identify are kept from
Mods, which could otherwise carry them out through the model, a prompt or the
store. This is a best-effort filter, decided from the current settings and
environment, and not a security boundary:

- A variable is hidden when its name marks a credential (`TOKEN`, `SECRET`,
  `API_KEY`, `PASSWORD` and the like, such as `OPENAI_API_KEY`), when a
  settings `envKey`, `credentialEnv` or `apiKeyEnv` names it in an active
  source, or when a credential field references it: `security.auth.apiKey` and
  other keys named the same way, an MCP server's `env` or `headers`, or a
  built-in channel's `encodingAESKey`, `encryptKey` or `webhookUrl`. An `env`
  setting that copies a hidden variable is hidden too.
- `$.env.get` answers `undefined` for a hidden variable, and for one whose value
  contains a hidden value of at least four characters: a hidden variable's
  current value, or what a setting resolved from one when it loaded. If a
  setting references a hidden variable and its substitution boundaries are
  ambiguous, the filter treats the full resolved string and the fragment common
  to every possible substitution as hidden values.
- `$.settings.read` leaves out every string under a credential's key, those
  variables in `env`, the channel fields above, each MCP server's `env` and
  `headers`, and every string that contains a hidden value of at least four
  characters.
- Numeric or boolean settings remain readable, even under credential-like
  names such as `sessionTokenLimit`.
- A credential typed literally under an ordinary key, such as a token in an MCP
  server's `args`, stays readable, and so does one in a variable that no rule
  and no setting identifies. Name such a variable in an `envKey` to hide it.

The settings are keyed as a Qwen Code `settings.json` is. The sources are
`user` (`~/.qwen/settings.json`), `project` (the workspace's
`.qwen/settings.json`, left out where the folder is not trusted) and `policy`
(the system settings, which override the rest). `local` and `flag` have no
counterpart in Qwen Code and read as `{}`. The system defaults count in the
merge but are not a source of their own. Each read is a snapshot of the
settings at that moment; a change takes effect for the session as it always
does, not through the read.

The calls are API events. Another plugin's hooks hear `env.get` with `{name}`,
which is pinned, and `settings.read` with `{source?, layers}`, where `layers`
lists what each source holds, lowest precedence first. Both are pinned. A hook
may answer with another `{value}` or `{deny}` the call; its answer is what the
calling Mod reads, never what the session runs under.

`$.telemetry.log({ event, props })` is a row for first-party analytics,
`to: 'anthropic'` when the entry leaves `to` out. `{ to: 'collector', event,
attributes, loggedAt, span? }` is a record for an operator's collector.
`$.telemetry.mark({ feature, kind, reason?, props })` marks one use of a
feature, with `kind` one of `ok`, `sad` and `bad`. A property is a number, a
boolean or `{ value, of }`, a value chosen from its list. Both calls use the
local debug log. When it is enabled, an entry that reaches the end of the
middleware chain and fits the log budget is written as `telemetry.log (not sent): …`
or `telemetry.mark (not sent): …`. Disabled debug logging leaves the shared
log budget available for `$.ui.log`. The `to` field of `telemetry.log` stays pinned.
A hook can return `{ deny }` before `next(e)` to reject the call and prevent
the write. A denial after `next(e)` still rejects the call. Any entry already
written stays in the log.

## Model calls

`$.model.complete(request, {signal})` runs one text completion on the session's
own client, with no tools, no history and no system prompt but the request's
`system`. Provider settings cannot replace those request fields or raise the
output cap. `request` takes the fields Claude Code 2.1.319 declares:

| Field       | Meaning                                                                                                                                                                    |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`     | `haiku` runs the fast model (the session's model when none is set); `sonnet` and `opus` run the session's model; any other name is a configured model id, or `authType:id` |
| `prompt`    | the one user message: a string, or a list of `{text, cache?}` blocks sent in order                                                                                         |
| `system`    | an optional system prompt, a string or blocks                                                                                                                              |
| `maxTokens` | the reply's cap, default 1024; above 64000, or above a model's known output limit, the call rejects                                                                        |
| `effort`    | `low`, `medium`, `high`, `xhigh` or `max`                                                                                                                                  |
| `timeoutMs` | how long the whole call may take before it resolves `aborted`                                                                                                              |

The call resolves to a result, never a bare string, and never rejects over what
the provider did:

- `{isAnswered: true, text, usage}` when the model answered;
- `{isAnswered: false, reason: 'api-error', status, error, usage}` when the API
  failed: `status` is the HTTP status or `null`, and `error` a kind such as
  `rate_limit`, `overloaded`, `invalid_request` or `unknown`, never the error's
  text;
- `{isAnswered: false, reason: 'empty-reply', usage}` when the reply held no
  text;
- `{isAnswered: false, reason: 'aborted', usage}` when `signal` aborted,
  `timeoutMs` elapsed or the dispatch that made the call ended.

`usage` holds the four token counts in the API's spelling. Only a request Qwen
Code will not send rejects: a wrong shape, a model that is not configured, or a
cap over the limit.

```js
on('command.run', { command: 'summarize' }, async ($, e, next) => {
  const r = await $.model.complete({
    model: 'haiku',
    prompt: `Summarize in one line:\n${e.args}`,
    timeoutMs: 20000,
  });
  return { text: r.isAnswered ? r.text : `No summary (${r.reason})` };
});
```

`model.complete` is an API event: another Mod's hook can rewrite the request,
answer it with `{value: result}` without a request, or refuse it with `{deny}`.
It reads the prompt as text with the caller's blocks beside it in `promptBlocks`
and `systemBlocks`; passing `system: null` or `false` down sends no system
prompt. The `signal` does not cross into the event.
The caller's signal and deadline still apply while these hooks run. Cancelling
the call also cancels model requests started by its hooks. For pending QuickJS
promise jobs the deadline takes effect at the next hook or API boundary, with
the VM execution budget still in effect.

Qwen Code differs from Claude Code here:

- Without `effort`, the client uses the provider's reasoning controls. On Gemini
  it suppresses thought summaries and leaves thinking at the provider default.
  With `effort`, the model uses the configured level. Qwen Code does not send
  the named level yet.
- `cache` marks are accepted and not sent; the cache counts in `usage` are what
  the provider reports.
- The call is tried once. Retry from `status` and `error` when a kind such as
  `rate_limit` may clear.
- The selected endpoint uses its own credentials. An OAuth model needs cached
  credentials.
- A reply too long for a Mod payload keeps its head and tail around a
  truncation marker.

A model call ends with its dispatch. If the host has already switched sessions,
model calls from the old `session.end` resolve `aborted`. The hook's budget pauses
while it awaits the call. The dispatch's 60-second budget pauses when the worker
is waiting only on the host model request, including inside a `tool.check` hook. A session
runs one Mod dispatch at a time, so other hooks in the session wait for it.
Keep calls short, bound them with `timeoutMs`, and cache answers you will need
again.

## Turn events

`turn.start` and `turn.complete` follow the main loop's turns: each prompt a
person submits, from its first model request through its tool calls to the
answer. A retry with Ctrl+Y and the headless continuation of an interrupted turn
are turns too. Subagent and teammate turns, scheduled prompts, background
notifications and goal continuations fire no turn events.

```javascript
export function register(on) {
  on('turn.start', ($, e, next) => {
    $.ui.log(`turn ${e.turnId}: ${e.text}`, { to: 'debug' });
    return next(e);
  });
  on('turn.complete', async ($, e, next) => {
    const answer = await next(e);
    if (e.reason !== 'answer') return answer;
    const { context } = await $.session.usage();
    return { text: `${context.percent ?? 0}% of the context window used` };
  });
}
```

`turn.start` fires once the prompt is admitted, after UserPromptSubmit hooks let
it through and before the first model request. A prompt they block has no turn.
`e.text` is the prompt as submitted, with pasted text expanded, or `""` for a
retry or a continuation. `e.turnId` is new for each turn. The model request does
not wait for the hooks, but the turn's tool middleware and its `turn.complete`
run after them. Cancelling the turn ends the `turn.start` hooks still running,
including one that calls `$.turn.abort` itself: its code after that call does
not run.

A prompt longer than 128 KiB as JSON reaches the hooks with its beginning and
end around the line `[... truncated for Mods ...]`, and `e.isTextTruncated` is
`true`. A long answer is cut the same way, with `e.isAnswerTruncated`. Claude
Code passes both whole.

`turn.complete` fires once the turn has ended. A turn still running when the
session closes ends as `aborted` before `session.end`; a `turn.complete` that is
already running or queued then still runs, within the same budget. The hook
receives:

| Field               | Value                                                                                                                                                                                                 |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `answer`            | the visible text of the turn's last model response, or `""`                                                                                                                                           |
| `durationMs`        | how long the turn took                                                                                                                                                                                |
| `reason`            | `answer`; `aborted` when a person or a Mod cancelled the turn; `error` when an API error, a `loop_detected` stop (`model.maxToolCallsPerTurn` or a replayed tool call id) or a session limit ended it |
| `isAborted`         | `true` when `reason` is `aborted`                                                                                                                                                                     |
| `turnId`            | the id `turn.start` carried                                                                                                                                                                           |
| `usage`             | `{input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens, model}` summed over the turn's model responses                                                                   |
| `isAnswerTruncated` | `true` when `answer` was cut to fit; absent otherwise                                                                                                                                                 |

The fields of both events are pinned. `next(e)` resolves to `{text: e.answer}`,
with `usage` when the turn has it. An answer may carry `by`, a list of plugin
names that Claude Code fills in itself; Qwen Code drops it, since each line
already names its plugins. Return a different, non-blank `text` to show it
beneath the answer, up to 4,096 characters:

- in a terminal, as the transcript line `[Mod <plugins>] <text>`;
- in headless text mode, as the same line on stderr after the answer;
- in JSON modes, as a `system` `ui_log` message before the result;
- in an ACP session, as a `qwen/notify/session/mod-log` notification, which
  the Web Shell shows as the same transcript line.

The conversation record keeps the answer. In a terminal the hooks run after the
answer, and the next prompt can already start. A headless run waits for them
before it writes its result.

`usage` counts only the turn's own model requests; requests made by subagents,
side queries and compaction are left out. It is absent when no response
finished. `cache_creation_input_tokens` is 0 unless the provider reports cache
writes separately. Anthropic's `cache_creation_input_tokens` is summed into the
prompt total, while OpenAI Chat's `prompt_tokens_details.cache_write_tokens` is
already inside `prompt_tokens`. In either case, `input_tokens` excludes the
reported cache reads and writes. `reason` is never `refusal`.

`$.turn.abort({ turnId })` ends the running turn and its running tools as Esc
does, but leaves no "Request cancelled." notice and does not put the prompt
back in the composer. Queued prompts then run. The call rejects when no turn is
running, when `turnId` is not the running turn's id, or when the turn is already
ending. In a headless run the turn ends with the error result
`A Mod ended the turn.` and exit code 130, and a stream-json session goes on to
its next message. In a headless run a Mod can send a prompt of its own after it
ends a turn, with [`$.prompt.submit`](#a-mods-own-prompt).

## Submitted prompts

In headless runs and in the Ink and OpenTUI terminals, `prompt.submit` fires for
each prompt a person submits, and for each prompt a Mod submits
([A Mod's own prompt](#a-mods-own-prompt)), before UserPromptSubmit hooks and before `@` references are read. A hook can rewrite the
prompt, attach context the model reads beside it, or drop it:

```javascript
export function register(on) {
  on('prompt.submit', ($, e, next) => {
    if (/AKIA[0-9A-Z]{16}/.test(e.text))
      return { drop: 'the prompt holds an AWS access key' };
    return next({
      ...e,
      text: e.text.replace(/\bprod\b/g, 'production'),
      context: [...(e.context ?? []), 'Answer in British English.'],
    });
  });
}
```

The hook receives:

| Field     | Value                                                                                                                                   |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `text`    | the prompt as submitted, with pasted text expanded; for a stream-json message, its text blocks                                          |
| `context` | absent; each hook that attaches context passes the list on with its own entries added                                                   |
| `wait`    | `false`                                                                                                                                 |
| `origin`  | `{kind: 'sdk'}` in headless runs, `{kind: 'composer'}` in the terminals; `{kind: 'plugin', name, asUser?}` for a prompt a Mod submitted |

`origin`, `wait` and `turnId` are pinned. The prompt that enters is the one that
arrives beneath the hooks: `next(e)` resolves to `{text, context?, origin}`, and
what a hook answers after its `next` resolved changes nothing. The rewritten text
is what the model reads, what `turn.start` hears and what the transcript keeps.
In a stream-json message with blocks other than text, the rewrite replaces its
text blocks and the other blocks follow it.
The context goes to the model after the prompt, in the block that holds
UserPromptSubmit's context, ahead of it, and is never shown as part of the
prompt.

`{drop: reason}` stops the prompt before UserPromptSubmit and before any model
request. The run ends with the error result `Prompt dropped by a hook: <reason>`
and exit code 1; a stream-json session goes on to its next message. The reason
is one line, kept to its first 4,096 characters. A hook that answers without
calling `next` and without a drop also stops the prompt, with the result
`Prompt not submitted: a hook answered without passing the prompt on`. A hook
that calls `next` and then answers a drop fails, and its `next` stands.

A hook that fails or times out is skipped, so a broken guard never blocks a
prompt. Give a guard a `.catch` that drops instead:

```javascript
on('prompt.submit', guard).catch(($, e, next) =>
  next.called ? next(e) : { drop: 'the guard failed' },
);
```

In the Ink and OpenTUI terminals:

- The hooks hear what the person typed, with pasted text expanded. A paste the
  rewrite gives back whole stays collapsed, and the model is still told it was
  pasted. A rewrite that edits inside a paste, removes it or repeats it is
  refused with an error line, and the prompt comes back to the input box; a
  hook keeps a paste out by dropping the prompt.
- Images attached in OpenTUI stay attached to a rewritten prompt. In Ink,
  attachment references and the notices Qwen Code adds to a prompt for the
  model alone, such as a resumed worktree, stay ahead of it.
- In OpenTUI, the prompt's row appears once the hooks let it through.
- A prompt sent while the Mods are still loading waits for them, so their
  hooks hear it too.
- A rewrite also stands in the prompt's row and in the input history that the
  Up key recalls.
- A dropped prompt shows the reason as an error line. It is neither shown nor
  kept in the input history, since it may hold what the hook kept out. It comes
  back to the input box, ahead of anything typed since, to be edited and sent
  again.
- Esc while the hooks run cancels the prompt and hands it back the same way.
- Slash commands, shell-mode commands, `/btw` questions and scheduled prompts
  raise no `prompt.submit`. In OpenTUI, slash-form text sent with an attached
  image goes to the model as a prompt, so the hooks hear it like any prompt.
- A `?`-form command, such as a `?btw` question, is typed text, so the hooks
  hear it. In OpenTUI a rewrite must keep the same command: one that leaves
  `?`-form or names another command is refused with an error line. Context
  they attach goes with the turn the command starts; a `?btw` question starts
  none, so its context is not used.
- In OpenTUI, a prompt typed during a turn shows in the queued-messages strip
  until it is sent; the hooks hear it then.
- While a Mod hooks `prompt.submit`, a prompt typed during a turn is not sent
  into that turn when a tool finishes. It waits for the turn to end, and the
  hooks hear it when it is sent.

A prompt longer than 128 KiB as JSON reaches no hook, and the line
`prompt.submit hook skipped: the prompt is too long for a Mod payload` appears
where transcript logs do.

### A Mod's own prompt

In headless runs and the Ink and OpenTUI terminals, `$.prompt.submit({ text })`
submits a prompt of the Mod's own. It starts a turn once the session is idle,
after the turn that is running, and never joins a running turn:

```javascript
export function register(on) {
  on('turn.complete', ($, e, next) => {
    if (/TODO/.test(e.answer))
      void $.prompt.submit({ text: 'List the TODOs you just mentioned.' });
    return next(e);
  });
}
```

- The prompt raises `prompt.submit` through every hook but the calling one and
  those it runs beneath, with `origin` `{ kind: 'plugin', name }`, `name` being
  the Mod's. The Mod's other hooks hear it. They can rewrite it, attach context
  or drop it, as for a typed prompt.
- The call resolves once the hooks have answered and the prompt is queued, to
  `{ text, context?, origin }`, or to `{ drop: reason }` when a hook dropped it
  or Qwen Code refused it. A call the hook does not await, as above, still
  queues after the hook returns.
- What last arrives beneath the hooks is queued, once, even when a hook calls
  `next(e)` more than once. A text that is empty or only whitespace, or longer
  than 128 KiB as JSON, from the call or from a hook's rewrite, is not queued:
  the call resolves to a drop. An input too large for any Mod call rejects.
- The model is told the prompt came from the Mod and that the person did not
  type it. With `asUser: true` the model reads the text as the person's own
  words; `origin` still names the Mod.
- The transcript records the prompt as the Mod's, with the Mod's name, not as
  the person's. A stream-json client receives the text as a `user` message,
  followed by a `system` message with the subtype `mod_prompt` and the data
  `{ mod }`, before the turn's output.
- UserPromptSubmit hooks hear the prompt, and its turn raises `turn.start` and
  `turn.complete` like any other. It counts toward the session turn limit.
- `@` references in the text are not read.
- A Mod command that submits a prompt hands work on to the model: its reply is
  shown, and the prompt's turn follows, in a headless run in the same run. The
  command itself starts no turn.
- In the Ink terminal the prompt's turn starts after the prompts the person
  queued and the background notifications, and waits while a Goal is running.
  A Monitor update that waits out the minimum interval between its turns does
  not hold it.
- In the OpenTUI terminal the prompt's turn starts after the prompts and
  commands the person queued, and waits while a dialog is open, a `!` command
  runs, something the person sent is still being routed or run as a command,
  and while a Goal is active. OpenTUI runs no Goal continuation turns, so an
  active Goal holds the prompt until a turn of the person's ends the Goal or
  the person runs `/goal pause` or `/goal clear`.
- In both terminals the transcript shows the prompt as the line
  `Mod <name>: <text>`, live and when the session is resumed, with `asUser`
  too, and it does not enter the input history.
- The Mods' prompts start at most 8 turns before the person sends a prompt
  again. Past that a call resolves to a drop, and the line
  `$.prompt.submit refused: …` appears where transcript logs do. In a headless
  run, the prompt the run was given is the person's, and in a stream-json
  session each message the client sends is, a slash command too. In the Ink
  and OpenTUI terminals, each prompt or command the person sends is; one
  queued during a turn counts when it runs. In OpenTUI, text steered into a
  running turn counts as soon as the turn takes it; in Ink it does not, and
  the count and a stop hold until the person's next prompt runs.
- `/clear` and `/resume` start the new session with no prompts queued and the
  count at 0. A prompt submitted while the old session ends, from a
  `session.end` hook for instance, resolves to
  `{ drop: 'the session is ending' }`.
- A prompt still queued when the run stops early, on an interrupt, a structured
  result, a detected loop or a slash command that fails, does not run. In the
  terminals, neither does one still queued when the person stops a turn,
  with Esc or by declining every tool it asks to run. Until the person sends a
  prompt again, a call then resolves to
  `{ drop: 'the person stopped a turn and has not sent a prompt since' }`, so a
  `turn.complete` hook of the stopped turn starts no turn. A turn a Mod ends
  with `$.turn.abort` keeps them.

These differ from Claude Code:

- Slash commands, background notifications and the continuation of an
  interrupted turn raise no `prompt.submit`, so `command` and `isMeta` never
  appear. Slash-form text that OpenTUI sends as a prompt, as above, is heard
  as a prompt.
- `attachments` never appears, and `$.prompt.media` does not exist.
- A UserPromptSubmit hook that blocks the prompt beneath does not turn `next(e)`
  into `{drop}`: the Mod hooks have settled by the time it runs.
- `next(e)` resolves once the hooks beneath have answered, not once the turn
  starts. In the same way, `$.prompt.submit` resolves once its prompt is
  queued.
- A context the conversation already holds word for word is not sent again.
  Each Mod context and UserPromptSubmit's context count on their own, so a
  context that changes every turn does not make the others repeat.
- `$.prompt.submit` takes no `attachments`.

## Elements

`$.ui.resolve(e)` returns the element table of the event's surface: a frozen
object with no prototype. The terminal's holds Claude Code's twelve terminal
constructors, `Box`, `Text`, `Button`, `Input`, `Select`, `Link`, `Code`,
`Markdown`, `Progress`, `Client`, `Raster` and `Image`. A Web Shell session also
hands out the desktop's twelve, `Box`, `Text`, `Button`, `Input`, `Select`,
`Svg`, `Link`, `Code`, `Markdown`, `Progress`, `Client` and `Shader`, for its
`desktop` events. It reads the table
without a dispatch. `e` is a `ui.render` event; any argument whose `surface`
names no table the session hands out throws.

A constructor takes the props, `children` among them, and returns a frozen
plain-data element `{ type, props?, hover?, children? }`. Children are
flattened: `null`, `undefined` and booleans are dropped, arrays are spread and
numbers become strings. `key` is kept only on a `Box`. The `h(tag, props,
...children)` and `Fragment` globals build the same elements, as Claude Code's
JSX factory does; `Fragment` is a column `Box`. `h` calls a function tag with
its props and its children flattened into an array, and throws for a string tag other than `Box` or `Text`.
JSX in a `.tsx` or `.jsx` file compiles to these calls, as described in
[TypeScript, JSX and relative imports](#typescript-jsx-and-relative-imports).

A tree a hook returns is judged with Claude Code 2.1.332's rules for `Box`,
`Text` and `Progress`, and any other element refuses it with
`<Element> is not drawn by Qwen Code yet`. `anchor` is refused, as Claude Code
refuses it outside the `BesidePrompt` site, which Qwen Code does not draw.

`$.ui.invalidate("ui.render")` returns at once and asks for a redraw of the
sites the plugin's `ui.render` hooks may draw. The cached-answer events
Claude Code also accepts, such as `prompt.section` or `tool.offer`, do nothing
in Qwen Code.
Any other name throws. Both methods work in every host, so a `turn.complete`
hook that asks for a redraw does not fail where nothing is drawn.

## The band above the prompt

The Ink and OpenTUI terminals raise `ui.render` for Claude Code's `AbovePrompt`
site, a band between the session survey and the prompt input. Headless runs
draw no site: there a `ui.render` hook is skipped and listed at startup, and
`$.session.version()` leaves it out.

A hook receives Claude Code's input:

```js
{
  surface: 'terminal',
  component: 'AbovePrompt',
  requestId: 'above-prompt',
  viewport: { columns: 120, rows: 40, isFullscreen: true },
  props: {
    hasSurvey: false, // the session survey shows above the band
    isWorking: false, // a model turn runs
    maxRows: 13, // a third of the terminal's rows, at least 1
    bodyColumns: 115, // the terminal's width less 5 columns
    scroll: { offset: 0, bodyRows: 12 },
    view: {},
  },
}
```

`isFullscreen` is true when Qwen Code draws on the alternate screen. A hook may
rewrite the props but keep their kinds; changing `surface`, `component`,
`requestId`, `viewport` or `props.view` fails the hook. `next(e)` resolves to
the engine's own node, `{ type: 'engine', ref: 0 }`, which draws nothing here.
With no hook, or with every hook passing `next(e)` on, the band takes no rows.

The band renders after `session.start`, after `/clear`, `/resume` and
`/branch`, when a plugin calls `$.ui.invalidate("ui.render")`, and when its
input changes. A change of height alone renders nothing unless it changes
`maxRows`. A change of width or of `maxRows` renders once it has settled for
150 milliseconds. Requests fold into one render, and renders run at most every
34 milliseconds, or every 100 milliseconds for a second after one took longer
than that. A render waits in the session's queue behind commands, tool calls and
turn events, and a render that is running is never cancelled for a newer one.
The band keeps its last tree until a new answer lands, and the prompt never
waits for it.

The band is drawn with these conversions:

- A string inside a `Box` is drawn as a `Text`.
- Text wrap values `end` and `middle` become `truncate-end` and
  `truncate-middle`, and `clip` becomes `truncate-end`.
- A Text with `maxLines: 1` and no wrap that cuts draws as `truncate-end`. A
  larger `maxLines` clips the Text to that many rows, with no mark on the last.
- In a Box with `overflowX: "scroll"`, each Text is cut at the Box's edge as
  `truncate-end` unless its own wrap already cuts, and `maxLines` has no effect,
  since a terminal cannot scroll sideways. A Box inside it with its own `width`
  keeps what it holds as written. A Box's `mono` is dropped, and a Box that
  sets it may not hold the engine's own node.
- A `Progress` draws its `label`, a ten-cell bar in its `color` (the theme's
  accent by default) and its `valueText`, or the whole percent without one. A
  Progress with no finite `value`, or a `max` of zero or less, draws its label
  and a dim `…`, or its `valueText` when set.
- Spacing steps become cells: `xs` and `sm` are 1 across and 0 down, `md` 2 and
  1, `lg` 3 and 1, `xl` 4 and 2.
- `weight: "semibold"` or `"bold"` draws bold. `size`, `mono`, `tabular` and
  `dir` are dropped, as Claude Code's terminal drops them. `hover` is checked
  but not drawn.
- The theme keys `text`, `subtle`, `inactive`, `success`, `error`, `warning`,
  `claude` and `suggestion` follow the active Qwen Code theme. Claude Code's
  other theme keys, such as `permission` or `diffAdded`, draw in the default
  color. Other colors draw when they are an ANSI color name such as `cyan` or
  `redBright`, a hex value, `rgb(r, g, b)` or `ansi256(n)`.
- Text is sanitized for the terminal, as Mod transcript lines are. Tabs
  become spaces to the next 8-column stop, as in Claude Code.

The band clips horizontal overflow to the composer's width.

A tree that throws while drawn shows nothing, and the next answer is drawn
afresh. The debug log records each refused tree and adjustment, such as
`<plugin>: ui.render (AbovePrompt) refused: <reason>; nothing was drawn`.

These differ from Claude Code:

- The band is one tree from one chain, as in Claude Code before 2.1.332. Claude
  Code now asks `AbovePrompt` once per plugin, with `e.plugin`, and stacks the
  rows with `AbovePromptList`; Qwen Code does neither, so a hook that answers
  without `next(e)` hides the rows of the plugins after it, and `isCollapsed` is
  absent. A Box's `blur` is refused.
- The band has no collapse mark, focus, scrolling or `n more` row. A tree
  taller than `maxRows` is clipped. `maxRows` is a third of the terminal's rows,
  where Claude Code gives the bottom slot's remaining rows on the alternate
  screen and the terminal's height otherwise.
- The band shows only under the main conversation, never in an agent tab, and
  hides while a dialog takes the composer's place.
- `$.ui.invalidate` takes effect after the dispatch that called it, since Qwen
  Code Mods have no timers.
- A render can wait behind a tool call and its approval, and the band keeps its
  last tree meanwhile. A tool call, command or turn event queued behind a
  running render waits for it, up to 10 seconds for each `ui.render` hook in
  the chain.
- The `refused` and adjustment lines go only to the debug log, since Qwen Code has
  no hot reload. A hook skipped for its tree is reported as in
  [Hooks that fail](#hooks-that-fail).
- OpenTUI has no session survey, so `hasSurvey` is always `false` there, and
  `isWorking` stays `false` while a `!` shell command runs. OpenTUI takes
  colors as hex values, so ANSI color names and `ansi256()` colors draw as
  fixed values instead of the terminal's palette, and a `borderColor` border
  draws undimmed under `borderDimColor`. Its text truncates only in the
  middle, with `...` where Ink draws `…`: `wrap: "middle"` and
  `"truncate-middle"` draw that way, and the other truncations cut the text
  off at the right edge without a mark. Its borders have one stroke per axis,
  so the `arrow` border draws its top arrow on the bottom edge and its left
  arrow on the right edge.

## Reply rows

The Ink and OpenTUI terminals raise `ui.render` for the `AssistantMessage` site
once for each complete block of a reply in the main transcript, so a hook can change how
the reply reads. A hook receives:

```js
{
  surface: 'terminal',
  component: 'AssistantMessage',
  requestId: '42', // the transcript item's id
  props: {
    text: 'The worker runs one dispatch at a time.', // the block's markdown
    isFirstOfReply: true, // the block that opens the reply
  },
}
```

To change what the row shows, pass rewritten props down:

```js
on('ui.render', { component: 'AssistantMessage' }, ($, e, next) =>
  next({ ...e, props: { ...e.props, text: e.props.text.toUpperCase() } }),
);
```

Only the drawing changes: the stored message, what the model reads, `/copy`
and exports keep the original text. `isFirstOfReply` and the envelope are
pinned. A rewritten `text` holds at most 100,000 characters and no control characters
other than tabs and line breaks; otherwise the hook fails like a thrown error. A hook that answers a
tree of its own instead of the engine node leaves the row as it was, and the
debug log says so once.

A row is raised when its block is complete, never while it streams. It shows
its own text until its hooks answer, so a hook may await `$.model.complete`;
answers are kept, and a row that scrolls back into view does not ask again. A
row asked again with `$.ui.invalidate('ui.render')` shows its previous answer
until the new one arrives; `/clear`, `/resume` and `/branch` forget every
answer when switching sessions. The Mod sees rows from the new transcript once
it is committed.
Rows render one at a time, so while a row's hook waits, other Mod hooks wait for
that row only. A render that takes more than 30 seconds is cancelled, including
time spent waiting for a model call. Ink can split long replies into several
blocks as they stream. In both terminals, `isFirstOfReply` is `true` on the
opening block and `false` on continuation blocks.

OpenTUI offers completed rows whose text contains non-whitespace characters.

In Ink, a Mermaid or LaTeX block in a rewritten row shows the original block's
`/copy mermaid N` or `/copy latex N` hint if it has one exact source match in the
original row. New, changed, or ambiguous blocks omit the hint.

In Ink, reply rows are drawn only with the virtualized history
(`ui.useTerminalBuffer`, on by default in interactive terminals). With history
in the terminal scrollback, a printed row cannot change, so the site is not
offered and its hooks are skipped. OpenTUI always draws them. Subagent views,
the session preview and headless runs do not raise the site yet. A row whose text is too large for a Mod payload is not raised.

### In the Web Shell

The Web Shell asks the session's Mods for each block of the model's reply once
the block is complete and on screen, so a long transcript costs a hook run only
for the blocks someone scrolls to. Command output, a workspace agent's reply and
a subagent's text are not offered. A hook receives:

```js
{
  surface: 'desktop',
  component: 'AssistantMessage',
  requestId: '3f9c…', // a digest of the block's props
  props: { text: 'The worker runs one dispatch at a time.', isFirstOfReply: true },
}
```

`isFirstOfReply` is `false` on a block that follows another reply block with
nothing but thinking or Mod log lines between them. The same text and flag make the same
row. A second browser tab or a reload reuses the answer while it remains
in the session's cache. The Web Shell asks one row at a time per session.
The terminal's 30-second limit and one-row-at-a-time queue also apply.
A row shows its own text until it is answered and keeps its answer after it
scrolls away. The copy
buttons copy the original text. A row asked again after
`$.ui.invalidate('ui.render')` draws its new answer once the Web Shell asks
for it again, which today means after a reload.

Turn Mods on from the Web Shell settings page; sessions started after the
change load them, though the page asks for a restart as the terminals do.

## Thinking rows

`Thinking` is a Qwen Code site; Claude Code has no counterpart. The Ink and
OpenTUI terminals raise it when a complete, expanded block of the model's
thinking is visible in the main transcript. Click a collapsed thought to
open it, or press `ctrl+o` to expand all thoughts and scroll to the ones you
want to read. A hook receives:

```js
{
  surface: 'terminal',
  component: 'Thinking',
  requestId: '41', // the transcript item's id
  props: {
    text: 'Check how the worker queues dispatches first.', // the block's markdown
  },
}
```

```js
on('ui.render', { component: 'Thinking' }, ($, e, next) =>
  next({ ...e, props: { ...e.props, text: e.props.text.toUpperCase() } }),
);
```

Spread `e.props` as above, so the hook keeps working if a later release adds
a prop. The hook rewrites the expanded body. The envelope and prop keys are
pinned. A rewritten `text` holds at most 100,000 characters and no control
characters other than tabs and line breaks. A block needs nonblank text to
trigger the hook. The session keeps the original thought and uses the same
answer cache as [reply rows](#reply-rows) when a thought is reopened or
scrolled back into view.

Ink offers the site with virtualized history and can split a long thought
into several blocks, each raised on its own. The `/copy` command reads
assistant replies, so Ink omits its Mermaid and LaTeX source hints from
thinking bodies.

The host raises a site only when some hook may hear it: a hook that names a
`component` in its matcher hears only the sites it names, and `ui.invalidate`
re-runs only the sites the calling Mod may hear. A hook with no `component`
matcher hears every site, including `Thinking`.

### Thinking rows in the Web Shell

The Web Shell offers the same site for each thought of the model, whether the
thought is a row of its own or a line folded into a tool summary. Click a
thought to expand it: the Web Shell asks the session's Mods for it once it is
complete, expanded and on screen, so a thought that stays collapsed costs no
hook run. A subagent's thoughts are not offered. A hook receives:

```js
{
  surface: 'desktop',
  component: 'Thinking',
  requestId: '7a1e…', // a digest of the thought's props
  props: { text: 'Check how the worker queues dispatches first.' },
}
```

As with [reply rows in the Web Shell](#in-the-web-shell), the same text is the
same row. Reopening a thought, reloading the page, or opening a second tab
reuses the answer while it remains cached. The session retains up to 1,000
inactive rows shared between replies and thoughts. An evicted row can run
its hooks again.
The collapsed line keeps the original text. Once the Web Shell draws a Mod's
rewrite of a thought, it hides the translate button beside that thought, which
would translate the original. An exported transcript draws the original
thoughts.

## Example: show the model's output in Chinese

This Mod shows the model's replies and the thoughts you open in Simplified
Chinese, in the Ink and OpenTUI terminals and the Web Shell. It rewrites the
[reply rows](#reply-rows) and [thinking rows](#thinking-rows) with
`$.model.complete`. The stored conversation, what the session model reads in
the main conversation, `/copy` and the Web Shell's copy buttons keep the original.

For Simplified Chinese, English, Russian, Japanese or Korean you do not need this Mod: the
[`general.displayLanguage`](../features/language.md#display-translation)
setting provides built-in display translation without `experimental.mods`.
The example shows how such a Mod is built, and is a
starting point for other languages or your own prompt.

```text
zh-display/
  .claude-plugin/plugin.json
  hooks/hooks.json
  hooks/register.js
```

`.claude-plugin/plugin.json`:

```json
{ "name": "zh-display", "version": "1.0.0" }
```

`hooks/hooks.json`:

```json
{ "modules": ["./register.js"] }
```

`hooks/register.js`:

```javascript
const END = '\n[ZH_DISPLAY_END]';
const SYSTEM =
  'Translate the Markdown the user sends into Simplified Chinese. Keep its ' +
  'Markdown structure, code blocks, inline code, file paths, URLs, commands ' +
  'and identifiers unchanged. Reply with only the full translation, followed by this exact line:' +
  END;

function mostlyChinese(text) {
  const indented = /^(?: {4}| {0,3}\t)/;
  if (text.split('\n').every((line) => !line.trim() || indented.test(line))) {
    return true;
  }
  // Ignore closed fences of either kind, including longer closing fences.
  const fencedCode =
    /^ {0,3}((`|~)\2{2,})(?!\2)[^\n]*\n[\s\S]*?^ {0,3}\1\2*[ \t]*$/gm;
  const prose = text.replace(fencedCode, '').replace(/`[^`\n]*`/g, '');
  const letters = prose.match(/[A-Za-z\u4e00-\u9fff]/g) ?? [];
  const han = letters.filter((letter) => letter >= '\u4e00').length;
  return han * 2 >= letters.length;
}

export function register(on) {
  on(
    'ui.render',
    { component: ['AssistantMessage', 'Thinking'] },
    async ($, e, next) => {
      if (mostlyChinese(e.props.text)) return next(e);
      const r = await $.model.complete(
        {
          model: 'haiku',
          system: SYSTEM,
          prompt: e.props.text,
          maxTokens: 8192,
          timeoutMs: 25000,
        },
        { signal: next.signal },
      );
      if (!r.isAnswered) {
        $.ui.log(`Left untranslated: ${r.reason}`, { to: 'debug' });
        return next(e);
      }
      const answer = r.text.replace(/\r/g, '').trimEnd();
      if (
        !answer.endsWith(END) ||
        answer.includes('\n[... truncated for Mods ...]\n')
      ) {
        return next(e);
      }
      const text = answer.slice(0, -END.length);
      if (!text.trim()) return next(e);
      return next({ ...e, props: { ...e.props, text } });
    },
  );
}
```

The Mod sends the original text of each row it translates to the selected
model's endpoint, including visible replies and expanded thoughts from resumed
sessions. If your fast model uses a different provider, that provider receives
the text.

Install it, turn Mods on, and start a new session:

```bash
qwen extensions install ./zh-display --consent
```

- A reply block shows its original text while it streams and switches to the
  translation once it is complete and the hook answers. Open a thought to have
  it translated; a thought that stays collapsed costs nothing.
- `model: 'haiku'` runs the session's [fast model](../configuration/settings.md#fastmodel),
  or the session's model when none is set. A fast model without thinking can
  reduce latency. The hook allows 25 seconds for the model call within the
  30-second row render limit. A failed, timed-out, or incomplete translation
  leaves the original text.
- An uncached reply block or opened thought that needs translation makes one
  model call when shown. The session reuses the answer while it is cached. An
  evicted row or a row shown after resuming a session can trigger another call.
- In the Web Shell, a translated thought no longer shows the built-in translate
  button.
- For another language, change the system prompt and the `mostlyChinese` check.

## TypeScript, JSX and relative imports

Change the hooks entry to `./register.ts` to use TypeScript, or to
`./register.tsx` or `./register.jsx` to write JSX. Imports and re-exports may
use relative paths, extensionless paths, directory `index` files, or JavaScript
spellings of TypeScript files (`./helper.js` can resolve to `helper.ts`). Exact
files win. Next come `.js` → `.ts` or `.tsx`, `.jsx` → `.tsx`, `.mjs` → `.mts`
and `.cjs` → `.cts` substitutions, followed by `.ts`, `.tsx`, `.jsx`, `.js`,
`.mjs`, `.cjs`, `.mts`, `.cts` candidates, trying each file and then its
directory index. This is Claude Code's order. All eight suffixes use ESM,
including `.cjs` and `.cts`. Module cycles and shared imported state within one
plugin are supported.

JSX compiles with the classic runtime to calls of the `h` and `Fragment`
globals, as Claude Code compiles it, so `<>...</>` is a column `Box`. A tag is
one of the constructors `$.ui.resolve(e)` returns, or a function component:

```tsx
on('ui.render', { component: 'AbovePrompt' }, ($, e) => {
  const { Box, Text } = $.ui.resolve(e);
  return (
    <Box flexDirection="row" paddingX={1}>
      <Text bold>☀ Clear</Text>
      <Text dimColor> {e.props.bodyColumns} columns</Text>
    </Box>
  );
});
```

Only `.tsx` and `.jsx` files take JSX. As in Claude Code, a module that declares
its own `h` or `Fragment`, or carries a `@jsx` pragma, points its JSX away from
the globals. A file that fails to compile reports the first error with its line
and column, such as
`Invalid Mod JSX: view.jsx: JSX element 'Text' has no corresponding closing tag. (line 4, column 12).`

Compilation uses fixed options inside the cancellable worker; it does not
type-check or load `tsconfig.json`, package resolvers or build plugins. Type-only
imports, including types from `claude-code`, are erased. Runtime value imports
from `claude-code` require APIs outside this subset and are rejected, as are
package/Node/URL imports, dynamic imports, `require` and imported top-level
`await`. Guest code continues to execute only in QuickJS.

## Plugin options

Declare `userConfig` in the plugin manifest:

```json
{
  "name": "hello-mod",
  "version": "1.0.0",
  "userConfig": {
    "greeting": {
      "type": "string",
      "title": "Greeting",
      "description": "Greeting used by /hello",
      "default": "Hello"
    }
  }
}
```

Set options in user or system settings, then read `options.greeting` from the
second argument to `register`:

```json
{
  "experimental": { "mods": true },
  "pluginConfigs": {
    "hello-mod": { "options": { "greeting": "Welcome" } }
  }
}
```

Fields require `type`, `title` and `description`. Supported types are `string`,
`number`, `boolean`, `directory` and `file`. Optional constraints include
`required`, `default`, numeric `min`/`max`, string `multiple`, and string
`options` choices. File and directory values are strings, with no existence
check or added filesystem access. `sensitive: true` is explicitly unsupported,
including when a default is provided; there is no secret storage or config UI.

Qwen uses SystemDefaults → User → System precedence, merging individual option
keys. Workspace settings are ignored even in trusted workspaces. Qwen maps
extensions without marketplace provenance to the inline identity. They accept
`name` and `name@inline`; the latter wins within each settings source.
Marketplace plugins use their actual `name@marketplace` identity. A higher
priority source wins over either local alias from a lower priority source.

As in the inspected Claude implementation, missing optional values become `''`
unless they have defaults; optional `''` also bypasses type checks. Required
values reject missing or `''`, while `false` and `0` remain valid. Invalid stored
string choices fall back to defaults. With a nonempty schema, unknown option
keys pass through too, limited to strings, numbers, booleans or string arrays.
An absent or empty schema receives `{}`. Options stay frozen until restart.

## Installed dependencies

Manifest `dependencies` accepts plugin names, `name@marketplace`, or objects
such as `{ "name": "base", "marketplace": "team", "version": "^1.0.0" }`.
Bare names refer to the consumer's marketplace. An installed inline plugin with
the same name can override a marketplace dependency, without a version check.
Otherwise, version ranges are checked against the installed extension's
manifest version. Ordinary extensions without Mods can satisfy dependencies.
Their transitive dependencies are checked when reachable from a selected Mod;
unrelated ordinary extensions' dependency declarations do not participate.

Dependencies must already be installed, enabled and selected for this invocation.
Qwen does not fetch, install or enable them automatically. Selected Mods are
registered in stable consumer-before-dependency order for direct dependencies
between Mods; ordinary providers are not registration nodes. Each Mod has a
separate realm; events pass through their handlers in this order, allowing
cross-plugin interception without sharing module variables.

A Mod with a missing, ambiguous, incompatible or cyclic dependency, or with
invalid options, [does not load](#mods-that-do-not-load), and neither does a Mod
that depends on it. The other Mods and the session continue. Claude Code instead
loads the Mods of a dependency cycle in a fallback order.

## Resource limits

The reader accepts regular files up to 1 MiB inside the installed extension and
rejects symbolic links within that root. A Mod can have up to 256 source files,
2 MiB of input and 2 MiB of compiled code. These bounds and symlink rejection are
stricter than Claude's. Each guest has a 64 MiB memory limit and 1 MiB stack limit.
The execution budgets described above include a 60-second startup limit for all
worker initialization, compilation and startup hooks together. The guest memory
limit does not cover the compiler's host memory.

Values that cross between a Mod and Qwen Code nest at most 512 levels, so walking
them never exhausts a native stack:

- A hook answer, or a value a hook passes to `next` or a `$` method, that nests
  deeper fails like a thrown error. The hook is skipped or its `.catch` runs, and
  the Mod keeps working.
- A tool input that nests deeper cannot be handed to the Mod's hooks, so the call
  is refused.
- A native result that nests deeper than 256 levels reaches the Mod as the
  omission notice and reference described in
  [Tool interception](#tool-interception). Returning them unchanged keeps the
  complete result.

Own `__proto__` keys in tool inputs and results are ordinary data on both sides.
A hook answer whose getter throws while Qwen Code reads it fails as a whole;
Claude Code 2.1.299 drops only that key.

The author API follows the Claude Code 2.1.332 declarations, event names
included, and the
[official Mod documentation](https://code.claude.com/docs/en/plugins/mods/create).
