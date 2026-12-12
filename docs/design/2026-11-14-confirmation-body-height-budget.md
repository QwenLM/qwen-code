# Confirmation body height budget

[English](2026-11-14-confirmation-body-height-budget.md) | [简体中文](2026-11-14-confirmation-body-height-budget.zh-CN.md)

Status: implemented on branch `fix/confirmation-body-height-cap` (PR #17132).
The scope was cut back twice: once when a review round showed the change had
grown past the bug, and again when the capped wrapper that round left behind was
itself removed, for the reason recorded under Design. This document describes
the change that shipped together with the holes it deliberately leaves open, so
that a reader can tell a known gap from an unnoticed one.

## Problem

An inline tool confirmation stacks a body (diff, command, plan, prose prompt,
MCP label) above the question line and the approve / deny options. The pending
region is clipped at the bottom of the viewport, so when the body is taller
than the terminal the question line and every option fall below the fold: the
user sees body text and has no way to answer. This is the bug the PR fixes.

The first iteration of the fix wrapped the body in a capped,
`overflow="hidden"` box. Review showed that cap is correct in direction but
wrong in four ways:

1. **The wrapper recomputed the budget at a different moment than the body
   branches did.** Options are spliced into the list and the auto-mode banner is
   folded into the body after the body branch has already sized itself, so the
   wrapper's re-evaluation charged the body for an option row twice and for a
   banner that is inside the very content it was clipping. With an approval
   classifier unavailable and a 12-row terminal, the exec command text
   disappeared entirely and left blank rows where it used to be.
2. **The compact cap was applied per body branch, never to the wrapper.** A
   confirmation hosted inside a compact subagent banner still received the full
   terminal-sized budget, so the cap the compact path advertises did not hold.
3. **Clipping was silent and could be non-contiguous.** An Ink ancestor with
   `maxHeight` shrinks the wrapped rows that make up long content
   (`flexShrink` defaults to 1) instead of cutting the tail, so a long block can
   show a scattered sample of itself with no hidden-lines marker — which reads
   as the complete list.
4. **In the `info` type the prose prompt took the whole budget.** The block
   listing the URLs that will be fetched is laid out after the prompt, so it is
   the first thing evicted — precisely the content that matters for the
   decision.

Together these make an approval that is not informed: a prompt that names no
host can offer `Yes, allow once` while the authorized destinations are
invisible.

A fifth finding arrived during the cut-back and removed the wrapper itself. An
ancestor with `maxHeight` shrinks an over-tall child, but the child's `Text`
still paints every line, so those lines land on top of the rows drawn after
them. With the wrapper in place, an inline-Markdown fetch prompt, 30 hosts and a
12-row grant rendered this:

```text
   finding 1: the ordering caveat restated at
   URLs to fetch:
    - https://e.com/0
    - https://e.com/1ering caveat restated at
```

The last row is two different lines printed into one row. The same wrapper at a
10-row grant bounded the frame by dropping every host: header, count and
addresses all gone, prose kept its row. A cap that cannot be paired with a
measurement of what it is clipping is not a truncation; it is an overlap and an
eviction. The shipped change sizes each body branch against its own grant and
adds no box around the result.

## What this change guarantees

Measured against the render, not inferred from the code:

- For every confirmation type whose body this component sizes, the question line
  and the options stay on screen at any granted height that can hold them. The
  frames witnessing that claim are the `info`, `exec` and `edit` cases in this
  component's test file; `plan` and `mcp` rest on the chrome-only grant their
  branches already took, and what they lose inside the body is in the gap list
  below. Two arms sit outside the claim: `ask_user_question` returns its own
  dialog before any budget is taken, and the body grant floors at one row — a
  floor that predates this change — so a height shorter than the chrome plus that
  row yields a frame taller than the grant.
- A confirmation with destinations to name never shows none of them. The host
  block gives up its counted footer, then its extra hosts, and never its last
  host.
- Except at a grant smaller than that block's own cost, or at a terminal too
  short for the dialog's own floor, a body this component sizes stays within the
  rows its branch was granted. At the first of those the block is drawn anyway
  and the frame runs past the grant by up to two rows; the transcript's own crop
  takes those rows off the top, which is what this confirmation already relied on
  before the change. The second is the one left open: the width by height sweep
  under Validation puts a number on it — 44 of 66 cells overrunning, by at most 9
  rows, against 66 of 66 cells and 32 to 127 rows on the merge base.
- In compact mode a confirmation body never exceeds `COMPACT_BODY_MAX_LINES` of
  content plus the measured auto-mode banner, including when it is hosted inside
  a compact subagent banner.
- When a fetched-host list is cut and a row was left for the footer, the block
  says how many hosts are missing.
- When prose is cut to make room for the hosts it describes, the cut is
  announced in place whenever a row was spare to announce it. That is the
  plain-text arm; the inline-Markdown arm sits in the gap list.

## Design

### One grant per branch, and no cap added

`availableBodyContentHeight()` is the only source of body rows. It subtracts the
surrounding chrome — outer padding, the question line, the margins, the option
list and the measured auto-mode banner — from the grant, and floors the
remainder at one row. The option count already carries the extra `Switch to
Default Mode` row that is spliced in later, so every branch reads the grant at
the same moment: after its own branch has pushed its options, before that
splice. The `info` branch reads it into `grantedBodyHeight` and spends it across
the host block and the prose; the `exec`, `edit` and `plan` branches still size
themselves with the arithmetic they had before this change.

The box around the body stays exactly as this change found it: a `flexGrow` box
with no height cap, so it clips nothing on its own. Clipping belongs where the
measurement is: a branch that has counted its own rows can cut them and say what
it cut, while a box capped around the whole body can only clip blind, and blind
clipping is the overlap quoted above. This is also why the unmeasured arms in the
gap list stay visible gaps instead of vanishing inside a fixed-height frame —
that frame never described them either.

### The banner is measured once

The auto-mode fallback banner is chrome folded into the body, so the body grant
gives up its rows. The grant and the banner's own render read the single
`autoModeFallbackHeight` measurement, which is why the banner is charged exactly
once — the double charge in defect 1 came from measuring it in one place only.

### The compact ceiling

`compactClamp` applies `COMPACT_BODY_MAX_LINES` to the `info` grant, the one
branch that had been ignoring it; the `exec`, `edit` and `plan` branches already
clamped their own bodies to the same ceiling, and this change leaves those
clamps alone. An undefined grant is left uncapped on purpose: no height means
full-detail mode, and capping it would hide rows no shortcut can bring back. The
older per-branch clamps instead fold an undefined grant into the compact ceiling
(`bodyHeight ?? COMPACT_BODY_MAX_LINES`), so the two conventions differ and are
worth reading together.

### The info body: destinations first, prose takes the remainder

Inside the `info` branch the host list is costed before the prose is sized, so
the list keeps its rows and the prose takes what is left (defect 4). That
costing covers the plain-text arm; the inline-Markdown arm gets no prose budget
at all, which the gap list records. The list is sliced by hand — whole entries,
counted — because `MaxSizedBox` cannot carry it: its row walker only
understands `<Box>` rows whose descendants are all `<Text>`, and each URL row
renders inline Markdown, so handing it those rows would drop text silently.

Cost is the rows an entry paints, not the number of entries. A host wider than
the body column wraps, so a block priced one row per entry overruns the grant it
was given, and the overflow is the list's tail — which is what makes a truncated
list read as a complete one. The counted footer is priced by its own rendered
rows for the same reason: narrow enough, it wraps like any other row.

The block surrenders rows in a fixed order: first its counted footer, then its
extra hosts, and never its last host. What is left for addresses once the header
and the trailing margin are paid for decides how much prose survives. Below two
address rows the footer is dropped rather than a host, because one destination
named on screen beats none named plus a count of what is missing. Below the
block's own cost the block is drawn anyway: the frame runs past the grant by up
to two rows instead of rendering a confirmation that names nothing. Observed at a
one-row grant — three block rows where one was granted — with the question line
and both options still on screen beneath it.

`MaxSizedBox` keeps a row for its own hidden-lines footer and floors its budget
at `MINIMUM_MAX_HEIGHT` (2). A prose budget below that floor cannot hold prose
_and_ announce losing it through that box, so the branch writes the
announcement itself. One spare row renders `... prompt hidden ...`. No spare row
renders nothing: hosts were sliced in that case, so their block already spent
every row. Slicing hosts at all therefore drops plain-text prose silently, which
is a gap entry below.

## What is still missing

Each of these was checked against a render. They are open on purpose: closing
them means moving layout code that this PR's size no longer justifies.

- **A frame that fits the grant can still disclose incompletely.** A
  twelve-destination confirmation at 30 columns and a 12-row grant names one
  destination, drops the count of the other eleven, replaces the prompt with
  `... prompt hidden ...`, and still offers a live `Yes, allow once`. Nothing
  overruns: the layout is exact while the subject being authorized is thin. No
  row arithmetic in this component closes that, because the rows are spent as
  designed — the block keeps its last host and gives up its count and then its
  prose, in that order. This is a decision-readiness gap rather than a height
  gap, and it is the subject of #17715 (see
  [permission decision readiness](2026-11-18-permission-decision-readiness.md)).
  Every height figure in this document, including the sweep under Validation,
  measures layout fit and not complete inspection of the subject.
