# Behavioral Eval Harness

[English](2026-11-23-behavioral-eval-harness.md) | [简体中文](2026-11-23-behavioral-eval-harness.zh-CN.md)

Status: proposal. No implementation yet; this document is the buy-in vehicle —
it fixes the design so maintainers can approve or trim it before any code
lands.

## Why

The repo's test layers verify that the system _functions_: unit tests cover
mechanics, `integration-tests/` covers end-to-end flows, and `.qwen/e2e-tests/`
plans cover release checklists. Nothing verifies that the model _chooses_ the
right action — whether a system-prompt change makes the model more or less
likely to call a tool, whether a new tool definition confuses steering, whether
a notice rewording changes what the model does next. Those surfaces (system
prompt, tool descriptions, compaction and memory notices, subagent delegation
wording) change frequently, and every change currently lands without a
behavioral feedback loop.

The upstream lineage makes the gap concrete: qwen-code is a fork of
gemini-cli, which now carries a behavioral eval suite — 38 `.eval.ts` cases in
a root `evals/` directory, an `LLMJudge` utility (`judgeYesNo` with
self-consistency majority voting), a two-tier policy (`ALWAYS_PASSES` gating
CI, `USUALLY_PASSES` running nightly under `RUN_EVALS=1`), and a documented
promotion path. The fork inherits the steering surfaces but not the harness.
This proposal adopts that harness shape, adapted to this repo's conventions.

