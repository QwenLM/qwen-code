# Session and Turn environment variables for Managed Agent Shell tools

[English](2026-12-27-managed-shell-environment.md) | [简体中文](2026-12-27-managed-shell-environment.zh-CN.md)

Status: proposed, implemented in the same change. Issue:
[#22722](https://github.com/QwenLM/qwen-code/issues/22722).

## Problem and current behavior

A host such as a data platform knows facts about a conversation that a Shell
command needs, for example the current project and resource group. These facts
differ between Sessions and can change between two Turns of one Session.

Today a Hosted Session has no way to pass them:

- A Shell child gets the Worker's own environment plus context variables such as
  `QWEN_CODE_SESSION_ID`. The Worker's environment is fixed at start and shared
  by every Session on that Worker.
- `QWEN_MANAGED_RUNTIME_PASSTHROUGH_ENV` lets extension children inherit named
  Worker variables. It is also fixed at Worker start.
- Extension package settings are pinned per extension revision, not per Session.
- Environment files written by `SessionStart` and similar Hooks belong to the
  local CLI. A Hosted Session does not read them, and sourcing a file from the
  Workspace would let repository content set the environment.

Changing `process.env` of the Worker is not an option: calls of several Sessions
run at the same time in one process, so one Session would see another Session's
values (the class of defect described in #19449).

## Goals and scope boundaries

- An authorized host can set, replace and clear non-secret variables of a
  Session, and override them for one Turn.
- Shell children receive the effective values without a Worker restart or a new
  Session.
- A Turn uses one fixed set of values from its admission to its end, including
  after an approval, a retry or a recovery on another Harness.
- Callers that do not use the feature see no change: no new payload field, no
  new SQL statement on a deployment that has not enabled it, and unchanged
  digests.

Out of scope:

- Secrets. No component logs the values, but they are stored without encryption,
  and any command of the Session can print them.
- Hook processes, MCP servers, the interactive terminal, and `!` commands that
  a user runs from the Web Shell outside a Turn.
- The confined Shell of the SSH private-root profile, which passes a closed list
  of variables, and the probe commands of scheduled automation gates. The server
  refuses values for a Session with the confined profile.
- A per-message override for queued user messages. A queued message uses the
  Session's values at the moment its Turn starts.
- A Web Shell screen for editing the values.

## Proposed solution

### 1. Operator allowlist

`qwen.managed-agent.shell-environment-keys` lists the names that a host may set.
It is empty by default, which turns the feature off. At most 32 names are
accepted. The server refuses to start when a name is not acceptable:

- it must match `[A-Za-z_][A-Za-z0-9_]*` and have at most 128 characters;
- it must not be owned by the runtime or the shell: `PATH`, `HOME`, `SHELL`,
  `USER`, `PWD`, `TMPDIR`, `TERM`, `ENV`, `IFS`, `PS4`, `PROMPT_COMMAND`,
  `TRACEPARENT`, `QWEN_*` and similar;
- it must not control a loader, interpreter, or build-tool injection hook:
  `LD_*`, `DYLD_*`, `BASH_*`, `NODE_OPTIONS`, `PYTHONPATH`, `PYTHON`,
  `PYTHONUSERBASE`, `JAVA_TOOL_OPTIONS`, `MAVEN_OPTS`, `GIT_*`, `NPM_CONFIG_*`,
  `DOTNET_*`, `CORECLR_*` and similar;
- it must not change which TLS peers a program trusts or redirect client/tool
  configuration or command execution: `NODE_TLS_REJECT_UNAUTHORIZED`,
  `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `OPENSSL_*`,
  `PIP_*`, `CURL_*`, `WGETRC`, `XDG_*`, `EDITOR`, `VISUAL`, `BROWSER`,
  `MANPAGER`, `*_CA_BUNDLE`, `*_CA_CERTS`, `*_ASKPASS` and similar;
- it must not look like a credential: `TOKEN`, `SECRET`, `PASSWORD`, `API_KEY`,
  `ACCESS_KEY` and the other names that the extension pass-through already
  refuses, alone or after a `_`.

Proxy variables such as `HTTP_PROXY` are accepted, because a host may need a
proxy for each customer. An operator who lists one lets the host choose where
the traffic of its commands goes.

The Worker composes the shared untrusted-subprocess key policy in
`packages/core` (shared with `shared-env-keys.ts`) and applies the same rule
again to every name it receives. Java and TypeScript test their implementations
against one shared fixture file, and TypeScript asserts that every shared
untrusted-subprocess key is pinned in that fixture so the two rules cannot
drift apart.

### 2. Public API

`POST /v1/agents/sessions` accepts an optional `environment` object:

```json
{ "agent_id": "qwen-code", "environment": { "PROJECT_ID": "alpha" } }
```

`GET /v1/agents/sessions/{sessionId}/environment` returns the Session's values:

```json
{
  "object": "agent.session.environment",
  "session_id": "…",
  "revision": 1,
  "environment": { "PROJECT_ID": "alpha" }
}
```

`PUT` on the same path replaces all values. It needs the Workspace `OPERATOR`
role, an `Idempotency-Key` header and the revision that the caller last read:

```json
{ "expected_revision": 1, "environment": { "PROJECT_ID": "beta" } }
```

`POST /v1/agents/sessions/{sessionId}/events` accepts an optional `environment`
on `agent.session.input.message`. It applies to that Turn only:

```json
{
  "type": "agent.session.input.message",
  "input": [{ "type": "input_text", "text": "…" }],
  "environment": { "RESOURCE_GROUP_ID": "rg2" }
}
```

Deletion rules:

| Where          | Omitted key                 | `null`                | String        |
| -------------- | --------------------------- | --------------------- | ------------- |
| Session `PUT`  | cleared                     | refused               | set           |
| Turn override  | the Session's value is used | removed for this Turn | set this Turn |
| Session create | not set                     | refused               | set           |

`PUT` with `{}` clears everything. An empty object on create or on a message is
the same as leaving the field out.

Limits: 32 entries, 1,024 UTF-8 bytes per value, 8,192 bytes for the names and
values that are set. A removal does not count towards the last limit. The result
of the Session's values and a Turn override must respect the limits too. Values must be well-formed text without control characters. An empty
string is a value, not a deletion.

Errors never repeat a value:

| Code                                  | Status | Meaning                                                 |
| ------------------------------------- | ------ | ------------------------------------------------------- |
| `invalid_shell_environment`           | 400    | wrong type, too large, or a control character           |
| `shell_environment_key_not_allowed`   | 400    | the name is not in the allowlist                        |
| `shell_environment_revision_conflict` | 409    | another change was made first                           |
| `unsupported_feature`                 | 409    | feature off, no Shell in the Session, or an old Harness |

A creation request without a Workspace has no Shell, so it answers
`unsupported_feature` with status 400. An `environment` on an event other than a
message answers `invalid_request`. A child Session refuses `PUT`, because its
values come from the parent.

The Turn override is part of the request digest, but only when it is present, so
existing idempotency keys keep their digests.

### 3. Which value wins

From lowest to highest:

1. the Worker's own environment;
2. extension package settings (extension Shell only);
3. the Session's values;
4. the Turn override;
5. variables that the runtime owns, such as `QWEN_CODE_SESSION_ID` and `TERM`.

Once a Session has had values, or a Turn has an override, the feature manages
every allowlisted name for that Turn. A managed name without a value is removed
from the child, even when the Worker itself has a variable of that name.
Otherwise "cleared" would show the Worker's value instead of "unset". A Session
that never used the feature still shows the Worker's variables, as today.

### 4. Storage and binding to the Turn

Migration `V17__managed_shell_environment.sql` adds:

- `ma_session.shell_environment_json` (null: never used) and
  `ma_session.shell_environment_revision`;
- `ma_turn.shell_environment_json`, the frozen result.

The migration is not marked as compatible. An older server would accept Turns
and drop their values without any sign.

The Turn's result is computed in the admission transaction, after the Session
row is locked. It uses the allowlist of that moment, so removing a name from the
setting takes effect with the next Turn. The result is a map from name to a
string or `null`, where `null` means "remove from the child". A change made
after the commit affects only later Turns.

The Harness receives the map as `shellEnvironment` in the prompt request and
stores it in the Turn's admission record. A repeated request with a different
map is refused. Approval, retry and recovery read the stored record.

Two kinds of Turns have no such request:

- **Wake Turns** (a background Shell finished, a monitor line, a schedule) are
  started by the Harness. The Harness asks the server for the values with the
  Turn's input ID. The server answers with the Session's current values and
  stores this answer as a receipt in the same transaction. A later question for
  the same input ID gets the stored answer, so a recovered wake Turn keeps its
  values. The Harness asks only when its writer grant says that the feature is
  on.
- **Child agents and workflow children** take the values of the parent Turn that
  launched them. The Harness writes them into the launch record, and the server
  copies them to the new child Session. A later change in the parent does not
  reach a running child. A message to a completed child starts a new child run;
  that is a launch too, so it takes the values of the Turn that sends the
  message.

### 5. Delivery to the Shell child

The Harness adds a private field `managedEnvironment` to the input of
`run_shell_command` and `monitor` before it computes the input digest. The field
is therefore covered by the same digest, reservation and recovery rules as the
command itself. A model or a Hook cannot set it: a call that contains the name is
refused. A `!{…}` command of an extension gets the field after its Hooks have
run, in the saved input record that the Broker compares with the request.

The Worker removes the field from the tool parameters, checks it, and binds it
to the call with `AsyncLocalStorage`. The code that builds a child environment
applies it for foreground, PTY, background, monitor and extension children.
`process.env` of the Worker is never changed.

### 6. Mixed versions

| Old part | What happens                                                                                                                                                                                                                         |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Harness  | It does not advertise `shell-environment/1`. The server refuses the setting, and does not hand a Session with values, or with an active Turn that has values, to this Harness.                                                       |
| Worker   | The Broker adds `shellEnvironment: true` next to the input. The request format is closed, so an old Worker answers 400 before it starts anything. The Broker settles the call as `not_started` with `shell_environment_unsupported`. |

A Worker that knows the marker sends the header
`X-Qwen-Managed-Shell-Environment` with each answer to a tool request. Its own
400 answers therefore keep their reason; only a 400 without the header means
"unsupported". On the measured protocol the Broker adds the result digest that
an old Worker did not send, because a measured result cannot be acknowledged
without it.

An old Worker also refuses a `!{…}` step that has the field, because it accepts
only `command` and `timeout` there.

Without the marker an old Worker would ignore the unknown field and run the
command with the wrong values. Requests without values carry no marker.

### 7. Where values must not appear

| Surface                                   | Rule                                                          |
| ----------------------------------------- | ------------------------------------------------------------- |
| Model prompt, tool call in the transcript | The model's original arguments are shown, not the bound input |
| Approval preview                          | The field is removed before the preview is built              |
| Approval classifier                       | The field is removed before the request                       |
| Hooks                                     | Hooks receive the model's arguments                           |
| Telemetry spans                           | Spans use the model's arguments                               |
| Logs and errors                           | Only names appear, never values                               |
| Session events                            | No event is published for a change                            |

A command can still print a value, and its output is then handled like any other
output. This is why the feature is not for secrets.

## Design decisions and rationale

- **Freeze at admission, not at the Shell call.** Reading the current values at
  each call would let one Turn run two commands for two different projects.
- **Compute the result with the current allowlist.** Copying the stored values
  alone would need no extra SQL, but a name that the operator has removed would
  still be delivered. The extra read and update run only when the setting is not
  empty.
- **A receipt for wake Turns.** The existing receipt table already gives
  "first answer wins" semantics. A new journal record would need a new format in
  both languages.
- **Values inside the tool input.** A separate field next to the input would not
  be covered by the input digest, and each saved copy of a call would need
  a second field.
- **`PUT` replaces the whole map.** A host always knows the full set. A partial
  update would need a second way to express deletion.

## Constraints and risks

- Rolling back to a server without V17 is refused by the schema check. The
  feature can be turned off by emptying the setting instead.
- With the setting enabled, each Turn admission adds one read, and one update
  when values exist. Each wake Turn adds one request and one receipt.
- A wake Turn that started while the setting was empty, and is recovered after
  an operator filled it, takes the Session's values from then on. The Harness
  did not ask for values while the feature was off, so no answer was stored.
- An external Worker must be upgraded before the setting is enabled. Until then
  Shell calls of Sessions with values fail as `not_started`; other Sessions are
  not affected.

## Validation plan

- Shared fixture for accepted and refused names in Java and TypeScript.
- Java: create, read, replace, clear, conflict, replay, role checks, freezing at
  admission, a changed allowlist, wake receipt, inheritance by child agents and
  workflow children, preview without the field, `not_started` for an old Worker,
  the reason of a newer Worker's refusal.
- Harness: parsing, replay with a different map, recovery, wake Turns, launch
  records of child agents, continuations and workflows, refusal of a
  model-supplied field, classifier input.
- Worker with real child processes: foreground, PTY, background, monitor and
  extension Shell; removal of a variable that the Worker has; two Sessions at
  the same time; unchanged `process.env`.
- The complete scenario of the issue through the server, Harness and Worker,
  with a Turn that another Harness takes over while it waits for approval.

## Acceptance criteria

`printf '%s/%s\n' "${PROJECT_ID-unset}" "${RESOURCE_GROUP_ID-unset}"` prints:

| Step                                              | Output        |
| ------------------------------------------------- | ------------- |
| Session values `alpha`, `rg1`                     | `alpha/rg1`   |
| One Turn overrides the resource group with `rg2`  | `alpha/rg2`   |
| Next Turn                                         | `alpha/rg1`   |
| Project changed to `beta`, resource group cleared | `beta/unset`  |
| Another Session at the same time                  | `gamma/rg3`   |
| All cleared, Session resumed after idling         | `unset/unset` |

In addition, a change made while a Turn waits for approval does not affect that
Turn, disallowed names are refused, and requests without `environment` keep
their stored and transmitted form.