- **Inline-Markdown prose is never measured.** The built-in WebFetch
  confirmation draws its prompt through the inline renderer, which has no budget
  of its own and gets none from this component, so that arm stays unbounded.
  Observed with 30 hosts, a 40-paragraph inline prompt, a 12-row grant and a
  50-column width: the frame is 131 rows and the question line lands on row 127,
  even though the host block inside it is cut to two hosts and counted. The same
  input on `main` gives 158 rows and row 154, because there the block paints all
  30 addresses — so this arm moved towards the fold without reaching it. Nothing
  says how much prose was dropped: no marker, and the reveal hint does not light
  for it. Measuring it properly means measuring how the inline renderer draws —
  indents, stripped markers, rendered link targets — which is Markdown layout
  work a confirmation component should not own. The capped wrapper this branch
  carried for a round made that frame fit by printing the prose across the host
  block, quoted in the Problem section: it hid the gap rather than closing it.
  This is the case that most directly undercuts the informed approval the change
  is about, and the strongest argument for the protocol-level answer tracked as
  issue #17715 (see
  [permission decision readiness](2026-11-18-permission-decision-readiness.md))
  rather than for more arithmetic here.
- **A grant smaller than the host block's own cost lets the frame run past it.**
  At a one-row body grant the block costs three rows, so this component's frame
  comes out two rows taller than the grant. The transcript's pending-region crop
  takes those rows off the head. The alternative — drop the block — is what the
  capped head did at the same grant, and it produced a fetch confirmation naming
  no destination while still offering approval.
