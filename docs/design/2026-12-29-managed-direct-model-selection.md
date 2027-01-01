# Direct model selection for embedded Managed Agent hosts

[English](2026-12-29-managed-direct-model-selection.md) | [简体中文](2026-12-29-managed-direct-model-selection.zh-CN.md)

Status: implemented in the change that adds this document. Issue: [#23212](https://github.com/QwenLM/qwen-code/issues/23212). Builds on the [dynamic model catalog](2026-12-28-managed-dynamic-model-catalog.md) and on [thinking off for catalog models](2026-12-28-managed-model-thinking-off.md) (#22945). Section 8 lists the parts of the second design that this change implements.

## Problem and current state

A Java application that embeds Managed Agent may already know which models each of its users can use in each project. Managed Agent cannot take that decision as it is. A Session can only select a model that is in a catalog, and the catalog is checked three times: at creation, when the model changes, and before every new Turn or manual compression. With both catalogs empty, no model can be selected at all.

Today such a host has one way out. It publishes the union of all models in the tenant catalog without `allowedActorIds`, and checks the user's access itself before it calls the Java API. This works, but the host has to keep a second copy of its models up to date, and browser and ACP users of the tenant see every model in it.

The rest of the path is already there. The Harness can run a model that is missing from its settings on the deployment gateway, and the server already freezes the model, the context window and the effort in each Turn.

## Goals and scope

- A trusted Java host can pass a model selection when it creates a Workspace Session and when it changes the model of an existing one. Both work with empty catalogs.
- The selection reaches the Harness before context preparation, so the window of the selected model decides when compaction runs.
- A direct selection can be used only by the actor it was granted to.
- Browser and ACP callers keep the catalog checks they have today.
- Sessions without a direct selection behave exactly as today, with the same request digests.

Out of scope:

- An HTTP route or a public request field for direct selection.
- A provider URL or API key per selection. Immutable `model_config` covers that case.
- A call from Managed Agent to the host at each Turn to check access again. See the design decisions.
- Turns that the Harness starts itself. A [later design](2026-12-31-managed-wake-model-selection.md) (#23483) covers them.

## Proposed solution

### 1. Java API

A new record in `contracts` carries the selection:

```java
public record DirectModelSelection(String modelId, Long contextWindowSize,
        String reasoningEffort, ReasoningDeclaration reasoning) { }
```

Only `modelId` is required. `ReasoningDeclaration` holds the declaration that the thinking-off design defines: `profile`, `efforts`, `defaultEffort` and `canDisable`. Both records check their values when they are created, so an invalid selection never reaches the service.

`ManagedAgentService` accepts the record in two places:

- **Creation:** a new overload of `createWorkspaceSession` with the record as its last parameter. It cannot be combined with `modelId`, `reasoningEffort` or `modelConfig`.
- **Change:** `changeSessionModel(tenantId, actorId, sessionId, idempotencyKey, selection, expectedRevision)`. It returns the same result as the catalog change and checks in the same order: replay, OPERATOR access, `model_config_immutable`, Harness capabilities, revision.

No HTTP request type gets a field for it. The caller is trusted to have authorized the model for `actorId`, so the host has to pass the identity of the real user and not a shared service account.

### 2. Validation

A direct selection follows the rules for a single entry of the dynamic catalog. `ManagedModelCatalogStore` turns it into the `ResolvedSelection` that a catalog lookup returns, and everything after that point is shared.

| Input                                                                   | Result                             |
| ----------------------------------------------------------------------- | ---------------------------------- |
| malformed `modelId`, `contextWindowSize` or `reasoning`                 | `400 invalid_model_selection`      |
| combined with `modelId`, `reasoningEffort` or `modelConfig` at creation | `400 invalid_model_selection`      |
| unknown value in `reasoningEffort`                                      | `400 invalid_reasoning_effort`     |
| effort without `reasoning`, or not in `reasoning.efforts`               | `400 unsupported_reasoning_effort` |
| `"none"` without `reasoning`, or with `canDisable: false`               | `400 unsupported_reasoning_effort` |
| the Harness lacks a required capability                                 | `409 unsupported_feature`          |
| the Session has an explicit `model_config`                              | `409 model_config_immutable`       |

An effort always needs `reasoning`, even if the model is in the Harness settings. The server cannot see those settings and could not tell a valid effort from an invalid one.

Required capabilities are `model-selection/1` and `host-model-catalog/1`, plus `reasoning-effort/1` for an effort and `model-reasoning/1` for a declaration.

### 3. Persistence

`ma_session` gets a nullable column `model_grant_actor_key VARCHAR(36)`. It holds the raw actor ID, like `creator_actor_key`. A value means that the current selection was passed directly for this actor; `NULL` means that it came from a catalog. The existing selection columns are used as they are, with `is_host_catalog_model = 1`.

- A direct selection sets the column, and a catalog change clears it, in the same `UPDATE` that writes the model.
- `ma_turn` does not need it, because an admitted Turn is never checked again.

The declaration needs a column too. `ma_session` and `ma_turn` get a nullable `model_reasoning VARCHAR(512)` with its JSON, and their `CHECK` constraints on `reasoning_effort` accept `none` when that column has a value.

All of this is migration V26. Other open pull requests (#22383, #23353, #23397) also add a migration, so whichever merges later takes the next free number. V26 is not marked `compat_`: an older server would change the model without clearing the grant, and a newer server would then skip the catalog check for that model. It would also admit Turns without their declaration.

On MySQL 8.4.2 the new columns and the two `DROP CONSTRAINT` statements are accepted with `ALGORITHM=INSTANT`. Adding the two constraints back copies each table once and blocks writes meanwhile, as V10 did. The migration uses one statement per action, because H2 2.4.240 rejects an `ALTER TABLE` with several.

### 4. New work

`refreshSessionSelectionForNewWork` runs before every later Turn and every manual compression. It gets one new branch:

| `model_grant_actor_key` | Actor of the new work | Result                                                |
| ----------------------- | --------------------- | ----------------------------------------------------- |
| `NULL`                  | any                   | catalog check, as today                               |
| set                     | the same actor        | the stored selection is used, without a catalog check |
| set                     | another actor         | `409 model_unavailable`                               |

Another OPERATOR of a shared Session therefore cannot spend the first user's access. To continue, the host passes a selection for that actor, or the actor chooses a model from a catalog if there is one.

A public child Session copies the selection of the Turn that launched it, now with its declaration, but not the grant. Its only Turn is admitted together with it and needs no check. A manual compression of the child is new work, though. Without a grant it goes through the catalog check, so it fails with `409 model_unavailable` unless a catalog lists the model and allows the inherited effort. The request then carries the declaration of the catalog entry, not the inherited one. The same already happens to a child whose agent names a model outside the catalog. Automatic compaction is not affected.

### 5. Queued messages

The dispatcher starts a Turn for a queued message later, with the actor who queued it and without the host. If admission fails, the message stays queued and is tried again, and it blocks every message behind it.

To keep other actors from blocking the queue, the actions `submit` and `edit` check the column under the Session lock they already hold. They fail with `409 model_unavailable` if the selection was granted to another actor. `edit` needs the check because an edited message keeps the actor who queued it.

One case remains. If the host passes a selection for one actor while messages of another actor are already queued, those messages wait and block the ones behind them. They leave the queue in the ways that exist today: someone withdraws them, the selection changes to one that their actor can use, or a running Turn picks them up and handles them on its own model. A queued message whose catalog model was removed behaves the same way now.

### 6. Idempotency

The creation and change digests include the direct selection under its own key, and only when there is one. Existing digests do not change. Reusing a key for a catalog change and a direct selection of the same model is an `idempotency_conflict`.

Receipts, readback and the `session.model.changed` event keep their format and do not say whether a selection was direct. The one addition is that `modelSelection.reasoningEffort` can be `"none"`, in the public contract and in Web Shell. Requests still accept tiers only.

### 7. Harness

No change. The Harness already supports declarations since [#23224](https://github.com/QwenLM/qwen-code/pull/23224). The server sends a direct selection as `modelSelection` with `hostCatalog: true`, and the Harness treats it like a model from the dynamic catalog: it uses matching local settings or the deployment gateway, and applies the smaller of the selected window and the operator's limit.

### 8. Relation to #22945

A direct selection with an effort needs the server half of the thinking-off design. This change implements the shared part of it: the declaration's type and validation, its storage, the `model-reasoning/1` check, the field in the Java SDK, the copy to child Sessions, and the readback of `"none"`.

The rest followed with #22945: a published entry accepts a declaration, and Web Shell callers can select `"none"` and see the default tier and whether thinking can be turned off.

## Design decisions and rationale

- **An inline catalog entry instead of a second selection path.** Validation, storage, the wire format and the Harness stay the same, so the two ways to select a model cannot drift apart.
- **Java only.** The caller vouches for the user's access. An HTTP field would let any client with Session access claim that.
- **Store who the selection was granted to.** The alternative is to accept a direct selection for the whole Session. Then every OPERATOR of a shared Session could use a model that the host only allowed for one user.
- **No callback to the host.** An interface that the host implements and that every admission calls would revoke access at once. It would also make every new Turn, including queued ones, depend on the host being available.
- **Refuse, never fall back.** If the selection cannot be used, new work fails. Running on the deployment default would hide the problem and could use a model that the user has no access to.

## Constraints and risks

- **Revocation is not immediate.** The grant stays valid until the host passes another selection. Queued messages of the same actor start without the host, so a host that removes access has to change the selection or close the Session.
- **An unknown model name fails late.** The server cannot check that the gateway serves the model. A wrong name fails in the first Turn.
- **Effort needs a Chat Completions gateway.** The Harness refuses every `reasoning` declaration on other protocols. On those gateways a direct selection works with `modelId` and `contextWindowSize` only.
- **Turns that the Harness starts itself use the stored selection.** Turns for background Shell, monitor, loop, automation and channel notifications have no actor whose grant could be checked, so a direct selection stays in use for them until the host selects again. This needs a server and a Harness with the [query for wake Turns](2026-12-31-managed-wake-model-selection.md) (#23483). Before that, they run on the model of the agent definition or on the deployment default.
- **Browser users can replace a direct selection** if the tenant has a catalog and they are OPERATOR. The next direct change of the host then fails with `model_selection_conflict` until it reads the new revision.
- **Rollout order.** Upgrade all Harnesses, then the server. Until the Harness has the required capabilities, the server refuses direct selections.
- **The migration blocks writes.** `ma_session` and `ma_turn` cannot be written while MySQL copies them. Operators of large installations need a maintenance window, and the release notes have to say so.

## Validation plan and acceptance criteria

The locking behavior in section 3 was measured statement by statement on a local MySQL 8.4.2 with empty tables.

The implementation is complete when:

1. **Switching.** With empty catalogs, a Session is created with only `modelId` and switched A → B → A. The outbound model of each Turn is correct, also after another Harness takes over.
2. **Window.** With history between the thresholds of the two models, switching to the smaller one compacts before the request is sent. Afterwards `modelContext` and context usage match the Turn's model and effective window.
3. **Thinking.** For a model missing from the Harness settings, a declared effort, an omitted effort and `"none"` each send the field of the declared `profile`.
4. **Refusals.** Every row of the table in section 2 is covered, at creation and on a change where both apply. Nothing is stored after a refusal.
5. **Actors.** Two actors in one tenant use different direct selections in two Sessions without affecting each other. In a shared Session, a Turn, a manual compression, a queued message and an edit of a queued message by another actor fail with `409 model_unavailable`, and pass after a selection for that actor.
6. **Catalog.** A catalog change clears the grant, and later removal of that model from the catalog refuses new work again. A direct selection keeps working when a catalog is published that does not contain its model.
7. **Stability.** Admitted Turns keep their selection across later changes, retries and recovery. A child Session runs with the selection of its parent's Turn.
8. **Boundary.** A `modelSelection` field in public, Web Shell and ACP requests never creates a direct selection. Digests of requests without one are byte-identical to today.
9. **Databases.** Creation, change, replay, conflict and a change that races with a new Turn pass on H2 and MySQL. The migration copies each table once.

## Open questions

- **Which protocol does the requesting host's gateway use?** This design assumes Chat Completions. On another protocol the host can select models and windows but no effort, until core has an explicit "off" field for that protocol.
