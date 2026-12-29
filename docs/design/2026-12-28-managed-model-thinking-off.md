# Thinking off for Managed Agent catalog models

[English](2026-12-28-managed-model-thinking-off.md) | [简体中文](2026-12-28-managed-model-thinking-off.zh-CN.md)

Status: proposal. Issue: [#22945](https://github.com/QwenLM/qwen-code/issues/22945), part 2.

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

`packages/core` already has a declaration that settles this per model, `capabilities.reasoning`. The host catalog cannot carry it.

## Goals and scope

- A host can publish a reasoning declaration for each model in the dynamic catalog.
- Clients can select `"none"` at creation and with `session-models/change`, and can read the default tier and whether thinking can be turned off.
- `"none"` is refused whenever the Harness does not know how to send it. It is never dropped silently.
- Entries without a declaration behave exactly as today.

Out of scope:

- `"none"` in an explicit `model_config`, and declarations in the static `qwen.managed-agent.model-catalog`.
- A new Web Shell control. The Web Shell client only has to accept the new values.
- An effort control in ACP `configOptions`. ACP still offers models only, and a model change there resets the effort, now including `"none"`, to the default.
- Child Sessions. They do not inherit a parent's effort today, so they do not inherit `"none"` either and start from the declared default.
- Changes to `packages/core`.

## Proposed solution

### 1. Catalog declaration

A dynamic catalog entry takes an optional `reasoning` object. It has the format of core's `capabilities.reasoning`, so a host can copy the declaration it already uses for `qwen serve`:

```json
{
  "modelId": "qwen3.8-max",
  "reasoning": {
    "thinking": true,
    "efforts": ["low", "medium", "xhigh"],
    "defaultEffort": "xhigh",
    "disableField": "reasoning_effort"
  }
}
```

The server checks the shape when the catalog is published and answers `400 invalid_model_catalog` for:

- an unknown key, `profile`, `disableField` or tier;
- a declaration with neither `profile` nor `thinking: true` plus `disableField`;
- a tiered declaration without `efforts` and `defaultEffort`, or whose `defaultEffort` is not in `efforts`;
- a toggle-only declaration (`toggleOnly: true`, or the profiles `dashscope-thinking` and `qwen-chat-template`) that lists `efforts` or `defaultEffort`.

`reasoning.efforts` becomes the entry's `reasoningEfforts`. An entry that also sets a different `reasoningEfforts` is refused, so the two can never disagree. A cross-language test compares the lists of profiles and disable fields in Java with the ones in core.

### 2. Public API

- `reasoningEffort` accepts `"none"` at creation and in `session-models/change`, and every readback can return it. `reasoningEfforts` keeps listing tiers only.
- A model option with a declaration gets `reasoning: {canDisable, toggleOnly, defaultEffort?}`. `profile` and `disableField` stay internal.
- `"none"` for an entry without a declaration, or with `canDisable: false`, fails with `400 unsupported_reasoning_effort`.
- The OpenAPI `info.version` goes up.

### 3. Persistence

One migration, with the next free number when it is merged (open pull request #22383 already claims V18):

- add a nullable `model_reasoning VARCHAR(512)` to `ma_session` and `ma_turn`. It holds the canonical JSON of the declaration, frozen like `model_reasoning_efforts`. A child Session that inherits the model also inherits its declaration;
- replace `ck_ma_session_reasoning_effort` and `ck_ma_turn_reasoning_effort` so that they accept `none`.

It is not marked `compat_`: an older writer would drop the declaration of a new Turn, and an older reader refuses `"none"`.

New work re-reads the catalog as it does today. If the entry no longer allows the stored `"none"`, admission fails with `409 model_unavailable`. Admitted Turns keep their snapshot.

### 4. Harness protocol

- `modelSelection` gains an optional `reasoning` object, and `reasoningEffort` accepts `"none"`.
- The Harness advertises `model-reasoning/1`. The server requires it for every Session, Turn and compression whose selection has a declaration, and hides such entries from clients while the Harness lacks it. An older Harness therefore never receives a field it would reject.

### 5. Harness execution

After authentication, one shared step applies the selection to the Turn's own configuration, for main Turns and context compression:

| Declaration | `reasoningEffort` | Result                                                                        |
| ----------- | ----------------- | ----------------------------------------------------------------------------- |
| present     | omitted           | thinking on, with the declared default                                        |
| present     | tier              | thinking on, with that tier                                                   |
| present     | `none`            | thinking off through the declared field; refused when `canDisable` is `false` |
| absent      | omitted or tier   | as today                                                                      |
| absent      | `none`            | refused                                                                       |

For a declared model the step installs the declaration as the reasoning snapshot of the active route, clears the thinking fields that come from Harness settings, and then sets the selected state. A refusal uses the existing `reasoning_effort_unsupported` error and happens before any model request. A declaration that does not fit the route's protocol is refused in the same way.

## Design decisions and rationale

- **Reuse core's declaration instead of a new format.** It already covers the known request formats and is what `qwen serve` uses. A plain list such as `reasoningEfforts: ["none", …]` would say that thinking can be turned off, but not how.
- **For a declared model, omission means on.** If Harness settings turn thinking off by default, both omission and `"none"` would mean off, and a toggle-only model could never be turned on. A test run showed exactly that. A host that wants a model off by default sends `"none"` itself.
- **The catalog wins over Harness settings for declared models.** The server accepted the selection based on the catalog, so the Harness has to execute the same rules.
- **`"none"` is accepted for a selection only.** The shared check for effort tiers also serves `model_config`, the tier lists in the catalog, and the personal defaults proposed in #22383. It stays limited to tiers, and selections get their own check, so `"none"` cannot reach those places by accident.
- **Refuse instead of falling back.** Without a declaration, "off" can send nothing at all, and the user would pay for thinking they turned off.

## Constraints and risks

- **The declaration is the host's statement about its gateway.** Managed Agent can check that the declared field is sent, not that the gateway obeys it. Hosts should test each entry once.
- **Toggle-only entries should use a `profile`.** `{"profile": "dashscope-thinking"}` sends `enable_thinking` as `true` or `false`. A toggle-only declaration with only `disableField` sends nothing for "on" and depends on the gateway's default.
- **Publishing a declaration changes existing Sessions.** From their next Turn on, an omitted effort means the declared default, even if Harness settings turned thinking off.
- **Rollout order.** Upgrade all Harnesses, then the server, then publish declarations.
- **Class-size ratchet.** `AgentSessionCommands` and `AgentSessionPolicies` may not grow. New logic goes into the catalog store or a small new class.

## Validation plan and acceptance criteria

A prototype already ran the Turn entry of a built Harness against a local gateway, with the steps of section 5 patched in memory. The rows for declared models and the refusal without a declaration behaved as described, both for models missing from the Harness settings and for models whose settings turn thinking off. The prototype did not cover the Java side, compression, restart, or protocols other than OpenAI Chat Completions.

The implementation is complete when:

1. **Requests.** Captured requests match the table for a tiered, a toggle-only, a mandatory-thinking and an undeclared model, with and without matching Harness settings, and for at least one Anthropic route.
2. **API.** Creation, change, readback, idempotent retry, conflict, and every refusal above are covered on H2 and MySQL, for the built-in agent and for a published definition.
3. **Catalog.** Each malformed declaration is refused when it is published. Removing a declaration makes a stored `"none"` fail with `409 model_unavailable` and leaves admitted Turns unchanged.
4. **Compatibility.** An older Harness never receives a declaration or `"none"`. Requests and digests without the new fields are byte-identical to today.
5. **Real process.** With the real server and Harness, `"none"` stays in effect after a Harness restart and in context compression, and a later change to a tier turns thinking on again.

## Open questions

- **Is "omission means on" acceptable for declared models?** This proposal says yes, for the reason given above. The cost falls on hosts whose models are off by default today: they have to send `"none"` themselves, or those models start to think. The alternative is a server-side "off by default" flag in the catalog entry, which would also need an explicit way to say "on" for toggle-only models. This has to be settled before the implementation starts.
