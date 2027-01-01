# Enter during an interactive Goal

[English](goal-enter-steering.md) | [简体中文](goal-enter-steering.zh-CN.md)

## Delivery

In Ink, Enter steers the running Goal at the next model request, including
the request carrying tool results. Reuse normal input preparation and its
accept/restore handling. Keep Goal controls first and leave Ctrl+Q, peer
messages, shell commands and unrelated slash commands on their existing paths.

## Completion

A tool can end the turn before another model request. The host can report
pending steering without removing it. Check before verifying a completion
and again before recording the terminal state, since Enter can arrive during
verification. Keep any verifier usage already incurred. The next regular
continuation lets the queued user message take its permit after preprocessing.
Budget wind-down keeps priority. Hosts without this queue keep their existing behavior.

Queued Enter messages belong to the Goal ID and revision active at submission.
After `/goal set` or `/goal edit`, messages for the previous objective stay in
the queue until the Goal stops. They then run as ordinary messages.

## Rechecking a completion

If Enter interrupts a completion request, retain the proposal for one check
after the user turn. A fresh proposal takes precedence. If the user turn ends
normally without one, check the deferred proposal against the new turn's
evidence before starting more work. The verifier checks applicable follow-up
requirements and constraints alongside the stored objective. A progress
question does not change the objective. Acceptance ends the Goal. Rejection
supplies the missing evidence or work to the next continuation.

The deferred check is local to the active Goal. It is discarded on changes
that invalidate the turn, such as pause, edit or clear. A notification or an
interrupted turn cannot trigger a recheck.

## Acceptance

Run a foreground command once and press Enter while it runs to add a second
file to the report. Both results must arrive before Goal completion. Repeat
during verification and check that the earlier verdict cannot close the Goal.
After a sufficient combined answer, expect a fresh verdict without another
worker turn or a repeated report. Ctrl+Q must still defer the message.
