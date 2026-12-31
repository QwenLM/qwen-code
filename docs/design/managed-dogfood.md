# Managed shadow runs

[English](managed-dogfood.md) | [简体中文](managed-dogfood.zh-CN.md)

## Scope

D4.1 replaces per-run scripts, not GitHub CI. From a trusted checkout with Node 22+, authenticated `gh` and a running local Managed server, set `QWEN_DOGFOOD_PORT`, `QWEN_SERVER_TOKEN`, `QWEN_DOGFOOD_NODE` and `QWEN_DOGFOOD_ROOT`. Use a dedicated local `--no-shell` Worker paired to that existing private scratch root. Keep credentials and reports outside it. Files-only does not imply read-only: use an isolated test deployment without privileged extensions. Public input goes to the configured model and consumes tokens.

## Execution

Run `node scripts/managed-dogfood.mjs review 23214`, `node scripts/managed-dogfood.mjs triage 23324` (issue or PR), or `node scripts/managed-dogfood.mjs verify-pr 23214 <round-dir>`. The host reads QwenLM/qwen-code metadata and PR diff, checks the head again, and stages only data and trusted skill references. Verification requires matching round context and reviews an existing report and assertion ledger, not a new test execution. Static review is not a full checkout. No publishing or approvals.

Each run registers a fresh session-isolated path, binds one skill, submits one turn and records tool states, usage and response in a private temporary directory printed at startup. Treat generated output as untrusted. If the server retracts streamed text (`stream.reconciled`), fail the run without saving a draft because earlier fragments may be stale. Cancel on timeout or interruption and confirm session closure. Gateway registrations and scratch inputs remain for inspection; operators retire them after closing the session. No pairing, scheduling or turn retries. Only an ambiguous session creation is replayed once with the same idempotency key. The stream deadline is ten minutes. A saved report does not prove cleanup: require a zero exit and `Session closed`.

## Run records

D4.2 writes `run.json` separately from the draft, including on failure. A valid task records preparation, turn and cleanup separately. A failed close never erases successful work. Diagnostics use stage names, status codes and tool counts, not exception bodies. `node scripts/managed-dogfood.mjs summary <output-dir> ...` reads explicit local run directories without credentials. It counts failed calls once per tool call ID and reports observed workspace queue intervals. Missing observations are unknown, not zero. Optional `QWEN_DOGFOOD_DATA` points to the local Managed data directory for summed main-model request durations in this single-turn session. These are not wall-clock latency. Token totals only include reported counters.

## Batch runs

D4.4 replaces the one-off three-process experiment. Use `node scripts/managed-dogfood.mjs batch --workers A,B,C --roots /scratch/a,/scratch/b,/scratch/c --tasks review:23350,triage:23352,verify-pr:23214 --round-dir /path/to/round`. Replace A/B/C with actual node IDs. Each position pairs one distinct Worker with its own existing, non-overlapping local root and one task. Use comma-free paths. The port, token and optional telemetry directory are shared. Include `--round-dir` only for a batch with one verification task. No automatic selection or retry.

Validate the whole mapping before dispatch. Run independently, cancel on interruption and wait for cleanup. Print the batch directory and save per-task outputs plus `summary.json` in input order. Any failure, including cleanup, means nonzero exit. A missing evidence file fails only that task. This checks session closure, not physical lease retirement.

## Acceptance

`scripts/tests/managed-dogfood.test.js` covers bad inputs, evidence mismatch, stream handling and cleanup. Verify a real shadow run produces a skill event, file reads, usage and a closed session. Open question: workspace retirement needs an owner lifecycle API.
