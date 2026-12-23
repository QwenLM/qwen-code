# Generated UI quiet frame

[English](generated-ui-quiet-frame.md) | [简体中文](generated-ui-quiet-frame.zh-CN.md)

Status: implemented. [Messages from the view](generated-ui-send.md) later
replaced the **Continue analysis** action described here.

## Problem

A Generated UI card surrounds the view with the host's own controls and text,
all of them always visible: a save status and **Reopen and reset** above the
card, a status line, a **Stop** button, a two-line summary with **Show more**, a
note that refreshing discards changes, **Continue analysis with current
parameters**, and a line that explains that button. On a small form the frame
takes more room than the form. Someone who only wants to read a table has to
work out what seven things mean, and none of them concerns the table.

The frame can also get stuck. It treats an edit as pending until a handler of
the generated code runs for it. A plain form that reads its fields later, a
checkbox without a handler, and tabs built from radio buttons and CSS have no
such handler, so the card says "Parameters changed. Apply them in the view."
for good, and **Continue analysis** stays disabled. In the last case nothing in
the view could apply anything: the user had only opened another tab.

## Goals and scope

- At rest a card shows its title and the view, nothing else.
- The host speaks up when the user should know or do something: loading,
  failure, a dropped interaction, a failed save, a copy or a download.
- No edit leaves the card in a state the user cannot get out of.

Out of scope: letting the view submit by itself, which would replace
**Continue analysis**. That is a [separate change](generated-ui-send.md).

## Design

**Title and view.** The status line shows only while there is no view (waiting,
starting) or after a failure. The summary is for readers without the view, so it
shows when the view failed or never started. Transcripts and hosts without
MCP Apps show it as before.

**No Stop button.** A round is already limited to 250 ms by the interpreter and
to one second by the watchdog, and nothing runs between events, so there is
nothing left for a user to stop. A cancelled tool call, teardown and leaving the
page still stop the activation.

**No pending state.** The `dirty` phase is removed. When no work is in flight, a
card is ready, and a snapshot holds what its controls hold now, whether or not
generated code reacts to them. The snapshot message drops the two fields that
only described the old phase, `appliedSequence` and `baseInputRevision`.

**Continue analysis after a change.** The controller reports `edited` once a
control's value or checked state differs from what initialization left, and
counts a change that is later undone. The button shows from then on; the model
context tag above the composer follows the same rule. Clicks alone, such as
plain button tabs, count as nothing to send. The line that explained the button
is gone.

The button stays enabled while a round runs. Pressing it moves focus out of a
field, the field commits, and that starts a round; disabling the button then
would swallow the click that caused it. The click waits for the round instead
and sends the settled values.

**Notices.** "An older update was skipped" and "may still use earlier
parameters" show only once the view settles, because a queued round usually
replaces the lagging display within milliseconds.

**Reset in a menu.** **Reset view** moves into a menu in the card's top corner.
Its button appears when the pointer is over the card, when it has keyboard
focus, and always on devices without hover. It is still the host's own button
outside the sandbox and does the same as before.

**Outcomes below the view.** The host's bar moves below the frame, so showing an
outcome never moves the view. It holds failed saves and the outcomes of copy and
download. A save in progress or completed stays in the `role="status"` element
for assistive technology, with the same `data-generated-ui-save` attribute, but
is not displayed: the value is saved after every change, and the user needs to
act only when that fails.

**Accent color.** `--gu-accent` mapped to the focus ring color, a mid gray in
the default theme, so a selected tab looked disabled. It now maps to the
inverse surface, which Web Shell sets to its primary color, and
`--gu-accent-text` gives the text color to put on it.

**When not to show a card.** The skill tells the model to answer in text when
the material is only read, even when it has sections.

## Alternatives

- **Keep the controls and shorten their labels.** The number of things to
  understand is the problem, not the length of their names.
- **Keep the pending state and detect handlers.** The controller could ignore
  edits to controls without a handler, but a form that reads its fields when a
  button is clicked would still look unfinished until that click.
- **A collapsed "details" row.** It is one more control that is always visible.

## Risks

- A snapshot can now hold a value the view's own output does not reflect yet,
  such as a field changed before **Calculate** is clicked. The message already
  tells the model to recompute, and never contained derived output.
- Reset is harder to find. It is rarely needed, and a failed or released card
  still offers its own way forward in the open.
- The menu button covers a corner of the card. The frame keeps that corner clear
  of the title.

## Verification

- Frame tests: at rest only the title and the view are visible; the button
  appears after a change and hides when the view stops; a click during a round
  sends once it settles; the summary returns on failure.
- Interaction tests in the real interpreter: a plain three-field form and
  CSS-only radio tabs stay ready and give their current values.
- Host tests: a working save is not displayed, a failed one is; reset through
  the menu clears the saved state before the card mounts again.
- Browser tests: sending, retention and reset flows with the real frame, Worker
  and sandbox.

## Acceptance criteria

- A card that works shows no host text or control until the user changes a value
  or points at the card.
- No sequence of edits leaves a working card unable to send its values.
- Failures of the view, of saving, of copying and of downloading are visible.
