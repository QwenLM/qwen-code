# Disabling Skills for a Session or one Turn of a Managed Agent

[English](2026-12-30-managed-disabled-skills.md) | [简体中文](2026-12-30-managed-disabled-skills.zh-CN.md)

Status: proposed, implemented in the same change. Issue:
[#23221](https://github.com/QwenLM/qwen-code/issues/23221), phase 1. Related:
[Host instructions](2026-12-30-managed-host-instructions.md) (#23209),
[Shell environment variables](2026-12-27-managed-shell-environment.md) (#22813),
and [Extension `skillStates` defaults](2026-12-14-managed-extension-skill-states.md).

## Problem and current behavior

Many users share one read-only `AgentDefinition`. A user may want to turn off
Skills that do not fit, without a definition of their own.

The Harness builds one Skill catalog per Session, from the definition or the
Session's own `skills`, the installed Extensions, and the server's `loop` Skill.
The catalog decides what the model sees in the prompt, which names the `skill`
tool accepts, and which `/name` a user can type. It is fixed for the Session,
except when Extensions change. Nothing narrows it for one user or one Turn:

- An instruction such as "do not use Skill X" (#23209) still advertises X, still
  costs tokens, and does not stop the call.
- `skillStates` in an Extension manifest applies to everyone who installs it.
- A definition per user changes the digest and loses shared prewarming.

## Goals and scope boundaries

- A host can set, replace and clear a list of disabled Skills for a Session, and
  replace or suppress the list for one Turn.
- A disabled Skill is not advertised, and a call to it is refused without loading
  its text.
- The list is frozen when the Turn is admitted. It stays the same through tool
  calls, approvals, retries and a recovery on another Harness.
- The `AgentDefinition`, its digest, Extensions and Workspace files do not change.
- Callers that do not use the feature see no change, as for #23209.

Out of scope:

- **Inline Skills (phase 2 of the issue).** Session creation already accepts
  `skills` with a name, a description and a Markdown body, visible only in that
  Session. Changing them later or per Turn needs its own rules for size, name
  collisions and recovery, and can be added as a separate field.
- **Access control.** The files of a disabled Skill stay readable with the file
  and Shell tools.
- **Text that is already in the conversation.** A Skill that was loaded in an
  earlier Turn stays in the history.
- Fields in the Web Shell, ACP or user-message queue APIs, and a Web Shell screen
  to edit the list. Turns submitted there use the Session's list.
- `qwen serve` outside the Hosted Harness.

## Proposed solution

### 1. Lifecycle

The lifecycle is the one of #23209, and only the differences are described here:
the switch, the access rules, idempotency, freezing in the admission transaction,
and the shared query for Turns that the Harness starts are the same.

`qwen.managed-agent.skill-disabling-enabled` turns the feature on. It is `false`
by default.

### 2. Public API

`POST /v1/agents/sessions` and the `agent.session.input.message` event accept an
optional array `disabled_skills`:

```json
{ "agent_id": "qwen-code", "disabled_skills": ["loop", "data-tools:export"] }
```

`GET /v1/agents/sessions/{sessionId}/disabled-skills` returns the Session's list.
A Session that never had one answers revision `0` and an empty array.

```json
{
  "object": "agent.session.disabled_skills",
  "session_id": "…",
  "revision": 1,
  "disabled_skills": ["data-tools:export", "loop"]
}
```

`PUT` on the same path replaces the list. It needs an `Idempotency-Key` header:

```json
{ "expected_revision": 1, "disabled_skills": ["loop"] }
```

| Where          | Omitted                    | `[]`                        | Names              | `null`  |
| -------------- | -------------------------- | --------------------------- | ------------------ | ------- |
| Session create | nothing disabled           | nothing disabled            | set                | refused |
| Session `PUT`  | refused                    | cleared                     | set                | refused |
| Turn           | the Session's list, if any | nothing disabled, this Turn | used for this Turn | refused |

A Turn's list replaces the Session's list. The two are never merged.

A list has at most 128 names. A name has at most 128 UTF-8 bytes and only the
characters that Skill names allow. All names together have at most 8,192 bytes.
The server sorts the list and drops duplicates.

A name that matches no Skill is accepted, because Extensions can be installed
later and a stored user preference can be older than the agent. It has no effect.

| Code                                | Status | Meaning                                              |
| ----------------------------------- | ------ | ---------------------------------------------------- |
| `invalid_request`                   | 400    | not such an array, over a limit, or on another event |
| `disabled_skills_revision_conflict` | 409    | another change was made first                        |
| `unsupported_feature`               | 409    | feature off, a child, or a Harness without support   |

`GET /v1/agents/sessions/{sessionId}/skills` and the Web Shell's Skill menu leave
out the Skills in the Session's list, as they already do for Skills that an
Extension turns off by default.

### 3. Which Skills a name matches

The rule is the one that the local `skills.disabled` setting uses:

- A name matches the Skill's name in the catalog. For an Extension Skill this is
  `<extension>:<skill>`.
- A name also matches the part after `<extension>:`, so `export` disables the
  direct Skill `export` and the Extension Skill `data-tools:export`.
- Upper and lower case do not matter.

The same rule applies to Extension commands. The model sees them in the same
list and calls them with the same `skill` tool.

### 4. Effect on a Turn

The Harness derives the Turn's catalog from the Session's catalog and the frozen
list. Everything that belongs to the Turn uses this catalog:

| Part                                     | Effect of a disabled Skill                                |
| ---------------------------------------- | --------------------------------------------------------- |
| Skill list in the system prompt          | not listed                                                |
| Declaration of the `skill` tool          | not in the accepted names; no tool if no Skill is left    |
| Call by the model                        | refused: the Skill is disabled for this Turn              |
| `/name` typed by a user                  | treated as plain text, like any unknown name              |
| Tools that the loaded Skill pre-approved | need approval again while the Skill is disabled           |
| Interrupted call answered after a crash  | refused by the same rule, from the frozen list            |
| Context usage                            | does not count the Skill                                  |
| Compaction that a user or the API starts | belongs to no Turn, so its prompt still lists every Skill |
| Diagnostics of installed resources       | still lists the Skill, because it is installed            |

A call must be refused even when the list leaves no Skill and the `skill` tool is
not declared. Today a call to an undeclared tool ends the Turn. The model can
still make such a call, because it sees its earlier calls in the history, so this
case answers with the refusal instead. Since #22794, `ask_user_question` has the
same rule.

### 5. Storage and transport

The list is short, so its value is copied, like the Shell variables.

Migration `V25__managed_disabled_skills.sql` adds:

- `ma_session.disabled_skills_json` (null: none) and
  `ma_session.disabled_skills_revision` (zero: never used);
- `ma_turn.disabled_skills_json`, the frozen result (null: none).

The migration is not marked as compatible. An older server would admit Turns
without the list.

The list travels as `disabledSkills` in the prompt request, the Turn's admission
record, the answer of `turn-settings:query`, and the launch record of a child. It
is left out when it is empty. A repeated prompt request with a different list is
refused with `hosted_prompt_conflict`.

Child agents, team members and workflow children start with the list of the Turn
that launched them. A message to a completed child uses the list of the Turn that
sends the message.

The target Session of a
[cross-Workspace delegation](2026-12-29-managed-cross-workspace-delegation.md)
starts without a list, as it starts without the Shell environment variables.

### 6. Mixed versions

A Harness that supports the feature advertises `disabled-skills/1`.

| Old part        | What happens                                                                                                                                   |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Harness         | The server refuses the field and the `PUT`. It does not hand over a Session with a list, or with an active Turn that has one, to this Harness. |
| Server          | It does not send `disabledSkills`, so a new Harness behaves as today.                                                                          |
| External Worker | Not affected. No Worker request changes.                                                                                                       |

A host therefore never has to check whether a list was applied. Either it applies,
or the request fails.

## Design decisions and rationale

- **One catalog per Turn instead of checks at each use.** The catalog already
  decides about the prompt, the tool and `/name`. Filtering it once covers all of
  them, and code that uses the catalog later is covered too.
- **Bare names also match Extension Skills.** A host that lists `export` and still
  sees `data-tools:export` would think that the feature is broken. A list can only
  take something away, so matching too much is safer than matching too little. The
  cost is that a direct Skill cannot be disabled alone if an Extension has a Skill
  with the same name.
- **Values instead of a reference.** #23209 stores a reference because its text can
  be 64 KiB and a launch record is limited to 32 KiB. Here 8 KiB is enough for 128
  names of 64 bytes each.
- **Pre-approved tools are suspended too.** Without this, a Skill that is turned off
  would still let commands run without approval.
- **The refusal says "disabled".** The existing "not published for this Session"
  would be wrong, and a user could not explain it.
- **A separate revision.** A change of the list must not conflict with a change of
  the instructions.

## Constraints and risks

- **Prompt cache.** The Skill list is near the start of the system prompt, and the
  names are part of the tool declaration. A change of the list loses the provider's
  cached prompt once. An override for one Turn costs this twice. An unchanged list
  keeps the prompt identical.
- **Turning the switch off.** Turns admitted later get no list, so disabled Skills
  come back. The stored lists stay and apply again when the switch is on.
- **Compaction inside a Turn** can carry facts from an earlier loaded Skill into the
  summary.
- **Launch records.** Shell variables and this list can together take 16 KiB of the
  32 KiB of a launch record. A child with a very long prompt is then refused with
  the existing size error.
- **Rollback.** A server without V25 is refused by the schema check. A Harness
  without support cannot read the launch record of a child that got a list, so
  Harnesses must not be rolled back while such Sessions are in use.

## Implementation steps

One change contains this design and the whole implementation:

1. Migration, storage, API, binding at admission, and the prompt request.
2. The Turn's catalog in the Harness, for new, approved and recovered Turns, with
   the refusal and the suspended tools.
3. Wake Turns through the shared query, child agents, team members and workflow
   children.
4. The capability `disabled-skills/1`, the Skill read model, and the operator and
   API documentation.

The capability must not ship before parts 2 and 3.

## Validation plan

- Java: create, read, replace, clear, conflict, replay, role checks, limits, `null`,
  duplicates, a Session without a Workspace, the switch turned off between two
  Turns, unchanged digests without the field, and the Skill read model.
- Java against MySQL: the migration, and a parallel `PUT` and Turn admission.
- Harness: matching by both names and by case, the prompt and the declaration, the
  refusal with and without a remaining Skill, `/name`, Extension commands,
  suspended tools, recovery of an interrupted Skill call, and a replay with a
  different list.
- Wake Turns and children: the first answer is kept after a `PUT`, and a child
  launched under an override keeps the override's list.
- End to end through the server and two Harnesses, with the model requests captured,
  for every row of the acceptance table except the wake Turn. The Java and Harness
  tests cover that row, each on its own side of the shared query.

## Acceptance criteria

Sessions A and B use the same agent definition, with a direct Skill and an
Extension Skill, on one Harness:

| Step                                                                                | Expected result                                                |
| ----------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| A disables both Skills, B sends no list                                             | A's requests name neither Skill, B's name both                 |
| The model calls each Skill in A and in B                                            | A gets a refusal and the Turn goes on; B loads both            |
| One Turn of A disables only the direct Skill, then a Turn without the field         | only the direct Skill is missing, then both are                |
| A waits for approval, its list is cleared, and another Harness takes over           | the waiting Turn keeps the list, the next Turn has both Skills |
| A wake Turn is bound, then the list changes, then another Harness recovers the Turn | the list from the first binding                                |
| A Turn with an override launches a child agent                                      | the child has the override's list                              |

In addition, the definition digest stays the same, a refusal never contains text
of the Skill, and requests without the field keep their stored and transmitted
form.
