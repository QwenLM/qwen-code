# MCP Events: limit the turns while nobody is there

[English](2026-12-28-mcp-events-unattended-limit.md) | [简体中文](2026-12-28-mcp-events-unattended-limit.zh-CN.md)

Tracking issue: [#21139](https://github.com/QwenLM/qwen-code/issues/21139). Builds on [MCP Events](2026-12-20-mcp-events.md) and [MCP Events in ACP sessions](2026-12-21-mcp-events-acp.md).

## Problem

A notice of an event subscription starts a turn, also when nobody is there. What bounds these turns today:

- A subscription ends after 100 notices, and a session has at most 8 subscriptions: 800 notices in total.
- Turns that a running subscription starts are at least 10 seconds apart. 800 of them take a little over two hours.
- Each turn can make several model and tool calls.

So the cost has a limit, but a high one, and the limit does not depend on whether a person is there. In the daemon this matters most: a running subscription keeps its session open after the last client has left.

## Goals

- Without a message from a person, events start only a few turns. Then the session waits for the person.
- No event is lost for this, and nobody has to approve a subscription again.
- A session with a person in it works as before.

Not in scope: scheduled tasks, Goals, ordinary monitor tasks, a setting for the limit, and the other items of P4 in the tracking issue.

## Design

1. **Count.** The session counts the notices of unread events that all its subscriptions send, including the reminders once a minute.
2. **Pause.** The 20th notice says that notices now pause until the user sends a message and that events are still collected. After it, no such notice is sent.
3. **While paused.** The subscriptions keep running, and events go to the unread buffers (200 events or 256 KiB each). A full buffer works as before: the subscription stops taking events and later continues from its last position. If the server cannot replay what was missed, the next notice says so.
4. **Resume.** A message from a person, or the approval of another subscription, sets the count to zero. If notices had paused, each subscription with unread events sends one.
5. **Endings are still reported.** The last notice of a subscription that ends is not counted and not held back. There is at most one per subscription.

The worst case falls from 800 turns to 28: 20 notices and 8 endings.

### What counts as a message from a person

A message that a person sends in the terminal, in Web Shell, in an IDE or in a channel, including one sent while a turn is running.

Scheduled tasks, background notices, automatic Goal continuations, retries, Mod prompts, messages from other sessions, and automated channel inputs leave the count alone.

The terminal and ACP hosts record a human message when they accept it, including messages queued during a turn. A daemon tells the owning session when it accepts the message. Later delivery of a message already recorded for attendance leaves the count alone. Channel adapters classify the source before delivery and carry the attendance state independently of workflow routing. This also lets a human's explicit mention in GitHub resume notices in the bound session.

## Decisions

| Question                                    | Decision    | Reason                                                                                                                 |
| ------------------------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------- |
| Pause the notices or end the subscriptions? | Pause       | Ending them would need a new approval, and the events in between would be lost.                                        |
| Count per session or per subscription?      | Per session | The cost arises per session. A count per subscription would still be multiplied by 8.                                  |
| The limit                                   | 20          | Enough for a night with one or two events an hour. With many events, the session stops within minutes.                 |
| A setting?                                  | No          | Nobody needs one yet, and adding one later changes nothing for existing users.                                         |
| The limit of 100 notices per subscription   | Unchanged   | It bounds a subscription in a session where a person keeps writing. Whether it is still needed is a separate question. |

## Risks

- **Work through the night.** A session that is meant to handle many events alone stops after the 20th notice until a person is back.
- **Long turns.** Notices that arrive while a turn is running count as well, although they start no turn. During a very long turn the limit can be reached early. The events stay readable, and the next message resumes the notices.
- **Open sessions.** A paused subscription keeps its daemon session open, like one without events today. A subscription with a deadline still ends at it.

## Validation

- **Subscriptions:** the text of the 20th notice; none after it, reminders included; one count for several subscriptions; a message and an approval resume; a message before the limit resets the count and sends nothing; an ending is still reported; a full buffer while paused loses nothing.
- **Sources:** human input resumes without any hook configured. Tests cover queued input and speculative replies, and verify that retries, delegated messages, and automated channel inputs leave the count alone.
- **Real processes:** a terminal session and an ACP session with events that keep arriving. The turns stop at the limit, go on after a message, and no event is missing.

## Acceptance criteria

- Without a message from a person, a session sends at most 20 notices of unread events.
- The last of them tells the model and the user that notices pause and what resumes them.
- After the next message, the model is told of the events that arrived meanwhile and can read all that the buffer or the server kept.
- With Events off, nothing changes.