- **A prose block dropped with no row spare is not announced in place.** This is
  the ordinary outcome whenever the host list gets sliced at all: the block
  costs the whole grant and the prose takes zero rows. Only the reveal hint can
  say anything was lost, and it does not light for a hand-cut host list or a
  dropped prose block: overflow registration comes from `MaxSizedBox`, and those
  two cuts are made by this component.
- **Exec warnings are not measured.** Eight long warnings in a 12-row grant at
  50 columns print all eight under a two-row command, and the frame comes to 18
  rows against a grant of 12. The list neither truncates nor scatters; it
  over-runs, and the crop decides. The frame is byte-for-byte what `main` renders
  for the same input — the change leaves the exec branch's own arithmetic alone.
- **MCP identity rows are two unmeasured rows.** Long server and tool names wrap
  to four rows at 50 columns and the frame comes to 13 rows against a 4-row
  grant, again identical to `main`.
- **Plan cuts inside `MarkdownDisplay` still go unannounced to the reveal
  hint.** That component draws its own in-place hint and registers no overflow,
  and this change does not register one on its behalf. The
  `o open full plan in editor` row stays always present, as before.
- **The reveal shortcut is not unconditional.** `ctrl-s` clears the height
  constraint only when the input buffer is empty; with a draft typed, the same
  key stashes it and every height budget stays. The hint does not know that.
  Making the reveal win while a confirmation holds the keyboard means suppressing
  an intentional binding, which is a larger change than this PR.
- **Other destinations are untouched.** The alternate confirmation renderer
  (`packages/cli/src/ui/opentui/dialogs-confirm.tsx`) draws its own layout, and
  the shell-level pending-region clamp in `MainContent.tsx` is unchanged.

## Constraints

- `MaxSizedBox` requires `maxWidth` whenever `maxHeight` is set, reserves a row
  for its footer, floors its budget at `MINIMUM_MAX_HEIGHT` (2) — a budget of 1
  still renders one content row plus that footer, so the box costs one row more
  than asked — and reports an error for row children it cannot walk.
- A one-row grant can never be announced by a marker alone: the marker is a row,
  so the clipped content and the marker must be costed together.
- `MaxSizedBox` cuts from the tail only when told to: content whose head is the
  part that matters needs `overflowDirection="bottom"`, and the default cuts the
  head and prints `... first N line(s) hidden ...`.
- Clipping and measurement have to meet in one place. A box that knows only its
  own height can never say what it cut, and Ink shrinks an over-tall child while
  its `Text` still paints every line — so an unmeasured body under a `maxHeight`
  ancestor overlaps the rows drawn after it. Anything that might overflow has to
  announce its own truncation, and a backstop that cannot announce anything is
  worse than the overflow it hides.
- Fixing defect 1 required only that the grant be read at one moment, before the
  splice, and that the banner be measured once. Anything else added to that fix
  was scope, and was removed — including the wrapper cap that defect 1's fix
  originally lived in.

## Reading the whole body

