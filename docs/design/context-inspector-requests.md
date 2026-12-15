# Web Shell: compare model request structure

[简体中文](context-inspector-requests.zh-CN.md)

## Problem and scope

A transcript does not prove what a provider adapter received. Inspect live main-chat requests without disclosing their contents. Do not read history, enable logs, poll, or call a model for inspection. Managed and older backends cannot supply this view.

## Decisions and constraints

- Start disabled. The user explicitly starts capture for one live session. Collapse hides the panel; it does not stop capture. Stop, session disposal and session reset wipe the buffer. Clear rotates the comparison key and keeps capture enabled.
- Mark a non-fork chat request by object identity. Observe it at provider adapter invocation. Exclude auxiliary and subagent calls. This is not proof of HTTP delivery. Show configuration slots first, then parts in input order. A user role can include synthetic context.
- Store only structural labels, positions, numeric counts, outcomes and session-keyed HMACs. Do not retain excerpts, arbitrary identifiers, tool names, arguments, results, credentials, headers, media bytes or reasoning. A role or a secret detector cannot prove that text is public. Approximate part tokens from serialized length divided by four. Show provider input counts only when reported.
- Keep at most 12 requests, 80 entries per request, eight compression events and 256 KiB of serialized records per session. Do not compare truncated sequences. Match fixed slots by kind and ordered parts by longest common subsequence of keyed identities. A replacement in the body appears as removal and addition.
- Only a recorded compression event can connect the previous and next captured adapter calls. Missing, pending and evicted samples do not enable comparison. A token drop alone proves nothing. A comparison also includes intervening messages.
- HTTP reads and strict mutations use the trusted live session owner, archive lock and generation check with no primary fallback. ACP-HTTP requires trust and connection ownership. Reject stale session IDs before mutation. Return HTTP snapshots with `Cache-Control: no-store`.

## Acceptance

Verify opt-in without backfill, arbitrary canary exclusion, session isolation, ordered entries, added and removed locators, compression pending then ready, eviction and stop. Compare the global CLI and a bundled daemon against a local provider in desktop, tablet and phone WebKit. Require no extra model requests on read and 44 px touch controls.
