# Keep Saved Replies When Another Harness Takes Over a Turn

[English](2026-12-25-hosted-takeover-saved-replies.md) | [简体中文](2026-12-25-hosted-takeover-saved-replies.zh-CN.md)

Status: 2026-12-25. Implemented. Fixes [#22430](https://github.com/QwenLM/qwen-code/issues/22430).

## 1. Problem

A Turn can contain several replies: the model answers, calls a tool, and answers again. When a Harness is lost, another one takes the Turn over and continues it after the last saved reply.

If the takeover returns a recovery report, the control plane first blanks the text that the lost Harness published, so that the text of a cut-off reply does not appear twice. It selected that text by Harness boot and event epoch alone, which covers every reply of that Harness in the Turn. The new Harness sends only the replies that were not saved. The text of the saved ones was therefore lost from the public events and from the message history. The model still had it.

What a user sees when the first reply (`0a 0b`) was saved and the Harness is lost later:

| Session          | Harness lost during                   | Recovery report | Before            | Now                              |
| ---------------- | ------------------------------------- | --------------- | ----------------- | -------------------------------- |
| MCP servers      | second reply                          | yes             | `0a 0b` lost      | only the cut-off text is removed |
| MCP servers      | tool of the second reply              | yes             | both replies lost | nothing is removed               |
| no Hooks, no MCP | second reply, model request saved     | no              | correct           | unchanged                        |
| no Hooks, no MCP | second reply, model request not saved | yes             | `0a 0b` lost      | only the cut-off text is removed |
| no Hooks, no MCP | tool of the second reply              | yes             | both replies lost | nothing is removed               |

A model request is not saved when, for example, it is too large.

## 2. Goals and scope

Goals:

- A takeover removes the text of the cut-off reply and nothing else.
- An old Harness or an old control plane in a rolling update behaves as before.
- No change to the schema or the journal format, and no extra transaction.

Out of scope:

- Sessions with Hooks whose reply is cut off. Their takeover returns no report and removes nothing, so the partial text stays. Step 2 of [hosted Hook Turn recovery](2026-12-24-hosted-hook-turn-recovery.md) covers them.
- The end of a saved reply that the lost Harness had not pushed yet. See §5.

## 3. Design

The Harness reports where the saved replies end, and the control plane blanks only what comes after.

**Harness.** The report in the load reply, `_meta['qwen.daemon.managedRuntimeRecovery']`, gets one optional field. `savedReplySequence` is the journal sequence of the last `message.committed` event with role `assistant` in the Session. It is missing if the Session has no such event.

**Control plane.** `retractContinuationOutput` takes a `fromSourceId` and blanks only text and reasoning with a source id at or after it. The coordinator passes `savedReplySequence + 1`, or 0 without the field, which blanks everything as before. The selection runs twice, once to prepare the rebuilt text in object storage and once under the row locks. Both use the same function.

### Why the boundary is exact

The source id of published text is a journal sequence: its own for a `message.delta` event, and the last committed one for text that is streamed without being journaled.

- All text of a reply is handed over before the reply is saved, so its source id is lower than the sequence of the saved reply.
- Something is always saved between two replies: a tool call and its result, a user message, or the start of the next model attempt. The text of the next reply therefore has a higher source id.
- Only the main conversation of a Turn writes assistant messages into the Session journal. Tool results, user messages and Turn results have other roles.

The sequence can come from an earlier Turn. All text of the current Turn is then after it, and everything is blanked, which is right because none of its replies was saved.

### Mixed versions

- Old Harness, new control plane: the field is missing, so everything is blanked, as before.
- New Harness, old control plane: the field is ignored.

## 4. Alternatives

- **Do not blank anything when tool results are ready.** The cut-off text would stay in front of the new reply.
- **Let the control plane find the boundary.** The journal is stored as opaque batches, which may already be packed into object storage. It would have to read them backwards on every takeover. The new Harness has the journal open anyway.
- **Let the new Harness write a bounded `message.retracted` event.** This is what a resumed model request does. Here the cut-off message has no saved identity, the partial text would stay visible until the event arrives, and both sides would have to agree on who blanks the text.
- **Only resume saved model requests in Sessions with MCP servers too.** This fixes the first row of the table, but not a running tool or a request that was not saved. It is still planned as step 2 of the Hook Turn recovery design, and the two do not conflict.

## 5. Known limit

A saved reply can lose its end if the Harness is lost between saving the reply and pushing its last text, about one round trip. The control plane moves its cursor to the end of the journal when the Turn continues, so it does not ask for that text again. Before this change the whole reply was lost in that case.

## 6. Validation

- Harness: a takeover after a cut-off reply, and one after a tool that was running, report a sequence that separates saved text from cut-off text.
- Client: the field is parsed when present and is null when missing.
- Coordinator: it passes the position after the last saved reply, and 0 without the field.
- Store: for journaled and for streamed text, only the cut-off reply is blanked, in the events and in the message history. The same holds when the rebuilt text is stored in object storage.
- Real processes with MySQL: a Session with an MCP server loses its Harness during the second reply, or while the tool of the first reply runs. The first reply stays, cut-off text is removed, and the new reply appears once, in the events and in the message history. With the old behavior the first reply is lost. This was run by hand on 2026-12-25. It is not in CI, because the time budget of the shared Hosted process tests is used up.
