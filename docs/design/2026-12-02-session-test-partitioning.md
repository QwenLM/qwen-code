# Partitioning expensive test suites

[English](2026-12-02-session-test-partitioning.md) | [简体中文](2026-12-02-session-test-partitioning.zh-CN.md)

## Problem and scope

A successful main CI run (46878599969, Linux shard job 143463702993)
reported 1,670 Session cases taking 1,126,473 ms. That shard's complete test
step took 37 minutes 33 seconds. These are historical observations, not a
controlled benchmark: main collects coverage, while pull requests normally do
not, and shared runners contend for CPU.

The Session suite occupied approximately 70,000 lines in one file. Vitest
assigns entire files to workers and CI shards, so all of this work belonged to
one shard. The shared beforeEach also creates many fresh mocks, and the pinned
Vitest 3 implementation walks its registered mocks in restoreAllMocks. This
makes the size of the isolated file relevant beyond readability. No local
profiling was performed, so the share attributable to mock cleanup is unknown.

This change partitions that suite, the Web Shell App suite, and the autofix workflow suite. Existing duplicate-test removal remains in
the same PR. The interactive driver also checks an already-rendered screen immediately, then polls unmet predicates every 50 ms within the original timeout. Other integration waits remain unchanged, especially negative-observation windows; tests that read a journal right after a screen match poll for the rows they assert.

## Implementation

Keep helper-function tests in the original file and move Session behavior
suites into files for lifecycle, shared-loop execution, background work,
history, models, prompts, tools, and Goals. Large prompt groups are divided
further by context, media, background delivery, compression, queued input,
scheduling, Goal turns, permissions, and hooks.

Use one test-only fixture module for hoisted boundary mocks, helpers, and the
existing per-test setup and teardown. Every behavior file registers its own
fixture inside the Session describe. ES module live imports retain mutable bindings:
when a test replaces a Session or mock, both existing helper closures and
teardown see the replacement. Three explicit setters handle replacement of
the Session and the current model/auth values; object-property mutations
continue to use the original test syntax. Each test still creates a fresh Session. The
fixture is imported before production modules so its hoisted mocks are
installed before those modules are evaluated.

Retain test names, parameter tables, assertions, nested hooks, timeouts, and
cleanup. Keep related nested suites intact. Do not add concurrent test cases,
share a Session across cases, change worker limits, or add CI shards. Existing
file-level isolation and scheduling provide the execution boundary.

## Validation and acceptance

Against main at `9d2587cfa`, the 18 Session test files preserve all 1,313
registrations by title and describe ancestry, plus all 21 hook registrations.
The three restored session-reference tests also match main's parameter tables
and bodies, including the two-row replacement for the older mid-turn input
test. The seven follow-up suggestion tests added by main are in the lifecycle
suite.

The earlier paired runs passed the same 1,669 expanded cases on the
pre-merge baseline. That baseline had a 70,119-line source file and a largest
partition of 8,087 lines.

Actual focused tests and paired timing runs are authorized for this follow-up.
Use static parsing to compare the complete multiset of test registrations,
parameter tables, assertion bodies, and describe ancestry before and after the
move, normalizing only the three explicit setter calls back to assignments. Check the
moved fixture and nested hooks separately. Formatting is limited to edited
files.

CI must collect and pass the same cases across the new files. An acceptance
run must confirm that fixture imports install mocks early enough and that
per-file environment and module isolation remain effective. Static equivalence
checks cannot establish those runtime properties.

Measure the longest CLI shard and the sum of the split suite durations using
CI JUnit reports and job timestamps. Compare runs with the same coverage mode,
runner class, worker count, shard count, and successful first-attempt status;
report contention and repeat-run variation. The historical coverage-enabled
main run must not be presented as a direct before/after comparison with this
PR's coverage-disabled run. No speedup percentage is claimed until comparable
results exist. Extra module loading across files is the principal tradeoff.

## Additional measured hotspots

The same historical main run reported 869.15 seconds for the Web Shell App
suite (1,778 cases) and 326.87 seconds for the autofix workflow suite (357
cases). The App tests now occupy 13 files with one isolated fixture; the
autofix tests occupy seven files with shared source/runner helpers. Both moves
preserve assertions and describe ancestry. One autofix feedback replay now runs
in its own temporary directory: its extracted workflow includes growth checks
that otherwise repeatedly diff the developer checkout, although this case
only asserts feedback freshness. Growth behavior retains its dedicated fixtures. The autofix verification
group remains intact because its host-capability guards inspect their own
source file. Windows exclusions continue matching the split workflow names.

The rendered-screen waiter previously slept three seconds before every
check. It now flushes and checks the screen immediately, sleeping up to 50 ms
only after an unmet predicate. A real PTY regression verifies an existing
screen without advancing fake time, a later output update, and timeout
reporting. Quiet-period waits and negative-observation windows are retained.

The user subsequently authorized actual testing. A manual hosted CI baseline
uses the pre-partition commit 7f1281802dfe5dd08aa40a2ed9974c88d200f726. The
original PR run stopped at an unused-import lint error before collecting any
tests; that import is removed here and that run is excluded from timing
comparisons. Local paired measurements use two workers, disabled coverage,
zero retries, identical installed dependencies, and the same production
source/artifacts for both versions. Their absolute timings are not compared
with historical CI. Final observations are recorded in the PR report.

## Local measurements

The App selection passed all 1,805 cases in both versions (1,778 App cases
plus the same 27 cases in two additionally matched files): 372.451 seconds before
and 102.875 seconds after (269.576 seconds, or 72.4%, less wall time). These
are single macOS measurements on Node 22.23.4 / Vitest 3.2.7, with two workers,
coverage disabled and zero retries. Existing dependencies and build artifacts
were reused; this is not fresh-build validation. Background host load was not
controlled, and the figures do not establish the whole CI speedup.

A real-PTY probe measured five already-rendered screen waits at about 3,001 ms
each before and 0.06 ms after. A later output emitted after 100 ms was observed
at 3,002 ms before and 153 ms after. This measures the helper, not a complete
interactive integration suite. Real worker cancellation tests retain their
11-second non-settlement observation window.

The Session pair passed all 1,669 cases in both versions: 467.336 seconds
before and 60.942 seconds after, saving 406.394 seconds (87.0%). An initial
failed local attempt used an incompatible hoisted parser dependency; both
old and split cases failed identically. Reusing the already-installed pinned
parser version resolved that environment issue before the complete pair.

The hosted manual baseline completed both Linux test steps successfully:
shard 1 took 2,241 seconds (37m21s), and shard 2 took 2,506 seconds
(41m46s). Coverage was disabled. The longest step is the comparison baseline;
queueing, setup, artifact transfer, and other platforms are excluded.

The autofix split still has a concentrated real-Git cost: its verification
group contains 73 registered cases and took 391.94 seconds in the local
candidate run. Some cases replay many distinct histories internally. Those
scenarios are retained; file size and declared case count alone do not measure
their cost. The paired autofix benchmark uses a 180-second per-case timeout
for both versions, because the old feedback replay exceeds the default
90-second limit against the local developer history. Repository and CI timeout
settings are unchanged.

The full autofix pair passed all 357 cases in both versions: 705.189 seconds
before and 473.170 seconds after, saving 232.019 seconds (32.9%). This includes
both partitioning and isolating the feedback replay from the developer Git
checkout. Both runs use the same 180-second per-case benchmark timeout.
