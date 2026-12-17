# Watch and Fix: Strict verifier

[English](strict-verifier.md) | [简体中文](strict-verifier.zh-CN.md)

## Gap and scope

S5–S7 waits for a repair and can declare clean from review alone. Change only the post-fix pipeline, verifier and tests. Driver, durable store, routes, SDK and UI integration remain separate.

## Decisions

With auditing enabled and `strict: true`, observe the first and every new eligible HEAD. Deduplicate by PR and HEAD, not by an earlier ordinary clean verdict. Respect active issues, pending fixes, concurrency, cancellation and workspace checks. Carry `totalRounds` across repairs; never raise `maxAuditRounds` to fit the minimum. A new HEAD after terminal review starts a new cycle.

Require at least two consecutive independent blind sessions, then adversarial review, then `real_verification`. Only trusted runner evidence bound to this PR and HEAD can pass: observed local scenario and outcome, A/B and mutation results or specific reasons for omission. `not_applicable` needs a scope reason, not missing permissions. Model text alone cannot attest execution. The built-in PLAN bridge reports blocked without running PR scripts or raising permissions. An injected runner must independently establish safety and provenance; text validation cannot prove actual execution.

## Acceptance and integration

Test first/new HEAD, stale replies, invalid evidence, human escalation, failure dispatch and budget exhaustion alongside legacy tests. A verified failure uses existing repair dispatch and starts blind review again on the next HEAD. Missing, blocked or uncertain evidence never yields clean. Snapshots and persisted state include `strict`, `realEnv` and the new phase. Stage 3 bypasses LLM model routing while preserving the review model metadata. The daemon operator supplies a trusted executable outside the checkout via `--strict-verifier` (such as an out-of-repo copy of `scripts/strict-pr-verifier.mjs` for `qwen-code`); without it the PLAN bridge reports blocked. The runner forwards a curated non-secret environment and terminates the verifier process group on abort. The executable receives a single JSON argument (`prKey`, `headSha`, `checkout`, optional `baseRefName` and `headRefName`) and returns one bounded JSON report on stdout. It must verify the exact HEAD and clean tree, run real builds/tests/probes plus zero-mutation A/B and mutation checks where applicable, and redact secrets.
