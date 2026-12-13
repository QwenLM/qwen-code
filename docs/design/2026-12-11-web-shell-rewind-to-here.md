# Web Shell: rewind to before a user message

[English](2026-12-11-web-shell-rewind-to-here.md) | [简体中文](2026-12-11-web-shell-rewind-to-here.zh-CN.md)

Status: proposed with implementation (issue #19626).

## Problem

When a reply goes wrong, for example a local model stuck repeating one word, every later prompt resends that reply until the turn is removed from the conversation. The daemon can already rewind a session to just before a given prompt, and `/rewind` opens a dialog that lists every turn. But there is no way to start the rewind from the message you want to roll back: you have to remember the command and find the turn in a list.

## Current state

- Each message has an action row (`MessageTimestamp`): timestamp, copy, and an overflow menu. User messages can also be edited (newest turn only) and deleted.
- `RewindDialog` opens only from `/rewind`. It loads the session's rewind snapshots and resolves each one to a transcript row by its daemon prompt identity (`daemonPromptId`, through `findDaemonRewindUserBlock`). A snapshot whose identity is missing or duplicated is listed as unavailable.
- Confirming the red rewind button is the only action that rewinds. The dialog rewinds the conversation only; files are not changed.

## Goals

- One button on each user message that opens the existing rewind dialog with that turn already selected.
- No new matching logic, no new daemon route, no change outside `packages/web-shell`.

## Non-goals

- Rewinding without the dialog's confirmation.
- Rewinding files (the dialog stays conversation-only, as with `/rewind`).
- A new picker or a different dialog.

## Design

### Entry point

A rewind button (rotate-counter-clockwise icon, label "Rewind to before this message") sits in the user message's action row, next to copy. Clicking it resolves the row to its prompt identity and opens `RewindDialog`.

### When the button is shown

The button is shown only on a user message that:

- resolves to a turn the dialog can target (see "Resolving the turn");
- is not an agent-to-agent message (`agentMessage.sentTo`);
- is not in a historical (frozen) transcript viewport (the row checks the frozen flag itself, and the viewport also withholds the handler);
- and only while no reply is streaming. This uses the same `isResponding` flag that already gates the edit action, so the row does not flicker differently from edit.

### Resolving the turn

One rule decides whether a row is a rewind target: the row's `promptId` must resolve back to that row alone, the rule `findDaemonRewindUserBlock` (the lookup the dialog already uses) applies. Only rows that are conversational turns count: injected rows (mid-turn messages, background notifications) are skipped, so a turn whose identity an injected row also carries still resolves, while the injected row itself does not. A row without an identity, or whose identity two turns share, does not resolve.

The rule lives next to the other user-block helpers (`rewindableUserBlockIds` and `rewindPromptIdForMessage`). `rewindableUserBlockIds` builds the set of rewindable rows in one pass, once per transcript change, and the list checks each row against that set, so rendering does not re-scan the transcript per row. The same helpers resolve the turn on click and back the existing edit-and-resend and cancel-and-rewind paths, which keep their own "exactly one snapshot" checks. A test pins that the helpers agree with `findDaemonRewindUserBlock`.

Because the gate and the click use the same rule, an unresolvable row has no button rather than a button that fails. The click re-checks against the latest transcript; if the row stopped resolving in between, the dialog is not opened and a toast says the message has no rewind point.

### Pre-selection

`RewindDialog` gains an optional `initialDaemonPromptId`. Once the snapshots load, the dialog moves the cursor to the available snapshot with that `daemonPromptId` and marks it selected. The rewind still happens only when the user clicks the red button. If no available snapshot matches, for example because the daemon kept no snapshot for that turn, nothing is selected and the dialog says that the message has no rewind point; the user can still pick another turn from the list, which clears that notice. Picking a row does not clear other messages, such as a rewind failure. A pick made after the pre-selection survives transcript updates while the dialog is open. `/rewind` opens the dialog without a pre-selection, as before.

## Design decisions

### Gate on the prompt identity, not on the session type

Triage asked to hide or disable the button in git worktree sessions, on the assumption that they do not expose the same prompt identity. We checked this against a real daemon: a session created with worktree isolation and a local session in the same repository both return rewind snapshots with a `daemonPromptId` for every turn, in the same form. Hiding the button for every worktree session would therefore remove a working entry point.

Instead, the button is gated on what the dialog actually needs: a row whose prompt identity `findDaemonRewindUserBlock` resolves back to that row. Any session that lacks the identity, for whatever reason, gets no button; a session that has it gets a working one. This also avoids a second matching path.

### Reuse the edit gate for streaming

The streaming predicate is the existing `isResponding` flag used by the edit action. A separate predicate could disagree with edit for a frame and make the row flicker.

## Validation

Unit tests, colocated:

- `MessageList.rewind.test.tsx`: the button opens the rewind for its own message; it is hidden while a reply is streaming and returns once idle; it is hidden on a user message that does not resolve to a rewind target, and in a frozen viewport.
- `TranscriptViewport.test.tsx`: the frozen viewport withholds the rewind handler and restores it when returning live.
- `userBlocks.rewind.test.ts`: a row resolves to its identity; a row without an identity, a row not in the transcript, rows sharing an identity, and an injected row sharing its owner's identity do not; the one-pass set agrees with `findDaemonRewindUserBlock` for every row of a mixed transcript.
- `RewindDialog.test.tsx`: opened without an identity, as from `/rewind`, it selects nothing and shows no notice; the given identity's turn is pre-selected and the rewind still waits for the button; an identity with no snapshot, or a duplicated one, selects nothing and shows the notice; picking a turn clears that notice but keeps a rewind failure; a pick survives a transcript update.
- `i18n.test.ts`: the button label and the no-rewind-point toast are translated in all five catalogs, so a dropped translation does not silently fall back to English.
- `AppRewindButton.test.tsx`: a row that stopped resolving before the click shows a toast and opens no dialog; `/rewind` after a closed button-opened dialog has no pre-selection.

Each new test was checked to fail when the behavior it covers is removed: the render gate, the frozen-viewport gate and override, the streaming gate, the uniqueness rule, the click-time re-check, the `/rewind` reset, the availability and apply-once guards of the pre-selection, and the conditional notice reset.

Manual check on a desktop build: in a session with a local model, send three prompts, click the button under the second one, confirm, and check that the next model request no longer contains the second and third turns.

## Acceptance criteria

- The button appears on rewindable user messages and is absent while streaming, on messages that do not resolve to a rewind target, and in historical viewports.
- Clicking it opens the rewind dialog with that turn selected; nothing is rewound until the red button is clicked.
- `/rewind` behaves as before.

## Open questions

None.
