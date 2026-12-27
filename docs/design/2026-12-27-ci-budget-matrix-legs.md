# CI Budget Gate: Counting `strategy.matrix` Legs

[English](2026-12-27-ci-budget-matrix-legs.md) | [简体中文](2026-12-27-ci-budget-matrix-legs.zh-CN.md)

- Status: implemented
- Date: 2026-12-27
- Scope: `.github/scripts/check-ci-budget.mjs`, `.github/scripts/check-ci-budget.test.mjs`, `.github/workflows/.ci-budget`, the `Check PR-stage CI budget` step in `.github/workflows/ci.yml`

## Problem statement

The pull-request budget gate recorded three numbers per workflow: declared jobs, declared `timeout-minutes`, and jobs without a fixed timeout. A job with a `strategy.matrix` contributed one unit no matter how many legs it spawned, so adding shards to the main test lane or platforms to a helper verification workflow moved no recorded dimension and triggered no review signal. Replacing a static matrix with an expression-driven one was equally invisible, even though it removes any bound on fan-out. This is measurement gap 1 of #14212 (see #14213).

## Counted semantics

Only workflows triggered by `pull_request`, `pull_request_target`, or `merge_group` are measured; every other workflow whose `on:` is a block mapping returns no measurement and needs no ledger row. Trigger detection reads that block-mapping form alone: a scalar or flow `on:` (`on: push`, `on: [push]`) fails the step instead of returning nothing, and a block-sequence `on:` (`- pull_request`) is not recognised as a trigger, so such a workflow stays unmeasured. Both behaviours predate the matrix columns. Each measured workflow reports five columns:

| Column                       | Definition                                                                                                        |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `jobs`                       | Job declarations under `jobs:`.                                                                                   |
| `timeout-minutes`            | Sum of job-level declared timeouts.                                                                               |
| `jobs without fixed timeout` | Jobs whose job-level timeout is absent or expression-valued, so no declared budget exists.                        |
| `expanded jobs`              | Sum of statically expanded matrix legs. A job without a matrix counts one leg. A dynamic matrix contributes zero. |
| `jobs with dynamic matrix`   | Jobs whose leg count cannot be derived from the workflow text.                                                    |

Leg counting follows GitHub's matrix rules:

- A dimension value must be a flow sequence (`[a, b]`, including multi-line) or a block sequence. A plain scalar value is rejected, as GitHub itself requires an array.
- Dimensions multiply into a Cartesian product. An expansion beyond 10,000 combinations is rejected, but that bound is this parser's own guard against materialising a product it cannot hold — GitHub's matrix limit is lower and is not modelled here.
- `exclude` removes every combination that matches all of the entry's key/value pairs.
- `include` augments an existing combination when its dimension keys match one, and otherwise adds a new leg. Keys that are not dimensions never affect matching.
- Timeouts stay per job declaration; they are not multiplied by leg count, so matrix growth is enforced through `expanded jobs` alone.

Anything the parser cannot resolve from the text is reported as dynamic rather than guessed:

- `${{ ... }}` as a whole `strategy:` or `matrix:` value, or as a block-scalar body of `matrix:`. A block scalar under `strategy:` is rejected instead, as is any other inline `strategy:` value besides `{}`, which counts one leg.
- `${{ ... }}` as a dimension value, or inside any dimension item (flow or block sequence), whether or not the matrix also has `include`/`exclude`.
- `${{ ... }}` in an `exclude` entry value when the matrix has dimensions.
- `${{ ... }}` in an `include` entry's dimension values, or in any value when the matrix has no dimensions — with no dimensions every entry adds a leg, so the expression decides the count.
- `${{ ... }}` in an `include` or `exclude` entry's _key_: the runner can resolve it to a dimension name, so neither the match nor the legs it adds are decidable from the text.
- An expression-valued job-level `timeout-minutes`, which counts as unbounded instead.

## Accepted YAML subset and fail-closed errors

The gate runs in the dependency-free helper lane, before that job installs anything, so it parses workflow YAML itself rather than adding a YAML dependency to the fast lint lane. The accepted subset is what the repository's workflows actually use: block mappings with two-space indentation, flow and block sequences, flow mappings of plain scalars, single- and double-quoted scalars, comments, and quoted or escaped structural keys (`"on"`, `"timeout-minutes"`, `"strategy"`, `"\u0073trategy"`), which name the same key as their plain form. Job-level keys sit four spaces deep, and a job body indented differently is rejected instead of being read as a matrix-less job. A double-quoted escape decodes to the character it names, so `"a\nb"` never compares equal to `anb`. Anchors, aliases and tags are rejected anywhere in a matrix, because their value comes from a part of the document this parser does not read.

A shape outside that subset raises a distinct error and fails the step. It is never skipped and never approximated, because the gate's output is a budget certification:

