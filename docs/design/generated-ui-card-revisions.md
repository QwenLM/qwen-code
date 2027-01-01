# Generated UI card revisions

[English](generated-ui-card-revisions.md) | [简体中文](generated-ui-card-revisions.zh-CN.md)

Status: implemented by the PR that adds this document.

## Problem

Every `generated_ui_show` call creates a separate, immutable card. When the
user asks to extend a card, for example to add a support option to the
comparator, the model shows a second card and the first stays in the
conversation, fully interactive. Two live versions of one interface then
compete: both accept input, both export, and nothing tells the user which one
is current.

#14019 requires successive requests that extend an existing interface while
retaining compatible state, and asks the comparator case to verify the
version and state relationship. The acceptance evaluation (#16811) fails
`comparator.extends-existing-card` for this reason, with both the reference
documents and the gating model. The plan in #14019 assigns this to stage 8,
after copy and download ([generated-ui-copy-download.md](generated-ui-copy-download.md)).

## Goals and non-goals

Goals:

- A call can name the earlier card it revises.
- Web Shell shows the earlier card as replaced by the newer version, with a
  way to reach it, and the earlier card no longer shows a live view or accepts
  input.
- The relationship comes from the transcript, so it holds after reload, after
  reopening the session and in every browser.

Non-goals:

- Updating a card in place or moving its live frame. A revision is a new
  document, so its JavaScript starts fresh anyway; only a same-page frame move
  could keep the old frame, and only in browsers that support it.
- Carrying a card's saved `ui.state` into its next version. See Follow-up.
- Host-side migration of input values. The model already rebuilds the new
  version from the current values attached to the user's message, and a
  revision may intend to reset them.
- Revisions for MCP Apps other than the bundled Generated UI card.

## Tool contract

`generated_ui_show` gains one optional input field:

```ts
revises?: string; // the cardId of an earlier card, e.g. "gc_..."
```

The server checks only its format, the same pattern as the card id it mints.
It cannot know whether the card exists, so it does not check that. The field
is recorded in the document in the result's `_meta`. It is not part of the
document hash, so two calls with the same view and different targets still
share a `documentId`.

The result's `structuredContent` now carries the new card's `cardId`. Core
already passes structured content to the model, which therefore sees the id
it must pass later. Results recorded before this change have no `cardId` in
their structured content and still parse.

The tool description for the bundled provider says how to revise a card. For
the manually installed provider it says that Web Shell ignores `revises`
there.

## Web Shell behavior

The message list scans its loaded messages in order. For each bundled
Generated UI result it records the card id and where the result is. A later
bundled result whose `revises` names a recorded card marks that card as
replaced by it. When several later cards revise the same card, the latest
wins. A `revises` that names no earlier loaded card is ignored and the card
shows as usual.

A replaced card renders as a static entry instead of the App:

- the card's title and summary, as in the static fallback;
- the note that a newer version replaced it;
- a **Go to the newer version** button that reveals the newer card if its
  tool group is folded and scrolls to it.

The entry carries `data-generated-ui-replaced-by` with the newer card's tool
call id and contains no frame. If the card was live, its activation parks
hidden and inert, like any card that leaves the view, until it expires; a
parked card cannot take input, send messages, save state or perform copy and
download.

Because the relationship is derived from the current messages, removing the
newer card also removes the relationship:

- **Rewind or delete** of the revising message shows the earlier card again,
  with the same retention and reopen behavior as any card that was out of
  view ([generated-ui-retention.md](generated-ui-retention.md)).
- **Reload and reopen** recompute the same relationship from the transcript.
- **Disabled sessions** show the replaced entry instead of the summary-only
  fallback. The static HTML export carries only tool result previews, so it
  cannot reconstruct card revisions. The transcript-only bundle excludes
  revision handling.

Rewind and delete follow from recomputing the relationship from the current
messages; they are not exercised in a browser.

The newer card itself shows nothing extra. Only cards whose results the list
has loaded take part, so a revision of a card in history that is not loaded
has no effect until that history is loaded.

## Skill

The Generated UI skill gains a short section on revisions: when the user asks
to change or extend a card shown earlier, call `generated_ui_show` again with
a complete document and pass the latest version's `cardId` as `revises`. Keep
the element IDs and formats the user relies on, start from the current values
attached to the message, and omit `revises` when the user asks for a separate
card.

If a revision fails with `VIEW_ERROR`, the corrected submission keeps the
same `revises` value so it still replaces the original card.

## Acceptance check

`comparator.extends-existing-card` asked the follow-up card to render in the
first card's frame, which a version chain does not do. It now checks the
version relationship that the comparator criterion names:

- the first card is shown as replaced and its entry points at the follow-up
  card's tool call;
- the first card has no frame left, so it cannot respond;
- the follow-up card has support checked.

`keeps-choices`, `exports-current-csv` and `reset-via-follow-up` are
unchanged. The reference comparator's follow-ups pass the latest card id as
`revises`, and the pin flips to pass.

## Risks

- **A model that forgets `revises`** gets today's behavior: two cards. The
  check measures whether the gating model passes it.
- **A wrong `revises`** that names another live card replaces that card. The
  entry keeps its summary and the newer card is one click away; rewinding the
  turn restores it.
- **A stale id.** A revision that names an older version replaces only that
  version, so the newest version stays live next to the new card. The skill
  asks for the latest version's id, and in the live comparator run each
  follow-up named the latest one.
- **Parking.** A replaced card that was live parks like any unmounted card and
  counts toward the four parked instances until it expires.

## Validation

- Contract tests: `revises` format, `cardId` in structured content, old
  results still parse.
- MCP tests: the tool description for each provider.
- Web Shell tests: the relationship scan (order, latest wins, unknown targets,
  non-bundled results), the replaced entry, and its button scrolling to the
  newer card.
- Replay: `comparator.extends-existing-card` passes and every other pin is
  unchanged.
- A live run of all four cases with the gating model, reported in the PR.

## Follow-up

Saved state inheritance: when a revising card first loads and has no saved
state of its own, it could read the replaced card's saved value. That needs
the daemon's state route to accept the earlier card with an ownership check
that both cards belong to the same session. The model cannot see a card's
saved state, so the card's JavaScript would have to accept the earlier shape.
No acceptance check measures it today.

## Acceptance criteria

- A follow-up call with `revises` replaces the earlier card in Web Shell: the
  earlier card is a static entry that links to the newer one and runs nothing.
- The relationship survives reload and reopen and is undone by rewinding or
  deleting the revising message.
- Unknown or non-bundled targets change nothing.
- The comparator's extend check passes in replay and in a live run.
