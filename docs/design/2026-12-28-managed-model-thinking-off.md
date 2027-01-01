# Thinking off for Managed Agent catalog models

[English](2026-12-28-managed-model-thinking-off.md) | [简体中文](2026-12-28-managed-model-thinking-off.zh-CN.md)

Status: implemented. [#23224](https://github.com/QwenLM/qwen-code/pull/23224) added the Harness side (sections 4 to 7). [Direct model selection](2026-12-29-managed-direct-model-selection.md) added the storage of section 3, sending the declaration, the copy to child Sessions and the readback of `"none"`. The change that sets this status added declarations in the catalog and `"none"` in requests (sections 1 and 2). Issue: [#22945](https://github.com/QwenLM/qwen-code/issues/22945), part 2. Extends [per-session reasoning effort](2026-12-22-managed-session-reasoning-effort.md).

## Problem and current state

A Managed Agent Session can select a catalog model and one of its effort tiers (`low` to `max`). It cannot turn thinking off, and a client cannot see which models allow that or which tier is the default.

Adding `"none"` to the accepted values is not enough. For a catalog model that is missing from the Harness settings, the Harness has to guess the request field from the model name and the host. The table shows what the current core sent to a local test gateway when thinking was turned off and nothing was declared:

| Model                 | Field sent for "off"                                                     |
| --------------------- | ------------------------------------------------------------------------ |
| `deepseek-v4.1-flash` | `enable_thinking: false`                                                 |
| `qwen3.7-plus`        | `chat_template_kwargs.enable_thinking: false`                            |
| `glm-5.2`             | **nothing**, so the model may keep thinking and no error is raised       |
| `kimi-k3`             | `reasoning_effort: "max"`: thinking is mandatory, and no error is raised |

Effort has the same weakness: for `qwen3.7-plus` and `glm-5.2` it is sent as a nested `reasoning` object, and the Harness cannot know whether the gateway reads that field.

`packages/core` already has a declaration that settles this per model, `capabilities.reasoning`. The host catalog cannot carry it. The declaration does not settle every case either. On the same test gateway, core sent nothing for "off" on the OpenAI Responses and Anthropic protocols, even with a declaration.

## Goals and scope

- A host can publish a reasoning declaration for a model in the dynamic catalog when the model is served over OpenAI Chat Completions.
- Clients can select `"none"` at creation and with `session-models/change`, and can read the default tier and whether thinking can be turned off.
- For the selected model, `"none"` either puts an explicit "off" field on the wire or fails. It is never dropped silently.
- A public child Session runs with the selection of the Turn that launched it, including `"none"`.
- Entries without a declaration behave exactly as today.

Out of scope:

- Declarations for models served over OpenAI Responses, Anthropic or Gemini. Supporting them first needs an explicit "off" field in core for each protocol.
- `"none"` in an explicit `model_config`, and declarations in the static `qwen.managed-agent.model-catalog`.
- A new Web Shell control. The Web Shell client only has to accept the new values.
- An effort control in ACP `configOptions`. ACP still offers models only, and a model change there resets the effort, now including `"none"`, to the default.
- A promise for models other than the selected one. See "Other models in the same Turn" under constraints.

## Proposed solution

### 1. Catalog declaration

A dynamic catalog entry takes an optional `reasoning` object. It is a strict subset of core's `capabilities.reasoning`:

```json
{
  "modelId": "qwen3.8-max",
  "reasoning": {
    "profile": "dashscope-effort",
    "efforts": ["low", "medium", "high", "xhigh", "max"],
    "defaultEffort": "xhigh"
  }
}
```

`profile` is required and names the request format. These six profiles are accepted:

| Profile              | Tiers | Field for "on"                               | Field for "off"                               |
| -------------------- | ----- | -------------------------------------------- | --------------------------------------------- |
| `openai-effort`      | yes   | `reasoning_effort: <tier>`                   | `reasoning_effort: "none"`                    |
| `dashscope-effort`   | yes   | `reasoning_effort: <tier>`                   | `reasoning_effort: "none"`                    |
| `openai-reasoning`   | yes   | `reasoning.effort: <tier>`                   | `reasoning.enabled: false`                    |
| `deepseek-openai`    | yes   | `thinking.type: "enabled"` and the tier      | `thinking.type: "disabled"`                   |
| `dashscope-thinking` | no    | `enable_thinking: true`                      | `enable_thinking: false`                      |
| `qwen-chat-template` | no    | `chat_template_kwargs.enable_thinking: true` | `chat_template_kwargs.enable_thinking: false` |

In a test of "off" with 14 model names per profile, core sent the field in the table for every name except `gpt-6-astra`, which it treats as always thinking (see section 5). "On" was tested with two names per profile.

- A profile with tiers requires `efforts` and `defaultEffort`, and `defaultEffort` must be in `efforts`. As in core, `efforts` has no duplicates. A profile without tiers accepts neither.
- `canDisable: false` is optional and marks a model that always thinks. As in core, `false` is the only accepted value.
- Everything else is refused with `400 invalid_model_catalog` when the catalog is published: an unknown key, profile or tier, and core's `thinking`, `toggleOnly` and `disableField`.

`reasoning.efforts` becomes the entry's `reasoningEfforts`. An entry that also sets a different `reasoningEfforts` is refused, so the two can never disagree. A cross-language test checks that core accepts the six profiles and that each of them sends the fields above.

### 2. Public API

- `reasoningEffort` accepts `"none"` at creation and in `session-models/change`, and every readback can return it. `reasoningEfforts` keeps listing tiers only.
- A model option with a declaration gets `reasoning: {canDisable, toggleOnly, defaultEffort?}`. `toggleOnly` follows from the profile. `profile` itself stays internal.
- `"none"` for an entry without a declaration, or with `canDisable: false`, fails with `400 unsupported_reasoning_effort`.
- `"none"` is checked against the declaration, never against `reasoningEfforts`. The server's checks at creation, on a change and before new work, and the Harness's check of an incoming selection, look an effort up in that list today. Each of them needs this rule, or a valid `"none"` is refused.
- The OpenAPI `info.version` goes up.

### 3. Persistence

Migration V26, which direct model selection added:

- add a nullable `model_reasoning VARCHAR(512)` to `ma_session` and `ma_turn`. It holds the canonical JSON of the declaration, frozen like `model_reasoning_efforts`;
- replace `ck_ma_session_reasoning_effort` and `ck_ma_turn_reasoning_effort` so that they accept `none` when the row has a declaration.

It is not marked `compat_`: an older writer would drop the declaration of a new Turn, and an older reader refuses `"none"`.

New work re-reads the catalog as it does today, and the declaration of the entry replaces the stored one, also when the entry has none. If the entry no longer allows the stored `"none"`, admission fails with `409 model_unavailable`. Admitted Turns keep their snapshot. A manual compression of a child Session follows the same rule: the declaration that the child inherited describes the model of its parent, which may not be the model of the child.

### 4. Harness protocol

- `modelSelection` gains an optional `reasoning` object, and `reasoningEffort` accepts `"none"`. For a public child Session on another model, both describe the launching Turn's model, as the effort does today.
- The Harness advertises `model-reasoning/1`. The server requires it for every Session, Turn and compression whose selection has a declaration, and hides such entries from clients while the Harness lacks it. An older Harness therefore never receives a field it would reject.

### 5. Harness execution

After authentication, one shared step applies the selection to the Turn's own configuration, for main Turns and context compression. It extends the function that applies effort tiers there today (`applyHostedReasoningEffort`). Hook models and workflow Turns call the same function, but only with an explicit `model_config`, so they do not change.

| Declaration | `reasoningEffort` | Result                                                            |
| ----------- | ----------------- | ----------------------------------------------------------------- |
| present     | omitted           | thinking on, with the default tier if the profile has tiers       |
| present     | tier              | thinking on, with that tier                                       |
| present     | `none`            | thinking off through the field of the profile, or refused (below) |
| absent      | omitted or tier   | as today                                                          |
| absent      | `none`            | refused                                                           |

For a declared model the step does three things, in this order:

1. It installs the declaration as the reasoning snapshot of the active route.
2. It removes `enable_thinking`, `reasoning_effort`, `reasoning`, `thinking`, `thinking_budget` and `chat_template_kwargs.enable_thinking` from the `extra_body` and `samplingParams` that come from the Harness settings. Other keys stay. The existing helper for effort changes is not enough: it keeps some of these keys and skips GPT models. In a test, a leftover `reasoning_effort: "none"` or `reasoning: {"enabled": false}` turned thinking off although a tier was selected.
3. It sets the selected state in place of the `reasoning` value from the Harness settings.

The step refuses with the existing `reasoning_effort_unsupported` error, before any model request, when:

- a declared model does not resolve to a Chat Completions route, whatever effort is selected;
- `"none"` is selected and the Harness settings mark the model as `thinkingMandatory`;
- `"none"` is selected and core itself treats the model as always thinking. Core derives this from the model name for some models, such as `gpt-6-astra`, and the server cannot see it.

### 6. No silent retry with thinking on

Core has a fallback for gateways that insist on thinking. When a request without thinking gets a `400` saying that `enable_thinking` must be true, core sends it again without the "off" field, reports success, and leaves the field out of later requests to that model. That is useful for a default, but it breaks an explicit `"none"`.

This needs a small change in `packages/core`: the Turn's configuration can mark "off" as required, and core then returns the gateway's `400` instead of retrying. Only the step in section 5 sets the mark, so `qwen serve` and the CLI keep the fallback. Another model in the same Turn, such as a fallback model, does not inherit the mark and keeps the fallback too. The same is true of another endpoint that serves the same model ID, which also keeps the declaration from its own settings.

### 7. Child Sessions

The Harness lets a child Session run only if its provider configuration has the same digest as the configuration captured from the parent's Turn. That digest covers the effort and the declaration, so a child cannot start from the default: it has to receive both, or it fails with `model_unavailable`.

- The server copies the effort and the declaration of the launching Turn to the child Session. A public child Session has exactly one Turn, so the copy never has to be checked against a newer catalog.
- When an agent definition names another model, the Harness applies both to the parent's model first, checks the digest, and then derives the agent's model from it, as the parent did when it captured the route.

Efforts already work this way: [#23158](https://github.com/QwenLM/qwen-code/pull/23158) made the server copy the effort and the Harness use the order above, and [#23193](https://github.com/QwenLM/qwen-code/pull/23193) made an agent's own model run at that effort or the nearest one it supports. This work extends both to the declaration and to `"none"`:

- The declaration describes the parent's model only. The agent's model keeps the declaration from the Harness settings, if it has one.
- `"none"` turns thinking off for the agent's model too, even if its own settings turn it on. A model that always thinks keeps its own setting.

## Design decisions and rationale

- **Reuse core's profiles instead of a new format.** They already cover the known request formats. A plain list such as `reasoningEfforts: ["none", …]` would say that thinking can be turned off, but not how.
- **Accept only the part of the declaration that can say "on" and "off".** Declarations with `disableField` and no profile depend on the model name. For `qwen3.8-max` with `disableField: "reasoning_effort"`, core sent `reasoning_effort: "none"` and also an undeclared `chat_template_kwargs.enable_thinking: false`. A toggle-only declaration without a profile sent nothing for "on". The cost is that a host cannot copy such a declaration from `qwen serve` as it is and has to choose a profile. More forms can be accepted later without breaking published entries.
- **For a declared model, omission means on.** If Harness settings turn thinking off by default, both omission and `"none"` would mean off, and a toggle-only model could never be turned on. A test run showed exactly that. The cost falls on hosts whose models are off by default today: they have to send `"none"` themselves, or those models start to think. A server-side "off by default" flag was rejected, because it would also need an explicit way to say "on" for toggle-only models. This was an open question, and it was settled in the review of [#23130](https://github.com/QwenLM/qwen-code/pull/23130).
- **The catalog wins over Harness settings for declared models.** The server accepted the selection based on the catalog, so the Harness has to execute the same rules. `thinkingMandatory` is the exception: it says that the model cannot stop thinking, so `"none"` is refused.
- **`"none"` is accepted for a selection only.** The shared check for effort tiers also serves `model_config`, the tier lists in the catalog, and the personal defaults proposed in #22383. It stays limited to tiers, and selections get their own check, so `"none"` cannot reach those places by accident.
- **Refuse instead of falling back.** Without a declaration, "off" can send nothing at all, and the user would pay for thinking they turned off.

## Constraints and risks

- **The declaration is the host's statement about its gateway.** Managed Agent can check that the declared field is sent, not that the gateway obeys it. Hosts should test each entry once, with thinking on and off.
- **The migration blocks writes.** MySQL 8.4 adds a `CHECK` constraint by copying the table, and `ma_session` and `ma_turn` cannot be written meanwhile. V10 had the same cost. Only the statement that adds the constraint copies a table, so each table is copied once. The migration uses one statement per action, because H2 rejects an `ALTER TABLE` with several. The release notes tell operators of large installations to plan a maintenance window.
- **The server can accept a `"none"` that the Harness refuses.** This happens when only the Harness knows that a model always thinks. The Turn then fails with `reasoning_effort_unsupported` and sends nothing. The host fixes it with `canDisable: false`.
- **Other models in the same Turn.** The promise covers the selected model. A fallback model, or another model named by an agent definition, gets the "off" state, but core decides from the Harness settings how to send it, as it does today. For some models and protocols it sends nothing.
- **Agents that name another model need the parent's model in the Harness settings.** The Harness cannot look up a second model for a Turn whose own model exists only in the host catalog. This limit is older than this design and does not depend on the declaration.
- **Publishing a declaration changes existing Sessions.** From their next Turn on, an omitted effort means the declared default, even if Harness settings turned thinking off.
- **Rollout order.** Upgrade all Harnesses, then the server, then publish declarations.
- **Class-size ratchet.** `AgentSessionCommands` and `AgentSessionPolicies` may not grow. New logic goes into the catalog store or a small new class.

## Validation plan and acceptance criteria

A prototype already ran the Turn entry of a built Harness against a local gateway, with the first and third action of section 5 patched in memory. The rows for declared models and the refusal without a declaration behaved as described, both for models missing from the Harness settings and for models whose settings turn thinking off through the top-level `reasoning` value. The prototype did not cover leftover request fields, which the second action removes. Separate runs of core and of the Harness Turn entry produced the other results quoted in this document. Nothing covered the Java side, compression, restart, or a real gateway.

The implementation is complete when:

1. **Requests.** Captured requests match the tables in sections 1 and 5 for all six profiles, for a mandatory-thinking model and for an undeclared model, with and without matching Harness settings, and with each field listed in section 5 left over in the settings.
2. **Refusals.** For a declared model on an OpenAI Responses, an Anthropic and a Gemini route, for `thinkingMandatory`, and for a model that core treats as always thinking, the Turn fails with `reasoning_effort_unsupported` and the gateway receives no request.
3. **No retry.** When the gateway answers `"none"` with a `400` that demands thinking, the Turn fails after one request. Without an explicit `"none"`, the fallback works as today.
4. **API.** Creation, change, readback, idempotent retry, conflict, and every refusal in section 2 are covered on H2 and MySQL, for the built-in agent and for a published definition. For both, an explicit `model_config` with `"none"` is still refused.
5. **Catalog.** Each malformed declaration is refused when it is published. Removing a declaration makes a stored `"none"` fail with `409 model_unavailable` and leaves admitted Turns unchanged.
6. **Child Sessions.** A child of a Turn with `"none"`, with a tier and without an effort runs, both when it inherits the model and when its agent definition names another one. The captured request of a child that inherits the model with `"none"` carries the "off" field of the profile, and the child fails after one request when the gateway demands thinking.
7. **Compatibility.** An older Harness never receives a declaration or `"none"`. Requests and digests without the new fields are byte-identical to today.
8. **Real process.** With the real server and Harness, `"none"` stays in effect after a Harness restart and in context compression, and a later change to a tier turns thinking on again.
9. **Migration.** It copies each table exactly once, checked on MySQL 8.4, and the release notes describe the maintenance window.

## Open questions

None. The requester of #22945 confirmed that Chat Completions and the six profiles are enough for the first version.
