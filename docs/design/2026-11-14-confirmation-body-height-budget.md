# Confirmation body height budget

[English](2026-11-14-confirmation-body-height-budget.md) | [简体中文](2026-11-14-confirmation-body-height-budget.zh-CN.md)

Status: implemented on branch `fix/confirmation-body-height-cap` (PR #17132).
The scope was cut back after a later review round; this document describes the
change that shipped together with the holes it deliberately leaves open, so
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

## What this change guarantees

Measured against the render, not inferred from the code:

- For every confirmation type whose body this component sizes, the question
  line and the options stay on screen at any granted height that can hold them —
  the cap bounds the body and the chrome sits outside it. The frame witnesses
  behind that claim are the `info`, `exec` and `edit` cases in this component's
  test file; `plan` and `mcp` rest on the shared cap, and what they lose inside
  the body is in the gap list below. Two arms sit outside the claim:
  `ask_user_question` returns its own dialog before any budget is taken, and the
  body grant floors at one row, so a height shorter than the chrome plus that row
  yields a frame taller than the grant.
- The body is never taller than one number — the body budget — plus the
  measured auto-mode banner.
- In compact mode a confirmation body never exceeds `COMPACT_BODY_MAX_LINES` of
  content plus the measured banner, including when it is hosted inside a compact
  subagent banner.
- When a fetched-host list is cut and at least one host still shows, the block
  says how many hosts are missing.
- When prose is cut to make room for the hosts it describes, the cut is
  announced in place whenever a row was spare to announce it. That is the
  plain-text arm; the inline-Markdown arm sits in the gap list.

## Design

### One budget, read before the extra option is spliced in

`availableBodyContentHeight()` is the only source of body rows. The cap reads it
into `bodyBudget`, positioned before the extra `Switch to Default Mode` option
is spliced into the list: measuring after that splice would charge the body for
a row that the chrome count already carries. Every other read in this component
sits at the same moment — after its own branch has pushed its options, before
that splice — so each branch and the cap hold the same number, and the cap does
not measure again for itself:

```tsx
maxHeight={
  bodyBudget === undefined ? undefined : bodyBudget + autoModeFallbackHeight
}
```

### The banner is measured once, and the cap adds it back

The auto-mode fallback banner is folded into the body, so the body budget gives
up its rows and the outer cap has to give them back. Both sites read the single
`autoModeFallbackHeight` measurement, which is why the banner is charged exactly
once — the double charge in defect 1 came from measuring it in one place only.

### The compact ceiling belongs to the shared budget

`compactClamp` applies `COMPACT_BODY_MAX_LINES` at the two places this change
takes a budget: the `info` branch and the outer cap. The other branches keep the
compact clamps they already had, and the edit and plan branches size themselves
at or below what the cap allows (exec's uncapped warning list is the exception
the gap list records). Bounding every body type at all is what defect 2 lacked;
the cap supplies that without touching those branches.

A grant of `undefined` is left uncapped on purpose: no height means full-detail
mode, and capping it would hide rows no shortcut can bring back. The older
per-branch clamps instead folded an undefined grant into the compact ceiling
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

`MaxSizedBox` keeps a row for its own hidden-lines footer and floors its budget
at `MINIMUM_MAX_HEIGHT` (2). A prose budget below that floor cannot hold prose
_and_ announce losing it through that box, so the branch writes the
announcement itself. One spare row renders `... prompt hidden ...`, which keeps
the body exactly at its budget. No spare row renders nothing: hosts were sliced
in that case, so their block already spent every row, and any prose row added
there is cut back by the cap — the row Ink drops being the host block's last.
Slicing hosts at all therefore drops the prose silently, which is a gap entry
below.

## What is still missing

Each of these was checked against a render. They are open on purpose: closing
them means moving layout code that this PR's size no longer justifies.

- **A grant too small to hold the host block drops the block entirely.** Header,
  one host and the counted footer need four rows. At a body budget of three or
  fewer, the branch shows no hosts at all — no header, no footer, no count.
  Observed with 30 hosts, a plain-text prompt, a 10-row terminal — which leaves
  a three-row body budget — and a 50-column width: the prose renders with
  `... last 77 lines hidden ...` and the host block is absent. The same grant
  with an inline prompt drops the block and says
  nothing at all. This is the case that most directly undercuts the informed
  approval this PR is about, and it is the strongest argument for the
  protocol-level answer tracked as issue #17715 (see
  [permission decision readiness](2026-11-18-permission-decision-readiness.md))
  rather than for more arithmetic here.