The ability to read the whole body already exists and is global rather than
per-type: `ctrl-s` (`Command.SHOW_MORE_LINES`) clears `constrainHeight`, which
turns every height budget in this component into `undefined`, and
`MainContent.tsx` lifts its own pending-region clamp once the stream has settled
into a static confirmation, so the full body renders into the terminal
scrollback and stays interactive (#6809). The shortcut reaches the global
handler even while a confirmation holds the keyboard, subject to the empty-buffer
condition above.

The security argument does not depend on that reveal: with or without it, the
question line and the options are visible.

## Validation plan

Unit tests colocated with the component. The file holds 66 tests; the eight in
the new describe were written for this change, and seven of them are red on the
merge base (7 failed | 59 passed) while all 66 are green here. The eighth guards
against charging the auto-mode banner twice; it is green on the merge base too
because that double charge was introduced and then removed inside this branch's
own history.

- 30 hosts with a plain-text prompt in a 12-row grant: the frame is 12 rows, the
  question line is on row 8, and the `URLs to fetch:` header, the first two hosts
  and `... 28 more URLs hidden ...` are visible with no scattered sample. The
  same input on the merge base measures 44 rows with the question line on row 40.
- The same confirmation in a 10-row grant: the header and one host and no footer
  — the count is what gets given up — and the frame still fits the grant.
- The same confirmation with thirty hosts whose query string pushes each one past
  the column, at 50 columns and a 12-row grant: 74 rows with the question on row
  70 on the merge base, because thirty hosts cost sixty rendered rows while the
  block was booked as thirty; 12 rows and row 8 here, one host named across the
  two rows it actually paints.
- Twelve hosts at 30 columns in the same grant: the counted footer wraps too, so
  a footer booked as one row overruns the same way — 38 rows and row 34 on the
  merge base against 12 rows and row 8 here, with one host named and the prose
  announced in place instead.
- The same confirmation in an 8-row grant: one host named, the question line and
  both options on screen, and deliberately no height assertion, because this is
  the grant at which the block runs past what it was given rather than name
  nothing.
- Two hosts with a plain-text prompt in the same grant: the prose gives way and
  the cut is announced as `... prompt hidden ...`, while both hosts survive.
- A compact `info` body in a 40-row grant — 40 rather than 8 because at 8 the
  terminal is the tighter bound and cannot tell a capped body from an uncapped
  one: the body stays within the compact ceiling.
- An exec confirmation with the classifier-unavailable banner in a 12-row grant:
  the banner, the head of the command, the switch-to-default row and the `No`
  option all fit inside the grant, and no blank block stands where the command
  used to be.

And the residual is a sweep rather than a shrug: thirty wide hosts across six
widths (30, 40, 50, 60, 80 and 100 columns) and eleven terminal heights (4 to 14
rows), 66 cells, both sides measured with only the component file swapped. The
merge base overruns its grant in all 66, by 32 to 127 rows. This change overruns
in 44, by at most 9 rows, and every one of those 44 is a terminal shorter than
the dialog's own floor at that width — 13 rows at 30 columns, 12 at 40, 11 at 50
to 80, 10 at 100 — where the title, the question and the two options need those
rows before a single line of body is drawn. In the 22 cells that clear the floor
the frame matches the grant exactly. That 22 is **layout fit**, not complete
inspection of the subject: a frame that fits can still name one destination of
twelve, which the gap list above records.

Every case asserts that body content survives, not only that the frame is under
a bound — an empty body satisfies a bound. The arms this change does not bound —
the inline-Markdown prompt, the exec warning list, the MCP identity rows — are
recorded in the gap list rather than asserted, and their frames are byte-for-byte
what the merge base renders.

End-to-end, performed: tmux at 100 columns driving a fetch confirmation whose
prompt runs to three long paragraphs, against a local OpenAI-compatible mock
model, with only the component file swapped between this tree and the merge base.
At 24 rows the two arms render the same frame — host block, question line and all
four choices on screen, the prose above them cut by the transcript's own crop —
because that prompt is inline Markdown, the arm this change does not measure. At
16 rows both arms still name a host; the capped wrapper this branch carried for a
round named none, which is the regression that removed it.

Build, typecheck, and this component's own test file.

## Acceptance criteria

- No confirmation whose body this component sizes can push the question line or
  the options below the fold at a height that can hold them.
- A confirmation with destinations to name never offers approval while naming
  none of them, at any grant — including one below the block's own cost.
- Except at that grant, and except at a terminal too short for the dialog's own
  floor, a body this component sizes is never taller than the rows its branch was
  given.
- A compact confirmation's body never exceeds `COMPACT_BODY_MAX_LINES` of
  content plus the measured banner.
- A cut host list shows a contiguous prefix, and says how many hosts are hidden
  whenever a row was left for the count; a cut plain-text prose block says so
  whenever a row was spare. Where neither holds, the gaps listed above are the
  documented behaviour, not an unnoticed omission.
- No row of a rendered frame carries text from two different lines of it — the
  property the capped wrapper broke.
- A reviewer can reproduce defect 1's blank command block on the commit that
  shipped it, and see it fixed here.
