# Inbox Agent S4: read-only Web Shell triage

[English](inbox-agent-s4.md) | [简体中文](inbox-agent-s4.zh-CN.md)

## Problem and scope

The Event Inbox derives a local queue from session cards and daemon issues. Reading each session does not scale. Add an optional assistant in the existing workbench, not a page or session header action. Keep queue filters, selection and the existing side session. Server integration, policy, execution and acknowledgements are outside S4.

## Design

- `packages/sdk-typescript` uses authenticated daemon REST, independent of the active session. On inbox mount, GET `/daemon/inbox/agent` discovers `models[{id,label}]` and `messages[{role,text}]`. Without a usable response or models, keep the original UI. No polling or model invocation for discovery.
- `packages/web-shell` discloses before submission that only explicit analysis or questions send event summaries from **all authorized workspaces** to the selected model, regardless of filters. POST the same path with `modelServiceId` and optional `question`. Disable repeat submissions in flight; preserve the draft on failure. Closing cancels client waits, not necessarily server work. Replace local messages when a reply reports `reset` for a fresh server context; otherwise append the validated turn, keeping prior history visible after a model switch or failed follow-up until the next successful analysis.
- Render `answer`, history and the latest `groups[{title,reason,disposition,eventIds}]` as text only, ordered by `human`, `watch`, `info`. Resolve IDs exclusively against that response's `events[{id,version,kind,workspaceId?,sessionId?,summary,occurredAt}]` (epoch ms). Never interpret instructions or pass them into chat.
- Server IDs are not queue IDs. Require a trusted workspace ID and session ID. Missing references stay inert. The side preview uses `workspaceById().getSessionTranscriptPage()` and `WebShellTranscript` in read-only mode (latest 250 events), never attaching to a live session or falling back to primary. Narrow back returns to the analysis before the queue.

## Acceptance and integration

Verify auth and payloads in SDK tests; exercise discovery failure, explicit model choice, follow-ups, inert text, source targeting, queue retention and narrow back in Chromium. The integrating daemon must enforce authorization, retain history and provide unique event IDs within a response. History contains no groups; only fresh analyses can provide source links.
