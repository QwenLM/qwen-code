# CI Budget Gate: Counting `strategy.matrix` Legs

[English](2026-12-27-ci-budget-matrix-legs.md) | [简体中文](2026-12-27-ci-budget-matrix-legs.zh-CN.md)

- Status: implemented
- Date: 2026-12-27
- Scope: `.github/scripts/check-ci-budget.mjs`, `.github/scripts/check-ci-budget.test.mjs`, `.github/workflows/.ci-budget`, the `Check PR-stage CI budget` step in `.github/workflows/ci.yml`

## Problem statement

The pull-request budget gate recorded three numbers per workflow: declared jobs, declared `timeout-minutes`, and jobs without a fixed timeout. A job with a `strategy.matrix` contributed one unit no matter how many legs it spawned, so adding shards to the main test lane or platforms to a helper verification workflow moved no recorded dimension and triggered no review signal. Replacing a static matrix with an expression-driven one was equally invisible, even though it removes any bound on fan-out. This is measurement gap 1 of #14212 (see #14213).

## Counted semantics

Only workflows triggered by `pull_request`, `pull_request_target`, or `merge_group` are measured; every other workflow returns no measurement and needs no ledger row. Each measured workflow reports five columns:

| Column                       | Definition                                                                                                        |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `jobs`                       | Job declarations under `jobs:`.                                                                                   |
| `timeout-minutes`            | Sum of job-level declared timeouts.                                                                               |
| `jobs without fixed timeout` | Jobs whose job-level timeout is absent or expression-valued, so no declared budget exists.                        |
| `expanded jobs`              | Sum of statically expanded matrix legs. A job without a matrix counts one leg. A dynamic matrix contributes zero. |
| `jobs with dynamic matrix`   | Jobs whose leg count cannot be derived from the workflow text.                                                    |

Leg counting follows GitHub's matrix rules:

- A dimension value may be a flow sequence (`[a, b]`, including multi-line), a block sequence, or a scalar.
- Dimensions multiply into a Cartesian product, capped at 10,000 combinations.
- `exclude` removes every combination that matches all of the entry's key/value pairs.
- `include` augments an existing combination when its dimension keys match one, and otherwise adds a new leg. Keys that are not dimensions never affect matching.
- Timeouts stay per job declaration; they are not multiplied by leg count, so matrix growth is enforced through `expanded jobs` alone.

Anything the parser cannot resolve from the text is reported as dynamic rather than guessed:

- `${{ ... }}` as a whole `strategy:` or `matrix:` value, or as a block-scalar body of either.
- `${{ ... }}` as a dimension value, or inside any dimension item (flow or block sequence), whether or not the matrix also has `include`/`exclude`.
- `${{ ... }}` in an `exclude` entry value when the matrix has dimensions.
- `${{ ... }}` in an `include` entry's dimension keys, or in any key when the matrix has no dimensions — with no dimensions every entry adds a leg, so the expression decides the count.
- An expression-valued job-level `timeout-minutes`, which counts as unbounded instead.

## Accepted YAML subset and fail-closed errors

The gate runs in the dependency-free helper lane, before that job installs anything, so it parses workflow YAML itself rather than adding a YAML dependency to the fast lint lane. The accepted subset is what the repository's workflows actually use: block mappings with two-space indentation, flow and block sequences, flow mappings of plain scalars, single- and double-quoted scalars, comments, and quoted `on:` / `timeout-minutes:` keys.

A shape outside that subset raises a distinct error and fails the step. It is never skipped and never approximated, because the gate's output is a budget certification:

| Rejected shape                                                                                              | Error                                                                   |
| ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Flow-style `on:`, `jobs:`, `strategy:`, or `matrix:` header                                                 | `Expected block-style ...`                                              |
| YAML alias or anchor as a matrix or dimension value                                                         | `Expected block-style matrix`, `Unsupported matrix value for '<key>'`   |
| Tab indentation                                                                                             | `Tabs are not supported in workflow indentation`                        |
| Block scalar as a dimension value with no expression in its body                                            | `Unsupported block scalar in matrix '<key>'`                            |
| Block scalar or flow collection as a mapping entry value (`include`, `exclude`, or a nested dimension item) | `Unsupported nested matrix value: <value>`                              |
| Continuation line indented deeper than its mapping entry                                                    | `Unexpected indentation in matrix '<key>'`                              |
| `include` / `exclude` entry that is not a mapping, or an empty mapping                                      | `Expected mapping in matrix include`, `Empty mapping in matrix exclude` |
| Duplicate dimension key                                                                                     | `Duplicate matrix key: <key>`                                           |
| Static expansion beyond 10,000 combinations                                                                 | `Matrix exceeds static expansion limit (10000)`                         |

Two parsing rules carry most of the correctness:

- **Quotes delimit only at a scalar boundary.** A `'` or `"` opens a quoted scalar at the start of a value or after one of `, [ ] { } : -`. An apostrophe inside a plain scalar (`label: don't`) is a literal character. Treating every apostrophe as a delimiter either threw `Unterminated flow sequence` on valid YAML or hid the commas between mapping keys, which silently changed the counted legs.
- **Entry values must be plain scalars.** A block scalar or a flow collection inside an `include`/`exclude` entry cannot be folded or compared faithfully, so it is rejected. Before that rule, a folded `include` value was read as the literal `>-` and its continuation line dropped, a folded `exclude` never matched, and a flow-collection value was stored as a raw string that never matched its dimension — each reporting a leg count the workflow would not run.

## Ledger format and migration

`.github/workflows/.ci-budget` holds one row per measured workflow:

```text
<jobs> <timeout-minutes> <jobs without fixed timeout> <expanded jobs> <jobs with dynamic matrix> <file>.yml
```

`#` lines are comments, a repeated file name is rejected, and a measured workflow with no row is reported as `missing budget` together with the exact line to add. The check is growth-only: any column above its recorded value fails with the recorded → actual delta and the replacement row, so a reduction never needs a ledger edit.

The format moved from three numeric columns to five. A three-column row is rejected as `Invalid budget entry`, so an open PR that touches the ledger has to rebase onto the five-column format. Rows for workflows that are no longer pull-request triggered were dropped, so the ledger lists only the workflows the gate measures.

## Verification

`.github/scripts/check-ci-budget.test.mjs` runs on the dependency-free `node --test` lane (`HELPER_TESTS_DEP_FREE` in `ci.yml`) and pins each counting rule, each rejection above, and every ledger enforcement arm, including the conversion of a static matrix into a dynamic one. `.github/workflows/ci.yml` runs the gate over all 84 workflows in `.github/workflows`, so a shape the parser rejects reds the lint lane of the pull request that introduces it rather than a later one.

## Non-goals

- Attribution for reusable workflows invoked only through `workflow_call`, and per-job trigger gating (gap 2 of #14212).
- Multiplying the timeout columns by static leg count.
- A third-party YAML dependency in the fast lint lane.
