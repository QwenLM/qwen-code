# Model Selection Supplied by an Embedding Host

[English](2026-12-30-managed-host-model-selection.md) | [简体中文](2026-12-30-managed-host-model-selection.zh-CN.md)

Status: proposal. Issue: [#23212](https://github.com/QwenLM/qwen-code/issues/23212). Builds on the [dynamic model catalog](2026-12-28-managed-dynamic-model-catalog.md) and on [turning thinking off](2026-12-28-managed-model-thinking-off.md) ("the thinking-off design" below).

## Problem and current state

A Java application that embeds Managed Agent often decides by itself which models a user may use, per user and per project. Today it can only offer a model by publishing it in the tenant's catalog:

- The server looks a selected model up in the catalog at creation, on a change, before every new Turn and before compression. With empty catalogs, creation fails with `400 unsupported_model` and a change with `409 unsupported_feature`.
- Two users of one tenant can have different rights. The application would have to keep one catalog in step with the rights of every user.

The Harness does not need a catalog. It already runs a model that is missing from its settings through the deployment gateway, and [#23224](https://github.com/QwenLM/qwen-code/pull/23224) lets it accept a declaration of how the model's thinking is controlled.

## Goals

- The embedding application passes the selection itself: a model ID, and optionally a context window, a reasoning effort, `"none"`, and the declaration. Both catalogs can be empty.
- It can do so when it creates a Workspace Session and when it changes the model of an existing one.
- A selection made for one user is never used for another user without the application's decision.

## Non-goals

- A REST or ACP version. Browser and ACP callers keep selecting from the catalog.
- Declarations in the catalog, and a switch for thinking in Web Shell. They remain in the thinking-off design.
- A gateway URL or credentials in the selection. The deployment's gateway is used.
- Reasoning efforts for models that are not served over OpenAI Chat Completions. See "Open questions".

## Proposed solution

### 1. Java API

`ManagedAgentService` gets two methods that take a host selection instead of a model ID and an effort: one creates a Workspace Session, the other changes the model of a Session. Everything else about them, including Workspace permissions, idempotency keys, `expectedRevision` and the refusal for Sessions with their own `modelConfig`, stays as in the existing methods.

A host selection has these fields:

| Field               | Required | Rule                                                                                                                  |
| ------------------- | -------- | --------------------------------------------------------------------------------------------------------------------- |
| `modelId`           | yes      | Same limits as in a catalog entry.                                                                                    |
| `contextWindowSize` | no       | 1 to 9007199254740991. The Harness uses the smaller of this value and the window configured for the deployment.       |
| `reasoning`         | no       | The declaration from section 1 of the thinking-off design, with the same rules.                                       |
| `reasoningEffort`   | no       | A tier must be listed in `reasoning.efforts`. `"none"` needs a `reasoning` that does not contain `canDisable: false`. |

An effort without `reasoning` is refused, because nothing says whether the model supports it. The Harness would refuse such a Turn anyway.

Refusals are `400 invalid_model_selection` for a malformed field and `400 unsupported_reasoning_effort` for an effort that the declaration does not allow. They happen before anything is stored.

No REST or ACP controller uses the new type. An architecture test keeps it that way.

### 2. Who may use the selection

The server cannot check the application's rules. It therefore remembers the actor for whom the selection was made, and accepts new work on the Session only from that actor. For anyone else, a new Turn or a compression fails with `409 model_unavailable` until the application selects a model for that actor.

This gives a host selection the same protection as a catalog entry, which is checked for the submitting actor before each new Turn. It also covers two applications or tabs that change the same Session at once: `expectedRevision` lets only one of them win, and the other actor's next Turn is refused instead of running on the wrong model.

Work that was already admitted is not affected. A message that waits in the Session's queue is checked for its sender when it becomes a Turn. If it is refused, it stays in the queue and is tried again.

### 3. Storage

One migration, with the next free number when it is merged:

- `ma_session` and `ma_turn` get a nullable `model_reasoning VARCHAR(512)`, the canonical JSON of the declaration, as planned in the thinking-off design.
- `ma_session` gets a nullable `host_model_actor_key VARCHAR(36)`. When it is set, the model was selected by the host for this actor, and the server does not look at the catalog.
- The two checks on `reasoning_effort` accept `none`.

A later change to a catalog model clears `host_model_actor_key` and `model_reasoning`.

A new Turn copies the model, window, effort and declaration from its Session, as it does today for the first three. Retries and recovery read only the Turn's copy.

The migration is not marked `compat_`, for the reasons given in the thinking-off design.

### 4. Delivery to the Harness

- A host selection is sent with `hostCatalog: true`, so that the Harness uses the deployment gateway for a model that its settings do not contain. The server therefore requires `host-model-catalog/1`.
- `reasoning` is added to `modelSelection`. A Session, Turn or compression that has one requires `model-reasoning/1`.
- If the Harness lacks a capability, creation and change fail with `409 unsupported_feature`, and an admitted Turn is not sent to that Harness, as for the existing capabilities.

### 5. Child Sessions

A public child Session copies the declaration of the Turn that launched it, next to the effort that it copies already. A child on the same model also copies `host_model_actor_key`, so that its context can be compressed.

### 6. Reading the selection back

The existing queries return the model ID, the revision and the effort, which can now be `"none"`. The response schema of the public API accepts it, and Web Shell must not reject the response. Requests from browsers still refuse `"none"`.

With empty catalogs, Web Shell shows the model ID without a picker. If the tenant has a catalog, a permitted browser user can still switch the Session to a catalog model.

## Design decisions and rationale

- **A Java method instead of an HTTP option.** A caller of a Java method runs in the same process as the server and is trusted already. An HTTP version would need its own credential, and a mistake there would let a browser choose any model behind the gateway.
- **A separate entry instead of "accept everything when the catalog is empty".** The latter would also apply to browsers.
- **Bound to an actor instead of open to everyone in the Session.** Several people can work in one Session, and they can have different rights. The cost is one extra call when the application changes the person who continues. Refusing is visible and easy to fix. A silent run on a model that the person may not use is neither.
- **No selection inside the submit call.** `expectedRevision` and the actor check already prevent a Turn from running on another person's selection. The application selects first and submits second.
- **The checks on `reasoning_effort` are replaced, not dropped.** Dropping them would avoid copying the tables, but the database guards every other effort value today.

## Constraints and risks

- **The migration copies two tables.** Measured on MySQL 8.4.2: adding the columns and dropping a check are instant, but adding a check copies the table, and it cannot be written meanwhile. The migration therefore adds exactly one check per table. Its rules for the new columns go into that check too.
- **Several statements per table.** The thinking-off design asks for one `ALTER TABLE` per table. H2 2.4.240 accepts only one action per statement, so the actions need separate statements. The result is the same: one copy per table. That design will be corrected in the implementation.
- **The gateway is not checked.** A wrong model ID, window or declaration becomes an error of the gateway or a request that it ignores. The application should test each model once with thinking on and once with it off.
- **Rollout order.** Upgrade all Harnesses, then the server, and only then use the new methods.

## Validation plan and acceptance criteria

The implementation is complete when:

1. **Selection.** With empty catalogs, a Session is created with only a model ID and then switched A → B → A. The captured requests of each Turn name the right model, also after the Harness is reattached.
2. **Window.** With history between the two windows, switching from the larger to the smaller one compresses the context before the next request. After a successful request, `modelContext` and context usage show that Turn's model and effective window.
3. **Reasoning.** For a model missing from the Harness settings, a tier, an omitted effort and `"none"` each produce the field of the declared profile. Every refusal in section 1 stores nothing.
4. **Actors.** Two actors of one tenant use different selections in their own Sessions. In a shared Session, a Turn, a queued message and a compression by another actor are refused until the application selects a model for that actor.
5. **Stability.** Later changes do not affect an admitted Turn, its retries, its recovery or its child Sessions.
6. **Boundaries.** Requests of browser and ACP callers behave as before, with and without a catalog, and cannot carry a host selection. Reading `"none"` back works in Web Shell.
7. **Compatibility.** A Harness without `model-reasoning/1` never receives a declaration or `"none"`. Requests without the new fields are byte-identical to today.
8. **Migration.** On MySQL 8.4, an upgrade from the previous version copies each table at most once and keeps existing rows. The release notes describe the maintenance window.
9. **Databases.** Creation, change, idempotent retry, conflict and refusals are covered on H2 and MySQL.

## Open questions

1. Is it right to bind a selection to one actor, or do applications share Sessions between people so often that the extra call is a burden?
2. Do applications need efforts for models served over Anthropic, OpenAI Responses or Gemini? The declaration covers only OpenAI Chat Completions. A plain list of supported efforts, as in a catalog entry, could be added later without changing the rest.
