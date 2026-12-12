# Verify publish: recovering a report the job conclusion denies

Status: implemented. Companion to
[`2026-11-29-verify-pr-on-push.md`](2026-11-29-verify-pr-on-push.md).

This document holds the rationale that the `publish-verify` step of
`.github/workflows/qwen-triage.yml` used to carry inline. It lives here because
that workflow is inside a few kilobytes of the repository's own size gate, and
the gate's guidance is to move prose into a sibling document rather than keep
growing the file. Each site in the workflow keeps a one-line pointer to the
section below.

## 1. Why the probe exists (`ROUND_REPORT`)

A job-level conclusion and the round's own output are **two independent facts**
and can contradict each other:

- The runner fails a step when it cannot parse a workflow command in the step's
  stdout. The agent's `stream-json` transcript is stdout, and this repository's
  own workflow files contain `##[...]` literals — so an agent that merely _reads_
  one can turn a successful round red while the script exits 0.
- `Upload verify results` is `if: always()`, so a cancelled job can upload a
  complete report too.

The artifact is therefore probed **once**, before any terminal branch claims
"produced no report". That claim used to be inferred from `needs.verify.result`
alone and hid a completed round from the author: measured on run `46283853224`,
verdict `merge-ready`, 54/54 assertions, a 572 KB artifact — and the PR was told
"did not complete … no report".

The probe uses the same glob and the same verdict whitelist as the success
branch. The verdict word is untrusted PR output, so anything off-list is
discarded rather than quoted.

There is **one** reader for `verdict.txt` (`read_round_verdict`), **one** tally
rule (`ROUND_TALLY_VALID`) and **one** artifact check (`run_artifact_check`),
shared by the probe and the success branch so a later change cannot land on only
one of them. The success branch takes `REPORT="$ROUND_REPORT"` rather than
re-running the selection, which would let the two paths disagree about which
directory is "the round".

## 2. `merge-ready` is a claim, not a fact

The success path only repeats the agent's word when `assertions.json` agrees
(`fail == 0`). The recovered path applies the same rule, with the same
whole-object validation: three non-negative integers, a positive total, and
`total == pass + fail`. A recovered round must not present an unqualified
`merge-ready` that the round's own numbers contradict.

An **absent** `assertions.json` is a different state from an unusable one, and
the two are reported differently so the author is not sent hunting for a tally
in an artifact that never carried the file.

## 3. The consistency checker gates the word too

The success path repeats the word only when `verify-pr-check.mjs` accepts the
artifacts. The recovered path applies the same rule: a forged word from a round
whose artifacts would be refused must not reach a failed round's comment
unqualified.

The checker is consulted **only on branches that actually render a recovered
report**. A completed round with its own verdict goes through the success
path's check instead, and must not be checked twice.

Both recovered notes carry the same pointer the success path does — the
workflow run log lists the errors, or shows why the check could not run —
because the diagnostics are written to the publish step's stderr inside a very
large run, which is not somewhere an author can find without being told.

## 4. Why a recovered body is substantive

A body that embeds a report **is** substantive, whichever terminal branch
renders it. The marker must sit in the **header**, before the first blank line,
because both consumers read it there:

- the ownership guard refuses to let a later weak notice `PATCH` over a
  substantive body;
- the next round snapshots `previous-report.md` only from a comment carrying it.

Without the marker, a re-run attempt — whose artifact name carries
`github.run_attempt`, so it cannot download attempt 1's artifact — would
overwrite the recovered report with "produced no report" and destroy the very
evidence the branch exists to publish.

The marker is stamped once, off the probe. The build-failure branch keeps a
stamp of its own, because an install log is finding-bearing even with no report,
but only when the probe did not already write one — otherwise the header would
carry the marker twice.

## 5. What the recovered path deliberately does not do

The report is embedded through the **same** sanitizer and size cap as the
success path. Evidence hosting is deliberately **not** invoked: it is tied to
the success branch's guarantees, and a broken round must not widen that surface.

The headline stays ⚠️ incomplete (or ❌ not passed under the flakiness gate). A
produced report is evidence, never a promotion to passed.

The paragraph describing the recovery speaks of the job-level **result**, not a
job-level failure: it also renders on the cancelled arm and on the
download-failure arm, where the job itself did not fail.

## 6. The download-failure branch

`Download verify results` is `continue-on-error`, and the action streams the
archive straight into `verify-results` with no temp-file-plus-rename. A partial
extraction can therefore leave a usable report on disk while the step still
fails. Denying it there would repeat the exact false claim this change removes,
one branch over — so both the plain and the flakiness-gate form of that branch
consult the probe.

## 7. Pausing workflow-command parsing around agent stdout

All three container lanes (`triage`, `tmux-testing`, and `verify`) stream the
agent's entire `stream-json` transcript to stdout, and the GitHub Actions
runner scans every stdout line for workflow commands. The legacy `##[cmd]`
marker matches anywhere inside a line (`ActionCommand.TryParse` uses
`IndexOf`), so a tool result that merely quotes a workflow file carrying a
matcher comment triggers the runner's parser and fails the step with
`CommandResult=Failed` even when the script exits 0 (observed on run
`46283853224`, PR #18686).

Each streaming invocation therefore brackets the agent launch with
`echo "::stop-commands::${stop_token}"` before launch and
`printf '\n::%s::\n' "$stop_token"` immediately after capturing `PIPESTATUS[0]`
(the leading `\n` forces the resume marker onto its own line even when the
agent is killed mid-line without a trailing newline, whereas `echo` would
append it mid-line and leave command parsing paused). `stop_token` is minted
freshly per invocation from the nanosecond timestamp plus `$RANDOM` so agent
output cannot guess it and re-enable parsing early.

Prose and workflow comments that refer to the legacy `## [add-matcher]` form
deliberately insert a space after `##`: an unbroken marker inside the workflow
file itself would become the next trigger whenever a later round quotes that
file (observed on run `46318837199`, PR #18700). Only executable lines carry
unbroken workflow-command syntax.