Recent work here would have benefited directly: the compaction-input failure
digest (#17314) has no check that summaries actually preserve failure reasons;
the shell untrusted framing (#17325) has no check that the model treats framed
output as data; memory recall (#16517) has no check that recall injects the
right memory and not noise.

## Design

### Directory and entry points

A root `evals/` directory, mirroring gemini-cli so fork-side parity stays
mechanical:

- `evals/test-helper.ts` — exports `evalTest(policy, evalCase)`, a Vitest
  wrapper. `policy` is `'ALWAYS_PASSES' | 'USUALLY_PASSES'`; `evalCase` is
  `{ name, prompt, params?, assert(rig, result), log? }`.
- `evals/llm-judge.ts` — `LLMJudge` built on the core `runSideQuery` helper
  (`packages/core/src/utils/sideQuery.ts`), which already resolves the model,
  derives the `promptId`, and validates a JSON schema:
  `judgeYesNo(question, options)` asks for `{ verdict, reasoning }` under a
  schema, so a reply is either a valid `YES`/`NO` verdict or no verdict at
  all, and returns `{ verdict, reasoning, votes }`; `selfConsistencyRuns` is
  an odd count (default 1; 3 or 5 for majority voting) and the judge model
  can be overridden. The judge takes the helper's default — the fast model
  (`fastModel`) when one is configured, otherwise the working model — and
  passes `skipOutputLanguagePreference: true`, so the user's output-language
  preference is not appended to the prompt.
- `evals/*.eval.ts` — the cases themselves, one behavior per file.
- `evals/README.md` — the authoring rules (mirroring upstream's: realistic
  but small scenarios, unambiguous assertions, fail-first, less-is-more).

### Rig

`evalTest` drives the bundled CLI (`npm run build && npm run bundle` → the
single-file bundle), reusing the interaction patterns already proven by
`integration-tests/` (headless `-p` where the behavior is observable from the
final state; the tmux/interactive harness where mid-turn behavior matters).
The rig records tool calls and the final state; `assert` receives both. No
new session machinery: the rig composes existing helpers.

### Policies and gating

- `ALWAYS_PASSES`: expected deterministic-stable behaviors. Runs in the PR CI
  lane and blocks merges on failure. Kept deliberately small (target ≤ 10
  cases).
- `USUALLY_PASSES`: model-steering behaviors with inherent variance. Gated
  behind `RUN_EVALS=1` and run nightly. All new evals start here.
- Promotion: nightly artifacts record per-eval pass rate; an eval promoted to
  `ALWAYS_PASSES` only after a sustained green streak (proposal: 14
  consecutive nightly runs), and demoted back on a flake. Same process as
  upstream.

### Result contract

A case settles to one of three outcomes, and only `FAIL` counts against the
model:

- `PASS` / `FAIL`: the run completed and the assertion or the judge reached a
  decision.
- `INDETERMINATE`: the harness or the judge could not decide — the run timed
  out, the judge call errored, the reply did not validate, or the decided
  votes split evenly, which takes a failed call since the run count is odd.
  It is reported apart from `FAIL`, so a CI flake or an API outage is never
  read as a behavioral regression, and it neither extends nor breaks a
  promotion streak: the next nightly run measures the case again.

A result record keeps what the run produced apart from whether that was
accepted. `produced` is filled in as soon as the run settles; `accepted` stays
`null` until an assertion or the judge grades it, and remains `null` on an
`INDETERMINATE` outcome. Pass rates and streaks count graded cases only.

### Cost and keys

Evals call real models. Controls:

- `USUALLY_PASSES` runs only nightly; `ALWAYS_PASSES` stays small and uses
  short prompts.
- Judging takes the side-query default: the fast model (`fastModel`) when one
  is configured, otherwise the working model. The nightly lane sets
  `fastModel`, so judging never lands on the working model there.
- When no API key is present, evals skip with a logged reason rather than
  fail — local development without keys stays green. CI provides the key via
  a secret and is the only place the suites actually execute.
- The nightly lane respects the repo's CI budget gate.

## Non-goals

- No general benchmark adoption (SWE-bench-style) — behavioral evals target
  granular product behaviors only.
- No eval authoring automation (the upstream "behavioral-evals" agent skill)
  in this slice.
- No multi-model comparison matrix in v1; the harness records per-model
  results only if the runner already provides them for free.
- No changes to the existing unit/integration lanes' semantics.

## Implementation steps

1. `evals/test-helper.ts` + rig composition + `LLMJudge`, with unit tests for
   the helper and judge parsing (mock client).
2. Three seed evals, all `USUALLY_PASSES`, on the highest-value steering
   surfaces: memory recall injecting the right memory and not noise (#16517
   family), shell-output untrusted framing adherence (#17325 family),
   compaction summary preserving failure reasons (#17314 family).
3. Nightly workflow publishing per-eval pass rates; npm scripts
   `test:always_passing_evals` / `test:all_evals` matching upstream's names.
4. `evals/README.md` with the authoring rules and promotion process.
5. CI lane for `ALWAYS_PASSES` once any eval is promoted (the lane may start
   empty).

## Risks and mitigations

| Risk                       | Mitigation                                                                                             |
| -------------------------- | ------------------------------------------------------------------------------------------------------ |
| API spend                  | nightly-only for the volatile tier; fast-model judge; short prompts; budget gate                       |
| Flakiness blocks work      | new evals can never gate CI (`USUALLY_PASSES`); promotion requires a measured streak                   |
| Flake read as a regression | `INDETERMINATE` is its own outcome; pass rates and streaks count graded cases only                     |
| CI time                    | `ALWAYS_PASSES` ≤ 10 fast cases; `USUALLY_PASSES` never in the PR lane                                 |
| Key management             | skip-without-key locally; CI-only execution via secret                                                 |
| Judge misjudges            | strict YES/NO contract, self-consistency voting on contested cases, nightly reports reviewed by humans |

## Acceptance criteria

- `evalTest` + `LLMJudge` unit-tested; parsing and voting verified with a mock
  client.
- Without an API key, the eval suites skip cleanly and every existing lane
  stays green.
- With a key, the three seed evals run and produce per-eval results.
- A run timeout, a judge API error, a reply that fails validation, and an
  even split of the decided votes each settle `INDETERMINATE` with
  `accepted: null`, and leave the pass rate unchanged.
- Nightly workflow publishes the pass-rate artifact; promotion/demotion rules
  are documented and followed.
- The PR CI lane runs only promoted (`ALWAYS_PASSES`) evals.

## Open questions

1. Nightly budget cap per run (proposed: time-boxed, fail-open on budget
   exhaustion rather than red).