| Rejected shape                                                                                                                          | Error                                                                                                                                            |
| --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Flow-style or scalar-shorthand `on:` / `jobs:` header (`on: [push]`, `on: push`)                                                        | `Expected block-style on/jobs mapping`                                                                                                           |
| Flow-style `matrix:` header, or a non-empty `strategy:` value other than `{}` or a `${{ ... }}` expression, inline or on the line below | `Expected block-style matrix`, `Expected block-style strategy`                                                                                   |
| YAML anchor, alias or tag anywhere in a matrix: a dimension value, a sequence item, or an `include`/`exclude` entry                     | `Unsupported YAML node property in matrix`, `Expected block-style matrix`, `Unsupported matrix value for '<key>'`                                |
| Job body indented away from four spaces                                                                                                 | `Expected four-space indentation for job-level keys`                                                                                             |
| Plain scalar as a dimension value                                                                                                       | `Unsupported matrix value for '<key>'`                                                                                                           |
| Double-quoted escape outside the YAML escape set                                                                                        | `Unsupported YAML escape: \<sequence>`                                                                                                           |
| Tab indentation                                                                                                                         | `Tabs are not supported in workflow indentation`                                                                                                 |
| Block scalar as a dimension value with no expression in its body                                                                        | `Unsupported block scalar in matrix '<key>'`                                                                                                     |
| Block scalar as a block-sequence item (`- \|`), with or without content lines                                                           | `Unsupported block scalar in matrix '<key>'`                                                                                                     |
| Block scalar or flow collection as a mapping entry value (`include`, `exclude`, or a nested dimension item)                             | `Unsupported nested matrix value: <value>`                                                                                                       |
| Continuation line indented deeper than its mapping entry                                                                                | `Unexpected indentation in matrix '<key>'`                                                                                                       |
| `include` / `exclude` entry that is not a mapping, or an empty mapping                                                                  | `Expected mapping in matrix include`, `Expected mapping in matrix exclude`, `Empty mapping in matrix include`, `Empty mapping in matrix exclude` |
| Duplicate dimension key                                                                                                                 | `Duplicate matrix key: <key>`                                                                                                                    |
| Static expansion beyond 10,000 combinations                                                                                             | `Matrix exceeds static expansion limit (10000)`                                                                                                  |

Three parsing rules carry most of the correctness:

- **Quotes delimit only at a scalar boundary.** A `'` or `"` opens a quoted scalar at the start of a value or after one of `, [ ] { } :`. An apostrophe inside a plain scalar (`label: don't`, `[foo-'bar, baz']`) is a literal character, because `-` is an ordinary character of a flow item: reading it as a boundary quoted the rest of the item and counted two legs as one. Treating every apostrophe as a delimiter either threw `Unterminated flow sequence` on valid YAML or hid the commas between mapping keys, which silently changed the counted legs. The quote state also carries across the lines of one multi-line flow value, so a `#` inside a quoted scalar that spans lines is text, and a continuation line starting with `#` belongs to that scalar: stripping each line on its own cut the scalar at the `#`, dropped the rest of the sequence, and counted two legs as one.
- **Entry values must be plain scalars.** A block scalar or a flow collection inside an `include`/`exclude` entry cannot be folded or compared faithfully, so it is rejected. Before that rule, a folded `include` value was read as the literal `>-` and its continuation line dropped, a folded `exclude` never matched, and a flow-collection value was stored as a raw string that never matched its dimension — each reporting a leg count the workflow would not run.
- **A quoted scalar keeps its YAML type.** `"1"` is a string and `1` is a number, so an `include`/`exclude` entry never matches a dimension item across that difference, while quoting both sides does match. Comparing the two as equal text dropped legs GitHub still runs.

## Ledger format and migration

`.github/workflows/.ci-budget` holds one row per measured workflow:

```text
<jobs> <timeout-minutes> <jobs without fixed timeout> <expanded jobs> <jobs with dynamic matrix> <file>.yml
```

`#` lines are comments, a repeated file name is rejected, and a measured workflow with no row is reported as `missing budget` together with the exact line to add. The check is growth-only: any column above its recorded value fails with the recorded → actual delta and the replacement row, so a reduction never needs a ledger edit.

The format moved from three numeric columns to five. A three-column row is rejected as `Invalid budget entry`, so an open PR that touches the ledger has to rebase onto the five-column format. Rows for workflows that are no longer pull-request triggered were dropped, so the ledger lists only the workflows the gate measures.

## Verification

`.github/scripts/check-ci-budget.test.mjs` runs on the dependency-free `node --test` lane (`HELPER_TESTS_DEP_FREE` in `ci.yml`) and pins each counting rule, each rejection above, and every ledger enforcement arm, including the conversion of a static matrix into a dynamic one. `.github/workflows/ci.yml` runs the gate over every file in `.github/workflows`. The `on:` header is read before the trigger filter, so a rejected `on:` shape reds the lint lane of the pull request that introduces it whatever that file's own triggers are; job- and matrix-level shapes are reached only inside a pull-request-triggered workflow, so one of those in a push-only or scheduled workflow surfaces only once that workflow gains a pull-request trigger.

## Non-goals

- Attribution for reusable workflows invoked only through `workflow_call`, and per-job trigger gating (gap 2 of #14212).
- Multiplying the timeout columns by static leg count.
- A third-party YAML dependency in the fast lint lane.
