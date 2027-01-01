# Autofix Credential Isolation (Batch 3 — Slice 5a & Repair Clean-Child Hardening)

[English](2026-12-24-autofix-credential-isolation.md) | [简体中文](2026-12-24-autofix-credential-isolation.zh-CN.md)

Status: Implemented (Batch 3 Slice 5a merged via #22033; post-merge repair clean-child hardening in this PR; tracks #20563 and #19346)
Date: 2026-12-24

## Problem statement

`.github/workflows/qwen-autofix.yml` previously injected `secrets.AUTOFIX_OPENAI_API_KEY` directly as `OPENAI_API_KEY` into all four sandboxed agent steps (`Assess candidates`, `Develop fix`, `Triage and address`, and `Repair deterministic rejection`), forwarded `secrets.CI_DEV_BOT_PAT` into `Find candidate issues` and `Assess candidates`, and left `Repair deterministic rejection` running directly in the outer step shell after `Verification gate` had executed PR branch build/test code on the host. Under that topology:

- Untrusted branch or issue-influenced code running inside the Docker sandbox could read the raw upstream model key from `OPENAI_API_KEY`.
- Read-only candidate scanning and candidate assessment carried a write-capable `CI_DEV_BOT_PAT` unnecessarily.
- A `$GITHUB_ENV` plant of `BASH_FUNC_<cmd>%%` or overridden `WORKDIR`/`HOME`/`GITHUB_WORKSPACE`/`PR`/`ISSUE`/`HTTPS_PROXY` written during `Verification gate` could hijack command words in `Repair deterministic rejection` before the model proxy wrapper started, exposing `UPSTREAM_OPENAI_API_KEY`.

## Goals and scope boundaries

### In scope

- Route all four autofix agent steps (`assess`, `develop`, `address`, and `repair`) through the staged `docker-bridge` OpenAI proxy (`.github/scripts/ci/run-with-openai-proxy.sh` and `.github/scripts/ci/review-openai-proxy.cjs`), verified by SHA-256 digests captured on the trusted base checkout before PR branch checkout.
- Remove `CI_DEV_BOT_PAT` from `Assess candidates` and downgrade `Find candidate issues` to read-only `secrets.GITHUB_TOKEN` with minimal read permissions (`contents: read`, `issues: read`, `pull-requests: read`) mirrored on the reusable-workflow caller `.github/workflows/qwen-autofix-pr.yml`.
- Harden `Repair deterministic rejection` against `$GITHUB_ENV` startup and function-import injection from `Verification gate`:
  - Pin `BASH_ENV`, `SHELLOPTS`, `LD_PRELOAD`, `LD_AUDIT`, `LD_LIBRARY_PATH`, `RUNNER_TEMP`, `WORKDIR`, `HOME`, `GITHUB_WORKSPACE`, `TRUSTED_PATH`, `TRUSTED_HTTP_PROXY`, `TRUSTED_HTTPS_PROXY`, `PR`, and `ISSUE` at step level from trusted expression context.
  - Execute the entire `repair` body inside a `/usr/bin/env -i ... /bin/bash --norc -e -o pipefail -s <<'REPAIR_CLEAN_CHILD'` allowlisted child so no `BASH_FUNC_*` import or untrusted `$GITHUB_ENV` variable survives into either the prep commands or `run-with-openai-proxy.sh`.
  - Capture `trusted_http_proxy` and `trusted_https_proxy` during `review-address`'s pre-checkout `stage` step so ECS runners that require an outbound host proxy retain connectivity inside `env -i` without trusting post-gate `$GITHUB_ENV` proxy variables.
- Update `.github/workflows/qwen-autofix.md#af-126` to reflect the proxy boundary and honest residual risk.
- Add structural and behavioral regression tests in `scripts/tests/qwen-autofix-token-isolation.test.js`.

### Out of scope

- Splitting `issue-autofix`'s post-agent `Publish PR` / `Withdraw claim on failure` steps into a separate trusted publisher job: tracked as Batch 3 Slice 5b under #20563.
- Disposable runner isolation for host-side verification gates: tracked separately under Batch 2 (#20562 / #16514 / #17311).
- Replacing `CI_DEV_BOT_PAT` with a dedicated GitHub App: tracked at the repo-wide credential layer under #19346.

## Design decisions and rationale

1. **Trusted staging + SHA-256 check before proxy launch**: Both `issue-autofix` and `review-address` copy `.github/scripts/ci/review-openai-proxy.cjs` and `.github/scripts/ci/run-with-openai-proxy.sh` from the trusted base checkout into `${RUNNER_TEMP}/autofix-openai-proxy/` during `stage` (before `review-address`'s `prepare` checks out the PR branch) and record their SHA-256 digests in step outputs. Every agent step verifies both digests via `/usr/bin/sha256sum -c` before running the wrapper.
2. **Ephemeral per-run `docker-bridge` proxy token**: `run-with-openai-proxy.sh` writes `UPSTREAM_OPENAI_API_KEY` to a `0600` temp file, unsets `UPSTREAM_OPENAI_*`, starts `review-openai-proxy.cjs` bound to the Docker bridge gateway with `NODE_USE_ENV_PROXY=1`, waits for `/__health`, removes the key file, and exports only the ephemeral bearer token and `http://host.docker.internal:<port>` to `run-agent.mjs` and the Docker sandbox.
3. **Whole-step `env -i` clean child for `Repair deterministic rejection`**: Because `Verification gate` executes PR branch build/test commands on the host before `repair` runs, step-level `BASH_ENV`/`SHELLOPTS`/`LD_*` pins alone cannot stop bash from importing `BASH_FUNC_<name>%%` functions planted in `$GITHUB_ENV`. Launching the entire `repair` body directly through `LD_PRELOAD= LD_AUDIT= LD_LIBRARY_PATH= /usr/bin/env -i ... /bin/bash --norc -e -o pipefail -s <<'REPAIR_CLEAN_CHILD'` drops every `$GITHUB_ENV` entry and exported shell function before the first inner command runs, matching the workflow's `verify`, `verify_repair`, and `finalize` clean-child discipline.
4. **Stage-captured proxy forwarding on ECS runners**: Capturing `HTTP_PROXY`/`HTTPS_PROXY` at `stage` time (prior to PR checkout) and restoring them inside the `repair` clean child only when non-empty preserves ECS runner outbound API reachability while blocking post-gate `$GITHUB_ENV` proxy hijacking of `UPSTREAM_OPENAI_API_KEY`.

## Constraints and residual risks

- **Workflow byte budget**: `.github/workflows/qwen-autofix.yml` must remain below the 470,000-byte ceiling enforced by `.github/scripts/check-workflow-size.sh`, with `.github/workflows/.size-baseline` updated in the same PR.
- **Residual sandbox proxy window**: Branch-controlled code running inside the Docker sandbox can still issue inference calls through the ephemeral proxy token until the agent step exits and the wrapper terminates the proxy. Keep `AUTOFIX_OPENAI_API_KEY` low-privilege, quota-bounded, and rotatable.
- **Same-UID host filesystem**: On self-hosted runners, `RUNNER_TEMP` and `HOME` remain same-UID writable across steps in the same job; full host-filesystem isolation awaits disposable runners (#20562).

## Validation and acceptance criteria

- `scripts/tests/qwen-autofix-token-isolation.test.js` passes, including structural checks on all four agent steps, step-level pins, stage-time proxy captures, the verbatim `env -i` clean-child launch chain on `repair`, and a live bash behavioral test verifying that poisoned `BASH_FUNC_echo%%`, `BASH_FUNC_node%%`, and `HTTPS_PROXY` values in the outer environment cannot hijack commands or exfiltrate `UPSTREAM_OPENAI_API_KEY`.
- Existing autofix workflow suites (`qwen-autofix-verification-contracts-workflow.test.js`, `qwen-autofix-workflow.test.js`, `qwen-autofix-runner-workflow.test.js`, `workflow-size.test.js`) remain green.
- `.github/scripts/check-workflow-size.sh`, `.github/scripts/check-ci-budget.mjs`, `.github/scripts/check-reusable-workflow-permissions.test.mjs`, and `actionlint` all pass.
