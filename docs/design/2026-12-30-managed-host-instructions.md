# Session and Turn instructions supplied by the host of a Managed Agent

[English](2026-12-30-managed-host-instructions.md) | [简体中文](2026-12-30-managed-host-instructions.zh-CN.md)

Status: proposed, implemented in the same change. Issue:
[#23209](https://github.com/QwenLM/qwen-code/issues/23209). Related:
[Shell environment variables](2026-12-27-managed-shell-environment.md) (#22813),
[Hosted instructions](2026-12-10-hosted-managed-instructions.md), and
[#23221](https://github.com/QwenLM/qwen-code/issues/23221) (disabled Skills).

## Problem and current behavior

A host such as a data platform knows facts and rules that the model needs, for
example the current project, the rules that apply there, and the console URL for
links. They differ between Sessions and can change between two Turns of one
Session. No existing channel fits:

- **`AgentDefinition.instructions`** are part of the definition. Each user or
  project would need its own definition.
- **User and Workspace instructions** are pinned when the Harness first creates
  the Session. A later change reaches only new Sessions, and it reaches all of
  them, not one.
- **Text in the user message** stays in the history, so after a switch the model
  still sees the old project's rules. The user sees the text too, and Turns that
  the host does not submit never get it.
- **A `UserPromptSubmit` Hook** can add context, but the host cannot say which
  exact text belongs to an admitted Turn.

#22813 solved the same lifecycle problem for Shell variables: a Session default,
an override for one Turn, and a result that is frozen when the Turn is admitted.
This design reuses that lifecycle for text that goes to the model.

## Goals and scope boundaries

- A host can set, replace and clear additional instructions of a Session, and
  replace or suppress them for one Turn.
- Every main model request of a Turn carries the text that was in effect when the
  Turn was admitted, also after a tool call, an approval, a retry or a recovery
  on another Harness.
- The user message, user instructions, Workspace instructions and the
  `AgentDefinition` do not change.
- Callers that do not use the feature see no change: no new payload field, no new
  SQL statement while the feature is off, and unchanged digests.

Out of scope:

- Secrets. The text is stored without encryption, and the model can repeat it.
- Access control through this text. It guides the model and enforces nothing.
- A value per queued user message. A queued message that starts a Turn uses the
  Session's text at that moment. One that joins a running Turn uses that Turn's
  text.
- A field in the Web Shell, ACP or user-message queue APIs, and a Web Shell
  screen. Turns submitted there use the Session's text.
- `qwen serve` outside the Hosted Harness.
- Disabling Skills (#23221). Only the internal query in section 5 is shared.

## Proposed solution

### 1. Switch and access

`qwen.managed-agent.host-instructions-enabled` turns the feature on. It is
`false` by default.

Setting the text needs the same right as sending a message to the Session: the
Workspace `OPERATOR` role, or, for a Session without a Workspace, a caller that
can see the Session. Everyone who can read the Session can read the text.

The server knows a tenant and an actor. It cannot tell a host from an end user
who calls the public API directly with the same identity. The text is therefore
read-only for end users only if the host does not give them direct access to
these routes. The operator documentation must say so.

The feature needs neither a Shell nor a Workspace, unlike Shell variables.

### 2. Public API

`POST /v1/agents/sessions` accepts an optional `additional_instructions` string:

```json
{ "agent_id": "qwen-code", "additional_instructions": "Current project: alpha" }
```

`GET /v1/agents/sessions/{sessionId}/instructions` returns the Session's text:

```json
{
  "object": "agent.session.instructions",
  "session_id": "…",
  "revision": 1,
  "additional_instructions": "Current project: alpha"
}
```

A Session that never had a text answers revision `0` and an empty string.

`PUT` on the same path replaces the text. It needs an `Idempotency-Key` header
and the revision that the caller last read:

```json
{ "expected_revision": 1, "additional_instructions": "Current project: beta" }
```

`POST /v1/agents/sessions/{sessionId}/events` accepts the field on
`agent.session.input.message`. It applies to that Turn only:

```json
{
  "type": "agent.session.input.message",
  "input": [{ "type": "input_text", "text": "…" }],
  "additional_instructions": "Current project: gamma"
}
```

| Where          | Omitted                    | `""`                  | Text               | `null`  |
| -------------- | -------------------------- | --------------------- | ------------------ | ------- |
| Session create | no text                    | no text               | set                | refused |
| Session `PUT`  | refused                    | cleared               | set                | refused |
| Turn           | the Session's text, if any | no text for this Turn | used for this Turn | refused |

A Turn's text replaces the Session's text as a whole. The two are never joined.

A text has at most 65,536 UTF-8 bytes, like every other instruction layer, and
must be well-formed Unicode without NUL. The limit is separate from the limits
for the user message and for Shell variables. The text is never cut.

Errors never repeat the text:

| Code                                        | Status | Meaning                                                 |
| ------------------------------------------- | ------ | ------------------------------------------------------- |
| `invalid_request`                           | 400    | not a string, bad characters, or not on a message event |
| `instructions_too_large`                    | 413    | more than 65,536 bytes                                  |
| `additional_instructions_revision_conflict` | 409    | another change was made first                           |
| `unsupported_feature`                       | 409    | feature off, or a Harness without support               |

A child Session answers `PUT` with `unsupported_feature`, because its text comes
from its parent.

The field is part of the request digest, but only when it is present, so existing
idempotency keys keep their digests. This includes a Turn with `""`.

### 3. Storage

The text is stored once per Session and content, as an immutable Session resource
of the new kind `managed-host-instructions`. Its identity contains the SHA-256 of
the text, like the resources of the user and Workspace layers. Everything else
stores or sends a reference (resource ID, kind, length and digest), not the text.

Migration `V21__managed_host_instructions.sql` adds:

- `ma_session.host_instructions_resource_id` (null: no text) and
  `ma_session.host_instructions_revision` (zero: never used);
- `ma_turn.host_instructions_resource_id`, the frozen result (null: no text).

The migration is not marked as compatible. An older server would accept Turns and
drop their text without any sign.

The receipt of a `PUT` stores the revision and the resource ID. A replay reads
the text of that revision from the resource.

The new kind must be registered wherever the kinds of the existing instruction
layers are listed: the size limit and publication on the server, the recovery
reader on the server, and the reference parser and recovery session on the
Harness. Recovery already follows references inside an admission record.

### 4. Binding to the Turn

The admission transaction computes the Turn's result after it has locked the
Session row: the Turn's own text if the field is present, otherwise the Session's
text. A new text is published in the same transaction. A `PUT` that commits later
affects only later Turns.

The Harness receives the reference as `hostInstructionsRef` in the prompt request
and stores it in the Turn's admission record. A repeated request with a different
reference is refused with `hosted_prompt_conflict`. Approval, retry and recovery
read the stored record.

If the operator turns the feature off, Turns admitted later get no text. Turns
that were already admitted keep theirs, and the Session's text stays stored.
Wake Turns are the exception; see section 5.

### 5. Turns that the host does not submit

**Wake Turns** (a background Shell finished, a monitor line, a schedule) are
started by the Harness, which must ask the server for their settings. For Shell
variables it uses `shell-environment:query`. A second query per feature would add
one request per wake Turn each time, so this design adds one shared query,
`turn-settings:query`, that answers everything that is frozen for the Turn:

```json
{
  "shellEnvironment": { "PROJECT_ID": "alpha" },
  "hostInstructionsRef": { "resourceId": "…", "…": "…" }
}
```

- A member is left out when its feature is off or has no value.
- Nothing is read or saved for a feature that is off. A wake Turn asks again when
  it is recovered, so if the operator changes the switch in between, the
  recovered Turn can lose its text or get one.
- The first answer for an input ID is saved and repeated. Each feature keeps its
  own receipt, and all of them are written in one transaction. Shell variables
  keep the receipt they use today, so a wake Turn that a v0.35.0 Harness started
  keeps its values when a newer Harness recovers it.
- The writer grant gets a flag, `turnSettings`, when at least one feature is on.
  A Harness that sees it uses the shared query. Without it, the Harness uses
  `shell-environment:query`, as today.
- `shell-environment:query` stays, because v0.35.0 has it.

#23221 can add a member to this answer. Its storage, revision and public API stay
separate from this design.

**Child agents, team members and workflow children** take the text of the parent
Turn that launched them. The Harness writes the reference into the launch record.
The server reads the text from the parent's resources and publishes it as the new
child's own resource and Session text, in the transaction that creates the child.
A later change in the parent does not reach a running child. A message to a
completed child starts a new child run, which takes the text of the Turn that
sends the message.

### 6. Place in the model request

The Harness adds the text as the last layer of the instructions in the system
prompt:

```
agent → extension → Skill catalog → plan mode → todo
  → user → Workspace → additional
```

It gets the heading `# Additional instructions`. A workflow Turn has the user,
Workspace and additional layers, in this order. The attached Session keeps the
last text by reference, so an unchanged text is not read again for each Turn.

| Model request                                     | Has the text                           |
| ------------------------------------------------- | -------------------------------------- |
| Main conversation, all rounds of the Turn         | yes                                    |
| Request repeated from a saved snapshot            | yes, the snapshot already contains it  |
| `agent()` calls of a workflow                     | yes                                    |
| Compaction inside a Turn that reuses its prompt   | yes, it sends the Turn's system prompt |
| Compaction that a user or the API starts          | no, it belongs to no Turn              |
| Permission classifier, prompt Hooks, `btw`, recap | no, they use their own system prompts  |

The classifier does not see the text, so the text cannot approve a command.

### 7. Where the text may appear

| Surface                                | Rule                                                     |
| -------------------------------------- | -------------------------------------------------------- |
| Transcript and Session events          | Not shown; no event for a change                         |
| Context usage                          | One entry, `Additional instructions`, with a token count |
| Hook input                             | Not passed                                               |
| Shell variables                        | Never copied in either direction                         |
| Logs and errors                        | Only sizes, revisions and digests                        |
| Telemetry with default settings        | Not present                                              |
| Telemetry or request logs with content | Present, as part of the system prompt                    |
| Saved model request snapshots          | Present; deleted with the Session                        |

An operator who sets `includeSensitiveSpanAttributes`, or turns on logging of
model requests, records the whole system prompt. This feature does not change
that. Removing one layer from those records would make them differ from what was
sent.

### 8. Mixed versions

A Harness that supports the feature advertises `host-instructions/1`.

| Old part        | What happens                                                                                                                                   |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Harness         | The server refuses the field and the `PUT`. It does not hand over a Session with a text, or with an active Turn that has one, to this Harness. |
| Server          | It does not send `turnSettings` or `hostInstructionsRef`, so a new Harness behaves as today.                                                   |
| External Worker | Not affected. No Worker request changes.                                                                                                       |

## Design decisions and rationale

- **References instead of copies.** #22813 copies the values into the Turn row,
  the prompt request, the admission record, the receipt and the launch record.
  That works for 8 KiB. A launch record is limited to 32 KiB including the
  child's prompt, so a text of up to 64 KiB does not fit. References also leave
  fewer places where the text could leak.
- **In the system prompt, not in a message.** A text in a message either stays in
  the history, where an old project's rules remain, or moves to the newest
  message each Turn, which changes the cached prefix each Turn. The system prompt
  changes only when the text changes.
- **Last layer.** The text is the most specific one and the one that changes most
  often. Everything before it stays the same after a switch.
- **`""` means none.** The user and Workspace layers already use it that way. A
  `null` is refused, because a caller could expect it to clear the text while a
  typical JSON library treats it as omitted.
- **An override for one Turn in the first version.** A Session default alone
  covers a project switch, but one question about another project would need two
  extra updates, and a wake Turn between them would get the wrong text.
- **One shared query, separate features.** Sharing the query saves requests.
  Sharing storage and revisions would make a change of the text conflict with a
  change of the disabled Skills.
- **A switch in addition to the role.** A host that does not know the feature
  should not expose it by upgrading.

## Constraints and risks

- **Prompt cache.** A change of the text changes the system prompt, so the
  provider's cached conversation after it is lost once. An override for one Turn
  costs this twice: for that Turn and for the next one.
- **Cost with the feature on.** Each Turn admission adds one read, one update
  when there is a text, and one insert when the text is new. A wake Turn adds one
  receipt.
- **Growth.** Each different text of a Session stays stored until the Session is
  deleted. A host that writes a timestamp into the text would create one resource
  per Turn. The documentation must advise against it.
- **Earlier answers.** The history can still mention the previous project, and a
  compaction inside a Turn can carry such facts into the summary. The text should
  state the current facts completely.
- **Conflicting layers.** The order does not force the model to prefer the last
  layer. The host must avoid contradicting the agent's instructions.
- **Rollback.** A server without V21 is refused by the schema check; turn the
  switch off instead. A v0.35.0 Harness cannot read the launch record of a child
  that got a text, so Harnesses must not be rolled back while such Sessions are
  in use.

## Implementation steps

One change contains this design and the whole implementation:

1. Main path: migration, API, storage, binding at admission, prompt request,
   system prompt, approval and recovery.
2. Wake Turns with the shared query, child agents, team members and workflow
   children.
3. The capability `host-instructions/1`, and the operator and API documentation.

The capability must not ship before parts 1 and 2. Otherwise wake Turns and
children would run without the text and without any sign.

## Validation plan

- Java: create, read, replace, clear, conflict, replay, role checks, a Session
  without a Workspace, the size limit in bytes, `null`, malformed text, the switch
  turned off between two Turns, freezing at admission against a parallel `PUT`,
  and unchanged digests without the field.
- Java against MySQL: the migration, and parallel `PUT` and Turn admission.
- Harness: one occurrence of the text and its position, replay with a different
  reference, recovery, the shared query and the old one, workflow requests, and no
  text in classifier, Hook, `btw` and recap requests.
- Wake Turns: the first answer is kept after a `PUT`, and a wake Turn bound
  through `shell-environment:query` keeps its variables through the shared query.
- Children: a child launched under an override, a parent change while the child
  runs, and a message to a completed child.
- End to end through the server and two Harnesses, with the model requests
  captured, for every row of the acceptance table.

## Acceptance criteria

Sessions A and B use the same agent definition on one Harness. The captured model
requests contain:

| Step                                                                                        | Host text                              |
| ------------------------------------------------------------------------------------------- | -------------------------------------- |
| A starts with Alpha and B with Beta, at the same time                                       | A only Alpha, B only Beta              |
| One Turn of A overrides with Gamma, then a Turn without the field                           | Gamma, then Alpha                      |
| A waits for approval, its text changes to Delta, and another Harness takes over             | the waiting Turn Alpha, the next Delta |
| One Turn of A with `""`, then the Session text is cleared                                   | none for that Turn and later ones      |
| A wake Turn is bound, then the Session text changes, then another Harness recovers the Turn | the text from the first binding        |
| A Turn with an override launches a child agent                                              | the child has the override's text      |

In addition:

- The text appears exactly once per request, and no request contains the text of
  another Session or an earlier Turn's text as host text.
- The definition digest stays the same.
- A value that is set only as a Shell variable never appears in a model request
  on its own.
- With default settings, the text appears in no log and no telemetry.
- Requests without the field keep their stored and transmitted form.