- **Inline-Markdown prose is never measured.** The built-in WebFetch
  confirmation draws its prompt through the inline renderer, which has no budget
  of its own, so the cap squeezes that prose down silently. Observed with 30
  hosts, an inline prompt, a 12-row grant and an 80-column width: one finding
  row survives above the host block, and that block keeps its two hosts and its
  counted footer. Nothing says how much prose was dropped — no marker, and the
  reveal hint does not light for it. Measuring it properly means measuring how
  the inline renderer draws — indents, stripped markers, rendered link targets —
  which is Markdown layout work a confirmation component should not own.
- **A prose block dropped with no row spare is not announced in place.** This is
  the ordinary outcome whenever the host list gets sliced at all: the block
  costs the whole grant and the prose takes zero rows. Only the reveal hint can
  say anything was lost, and it does not light for a hand-cut host list or a
  dropped prose block: overflow registration comes from `MaxSizedBox`, and those
  two cuts are made by this component.
- **Exec warnings under the cap can be scattered and uncounted.** The warning
  list is still uncapped, so it shrinks rather than truncates: observed with
  eight long warnings in a 12-row grant at 50 columns, warnings 2, 4, 6 and 7
  printed and the rest did not, with no marker, and the command lost all but its
  first row.
- **Plan cuts inside `MarkdownDisplay` still go unannounced to the reveal
  hint.** That component draws its own in-place hint and registers no overflow,
  and this change does not register one on its behalf. The
  `o open full plan in editor` row stays always present, as before.
- **MCP identity rows are two uncapped rows.** They survive ordinary grants by
  wrapping, and at a one-row grant one of them loses.
- **The reveal shortcut is not unconditional.** `ctrl-s` clears the height
  constraint only when the input buffer is empty; with a draft typed, the same
  key stashes it and the cap stays. The hint does not know that. Making the
  reveal win while a confirmation holds the keyboard means suppressing an
  intentional binding, which is a larger change than this PR.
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
- The outer cap is a layout backstop, not a formatter. It can never announce
  what it clipped, because it never measures layout — so anything that might
  overflow has to announce its own truncation, and the backstop only bounds the
  damage. That is exactly why the unmeasured arms above stay visible gaps.
- Fixing defect 1 required only that the budget be read once, before the splice,
  and that the banner be measured once. Anything else added to that fix was
  scope, and was removed.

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

Unit tests colocated with the component. The first four were red before the
change; the fifth passes before it too and is a guard against the double charge
of defect 1, which this branch shipped and then removed.

- A long inline-Markdown `info` prompt in a 12-row grant: the frame is no taller
  than the grant, the first finding survives, the last does not, and the question
  line and both options are on screen.
- 30 hosts with a plain-text prompt in the same grant: the `URLs to fetch:`
  header, the first two hosts and `... 28 more URLs hidden ...` are visible, no
  scattered sample appears, and the question line and options are on screen.
- Two hosts with a plain-text prompt in the same grant: the prose gives way and
  the cut is announced as `... prompt hidden ...`, while both hosts survive.
- A compact `info` body in a 40-row grant — 40 rather than 8 because at 8 the
  terminal is the tighter bound and cannot tell a capped body from an uncapped
  one: the body stays within the compact ceiling.
- An exec confirmation with the classifier-unavailable banner in a 12-row grant:
  the banner, the head of the command, the switch-to-default row and the `No`
  option all fit inside the grant, and no blank block stands where the command
  used to be.

Every case asserts that body content survives, not only that the frame is under
a bound — an empty body satisfies a bound.

Still to run, not yet performed here: real-terminal end-to-end (tmux, small
terminal) against a local mock model — a fetch confirmation whose body overflows
a small terminal, then the same path with
the approval classifier deliberately failed so the banner is present. The
question line and options stay visible, the counted footer appears, and `ctrl-s`
reveals the whole body without answering. The 30-host and over-long MCP label
paths are unit-tested only: no built-in tool produces a multi-host confirmation,
and an implausibly long MCP tool name needs a server nobody runs.

Build, typecheck, and this component's own test file.

## Acceptance criteria

- No confirmation whose body this component sizes can push the question line or
  the options below the fold at a height that can hold them.
- For each confirmation type, the body ceiling equals the single body budget
  plus the measured auto-mode banner.
- A compact confirmation's body never exceeds `COMPACT_BODY_MAX_LINES` of
  content plus the measured banner.
- A cut host list shows a contiguous prefix and says how many hosts are hidden,
  whenever at least one host is shown; a cut plain-text prose block says so when
  a row was spare. Where neither holds, the gaps listed above are the documented
  behaviour, not an unnoticed omission.
- A reviewer can reproduce defect 1's blank command block on the commit that
  shipped it, and see it fixed here.
