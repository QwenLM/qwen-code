# The Session's model for Turns that the Hosted Harness starts itself

[English](2026-12-31-managed-wake-model-selection.md) | [简体中文](2026-12-31-managed-wake-model-selection.zh-CN.md)

Status: proposed, implemented in the same change. Issue:
[#23483](https://github.com/QwenLM/qwen-code/issues/23483). Related:
[Direct model selection](2026-12-29-managed-direct-model-selection.md) (#23212),
[Thinking off](2026-12-28-managed-model-thinking-off.md) (#22945), and
[Host instructions](2026-12-30-managed-host-instructions.md) (#23209), which
added the query that this design extends.

## Problem and current behavior

A Session can select a model, a thinking effort or "off", and with them a context
window. The control plane sends the selection with each prompt. The Harness also
starts Turns itself: for a finished background Shell, a monitor line, an
automation, a `/loop` wakeup, a channel input, a child's result, a message from
another Session or a PR event. These **wake Turns** have no prompt request, so
they get no selection and run on the model of the agent definition or on the
deployment default. The consequences are:

- A user who turned thinking off is billed for thinking in wake Turns, also when
  the model name is the same.
- A child that a wake Turn launches can fail with `model_unavailable`. It inherits
  the Session's effort, but its provider pin was captured without that effort.
- Compaction uses the window of the wrong model, and usage is reported for it.
- The safety review of a `/loop` prompt runs on the wrong model too.

There is a second problem in the same place. The Harness reads the settings of a
wake Turn after it has started the Turn. If the server cannot answer at that
moment, the Turn ends with an error, its input is used up, and the whole Session
is blocked. This already happens with Shell variables, host instructions and
disabled Skills.

## Goals and scope boundaries

- A wake Turn runs with the Session's selection: model, window, effort including
  `"none"`, and reasoning declaration.
- The selection is frozen when the wake Turn first reads it. It stays the same
  through tool calls, approvals, a recovery on another Harness and child launches.
- If the Session may no longer use the model, that Turn ends with
  `model_unavailable`. It never runs on another model, and later Turns still run.
- A server that cannot answer for a moment delays the wake Turn and nothing else.
- Old and new servers and Harnesses can run together.

Out of scope:

- **Prompt Hooks that run outside a Turn**, such as at Session start or end. They
  have no Turn that a selection could be frozen for, so they need their own rules.
- **The `/loop` review in a child Session.** The child's model is tied to an
  endpoint that the review cannot select. It stays on the definition's model.
- Sessions with an immutable `model_config`. Wake Turns already use it.
- A database migration or a change to a public API.

## Proposed solution

### 1. One query for everything that is frozen for a wake Turn

`turn-settings:query` already answers Shell variables, host instructions and
disabled Skills. It gets an optional request field and two answer members:

```json
{
  "workspaceId": "ws",
  "writerId": "…",
  "writerGeneration": 3,
  "inputId": "loop:1",
  "modelSelection": true
}
```

```json
{
  "modelSelection": {
    "modelId": "model-b",
    "revision": 2,
    "reasoningEffort": "none",
    "…": "…"
  }
}
```

```json
{ "modelUnavailable": true }
```

`modelSelection` has the same form as in a prompt request. Without a selection,
both members are absent, and the Turn runs as it does today.

A refusal is part of a successful answer and not a `409`, because the other
settings are still valid, and because the Harness must not confuse it with a
conflict about the writer.

### 2. Which selection a wake Turn gets

The server resolves the selection in the transaction that checks the writer, with
the Session row locked. No user stands behind a wake Turn, so the rule depends on
how the model was selected:

| Selection                     | Rule                                                                                                                                                                                               |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| From a static or host catalog | The catalog must offer the model to the **owner** of the Session (or to its creator, if it has no owner) and must still support the effort. Window and declaration are refreshed, as for a prompt. |
| Direct, through the Java API  | The stored selection is used. Its grant stays valid until the host selects again.                                                                                                                  |
| In a child Session            | The stored selection is used. It was fixed at the launch and can name a model that no catalog lists.                                                                                               |

The first rule is strict on purpose. If user B selects a model that the catalog
offers only to B, in a Session that A owns, B's prompts work and wake Turns end
with `model_unavailable`. The server cannot know whether B still stands behind
work that starts hours later, and the owner is the actor whom the Session's
unattended work belongs to.

### 3. Freezing

The first answer for an input ID is saved as a receipt, as for the other settings,
also when the Session has no selection. A Turn that waits for an approval
therefore does not change its model when the user selects one. A refusal is not
saved, because it ends the Turn.

A child that a wake Turn launches takes the selection from that receipt. Without a
receipt, which means the Harness is older, the child takes the current selection
of the Session, as today.

After a crash that cannot be resumed, the Harness continues in a new Turn with a
new input ID. That Turn reads the current selection.

### 4. The Harness

The Harness reads the settings **before** it starts a wake Turn or resumes one,
and keeps the answer for that Turn. Everything in the Turn uses this one answer.

- **The server cannot answer** (transport error, `429`, `5xx`): nothing has been
  written, so the scheduler tries again after its usual delay. The input stays
  pending. The Harness logs this once per Turn.
- **The model is not available**: the Turn starts and ends with the stop reason
  `model_unavailable`, as for a prompt. The next input runs.
- **Any other failure** is reported by the Turn, as today.

The review of a `/loop` prompt uses the selection of the Turn that runs the
prompt. If the model is not available, the review is unavailable and the unreviewed
text is held back; the Turn itself then ends with `model_unavailable`. A loop
whose Turn ends this way is not scheduled again, as with any other error.

### 5. Compatibility

The writer grant gets the flag `wakeModelSelection`. A new server always sets it,
independently of the switches of the other settings.

| Server | Harness | Result                                                                                                |
| ------ | ------- | ----------------------------------------------------------------------------------------------------- |
| old    | new     | No flag. The Harness does not ask, and wake Turns run as today.                                       |
| new    | old     | The Harness ignores the flag and does not send the field. No receipt is written, and nothing changes. |
| new    | new     | Wake Turns use the selection.                                                                         |

The field is needed in the request because an old Harness cannot act on a refusal.
If an old Harness started a wake Turn and a new one recovers it, the selection is
frozen at the recovery.

## Design decisions and rationale

- **Extend the query instead of adding one.** A separate query would add a request
  to each wake Turn. The issue names the `409` as an argument for a separate one;
  a member in the answer removes that argument.
- **Freeze at the first read, not when the input is written.** The Harness writes
  the input, often while the server is not involved. Freezing there would need a
  new field in every kind of wake input, and old inputs would not have it.
- **Reuse the receipt table.** It already stores one answer per input for the other
  settings, and it needs no migration.
- **End the Turn instead of retrying a refusal.** A model that was removed usually
  does not come back. Retrying would hold up all later wake Turns of the Session.

## Constraints and risks

- **Wake Turns become stricter.** A wake Turn that ran on the default model until
  now ends with `model_unavailable` if the owner may not use the selected model.
- **Cost and behavior change** for Sessions that selected a model: their wake Turns
  now run on it.
- **A long outage delays wake Turns** until the server answers. Until now they
  failed and blocked the Session.
- **One more write per wake Turn**: the receipt, also when no other setting is on.
  It is written in the same transaction as the check of the writer.

## Validation plan and acceptance criteria

The implementation is complete when:

1. **Selection.** Wake Turns send the selected model, window, effort and declaration,
   including `"none"`, for a catalog and for a direct selection.
2. **Freezing.** Changing the model after the first read changes neither that Turn,
   nor its resumption after an approval, nor a child that it launches. The next wake
   Turn uses the new model. This is checked on H2 and on MySQL.
3. **Refusal.** A model that the catalog no longer offers to the owner ends the Turn
   with `model_unavailable`. No model request is sent, and the next Turn runs.
4. **Outage.** One failed read, by transport error or `503`, delays the Turn. It then
   completes, and the Session is not blocked. The test fails without the change.
5. **`/loop`.** The review runs on the selected model with its effort.
6. **Compatibility.** Without the flag, no field is sent. Without the field, no receipt
   is written and the answer is the one of today.
