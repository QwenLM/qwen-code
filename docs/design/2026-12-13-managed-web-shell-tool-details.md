# Managed Web Shell cards for every recorded tool

[English](2026-12-13-managed-web-shell-tool-details.md) | [简体中文](2026-12-13-managed-web-shell-tool-details.zh-CN.md)

Status: Implemented (item 6 of QwenLM/qwen-code#20258), 2026-12-13. Reopening a card reuses the earlier read since #20486 (2026-12-14); before it, a reopened card read again.

## Problem and current state

Hosted publishes each tool call to Web Shell as a safe `item.tool_call.updated` event: kind, call ID, title, status, Todo snapshot and source sequence. It never carries the call's arguments or output. Managed Web Shell fills them in on demand through the saved details read ([server design](2026-12-12-managed-tool-details-coverage.md)), but only for two card kinds:

- The details loader runs only when the expanded card is a Shell or ReadFile card.
- Every other card opens empty in a Hosted Session. This includes MCP calls, web fetches, globs, child agents and the other cards drawn by the generic Arguments/Result panel. File writes and edits show no content or diff. Skill, question and advisor cards show nothing either.

The server already returns bounded details for every recorded tool call. It also states what is missing: `inputStatus` (`available`, `too_large`, `unavailable`), `resultStatus` (`available`, `omitted`, `unavailable`) and `mediaOmitted`. Web Shell reads none of these fields, so a card with arguments over 4 KiB, a call with no recorded result, or a result with images gives no hint why it is empty.

The two Managed views that provide the loader (the Sessions page and the child Session dialog) each carry their own copy of the same mapping code.

## Goals and scope

### Goals

- Load saved details for every expanded Managed tool card that lacks its arguments or output, not only Shell and ReadFile.
- Show the loaded arguments and result in the generic panel, the loaded diff in edit cards, the loaded content in write cards, and the recorded error of a failed edit or write.
- Say when arguments were too large to show, when no result was recorded, and when media in the result was left out.
- Use one loader for both Managed views.
- Leave loading unchanged in every view without a details loader (the local daemon Web Shell and exported transcripts): they make no read and show no notes. Only the edit and write card fallback below changes what those views render.

### Out of scope

- Server, contract or event changes. The read and its fields already exist.
- Showing media. The read never returns media; the card only says it was left out.
- A note for `resultStatus: omitted`. The read returns the Harness's own omission notice as the output text, so the card already shows it.
- A note for `inputStatus: unavailable`. The call is missing from retained history, which the card cannot explain better than leaving Arguments out.

## Design

### Which cards load

The details wrapper is enabled for every expanded card whose tool group is visible, instead of only Shell and ReadFile cards. The loader keeps its existing guards: it runs only when a loader is provided (Managed views only), only after the card has settled, and only when `args` or `rawOutput` is missing. A loaded result is kept per loader, call ID, status and source sequence, so collapsing and reopening a card does not read again.

The generic panel moves inside the same wrapper. Whether it shows an Arguments or Result section is decided from the loaded tool rather than the published one. The decision moves into a helper, but its rules are unchanged.

### Edit and write cards

Edit cards already build their diff from `old_string`/`new_string` arguments, so loading the arguments is enough for a completed edit. The card's text fallback, however, reads only the event's content blocks, which Hosted never sends. When an edit or write card has no diff and no content blocks, it now shows:

- for a failed or cancelled call, its recorded output text, such as the denial or error message;
- otherwise, a write call's `content` argument as plain text.

This is a fallback in the card only. The shared diff builder is unchanged, so the artifacts view is not affected. The local Web Shell uses the same card, but its events carry content blocks, so a local card reaches the fallback only when the call has neither a diff nor any content block.

### Notes

The loader turns the read's status fields into notes:

| Read field                    | Note                                          | Shown on                             |
| ----------------------------- | --------------------------------------------- | ------------------------------------ |
| `inputStatus: "too_large"`    | Arguments are too large to show.              | Every card                           |
| `resultStatus: "unavailable"` | Output is unavailable for this tool call.     | Every card except Shell and ReadFile |
| `mediaOmitted: true`          | Images and files in the result are not shown. | Every card                           |

Shell and ReadFile cards already print the "Output is unavailable" text when no output was recorded, so the result note is skipped there to avoid saying it twice. The note reuses that existing string. Only the other two strings are new, added to the English, Simplified Chinese, Traditional Chinese, Russian and Arabic catalogs. A server that predates these fields sends none of them, so no notes appear.

### Shared loader

A new `managed-tool-details.ts` builds the loader from the provider's details reader, the Session, the client ID and the truncation label. Both Managed views use it in place of their own copies. It keeps the existing mapping: the item ID is the last segment of the call ID, a structured Shell result wins over text, `null` output maps to no output, and truncated text gains the truncation label.

## Files affected

- `packages/web-shell/client/components/messages/tools/ToolDetailsContext.tsx`: the loader returns notes; the wrapper passes them to its children.
- `packages/web-shell/client/components/messages/ToolGroup.tsx`: load for every card, generic panel inside the wrapper, notes, edit and write card fallback.
- `packages/web-shell/client/components/managed/managed-tool-details.ts` (new), `ManagedSessionsPage.tsx`, `ManagedChildSessionView.tsx`: shared loader.
- The five Web Shell catalogs: two new strings.
- `packages/managed-agent-server/README.md` and the [server design](2026-12-12-managed-tool-details-coverage.md)'s open question: point here.
- Tests: `ToolDetailsContext.test.tsx`, a new `managed-tool-details.test.ts`, updated loader assertions in `ManagedSessionsPage.test.tsx`, and the Managed progress Playwright spec.

## Risks

- Readers now see more of each call in the UI: write content and edit diffs up to 4 KiB, and full MCP arguments. These are the same readers who can already read Shell commands, and the server read was widened to every tool in the server design above.
- A failed write or edit card opens expanded by default, so it reads its details as soon as its group is visible, as Shell cards already do.
- While a generic card loads, the card is replaced by the loading line, as Shell and ReadFile cards already are.

## Validation and acceptance

- An expanded MCP card in a Managed Session reads its details once and shows the recorded arguments and output. A collapsed card reads nothing.
- An edit card shows the diff from loaded `old_string`/`new_string`. A write card shows the loaded `content`. A denied write or edit shows its recorded error.
- Arguments over 4 KiB show the too-large note. A generic card with no recorded result shows the unavailable note. A result with media shows the media note. A Shell or ReadFile card with no recorded result shows the unavailable text once.
- A card that already carries its arguments and output does not read.
- With no loader, every card kind renders as before, apart from the edit and write card fallback above.
- Both Managed views use the shared loader; switching Sessions still binds reads to the new Session.
- Web Shell typecheck, lint and the touched unit tests pass; the Managed progress Playwright spec passes.

## Open questions

- None.
