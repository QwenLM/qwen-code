# Partitioning the ACP Session tests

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

This change partitions that suite. Existing duplicate-test removal remains in
the same PR. Other large suites and integration-test waits are outside this
implementation; they are not declared optimized.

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

Static comparison found the same 1,299 test registration statements before and
after the move, with identical parameter tables, test bodies, and describe
ancestry; CI will confirm the expanded case count. All 21 hook bodies match.
The 70,119-line file becomes 18 test files, the largest at 8,087 lines. These
are structural measurements, not a proportional runtime improvement.

Local tests, builds, typechecks, and lint are intentionally not run, as requested.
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
