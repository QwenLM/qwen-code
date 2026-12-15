# Issue Follow-up Bot Credential Isolation (Batch 3 — Slice 2)

[English](2026-12-15-issue-followup-credential-isolation.md) | [简体中文](2026-12-15-issue-followup-credential-isolation.zh-CN.md)

The planner writes the plan in its clean working directory. Only a successful planner can upload it, and a missing plan fails the job. Dry-run publishing uses the read-only job token. Only an explicit live run receives a write PAT.

Status: Implemented (Batch 3 Slice 2 of #19346; tracks #20563)
Date: 2026-12-15

## Problem statement

`.github/workflows/qwen-issue-followup-bot.yml` previously declared `BOT_GITHUB_TOKEN: '${{ secrets.QWEN_CODE_BOT_TOKEN || secrets.CI_BOT_PAT }}'` at the workflow level, requested workflow-level `issues: write`, and passed both the write PAT and raw `secrets.OPENAI_API_KEY` directly into the LLM step analyzing untrusted external GitHub issue text.

## Goals and scope boundaries

### In scope

- Remove workflow-level `BOT_GITHUB_TOKEN` and narrow workflow/planner permissions to `contents: read` and `issues: read`.
- Keep the LLM planner (`follow-up-issues`) strictly read-only: read-only `GITHUB_TOKEN`, read-only `safe_gh` shim (`gh issue view`, `gh issue list`, `gh label list` only), and loopback `.github/scripts/ci/review-openai-proxy.cjs` so the agent process only ever sees an ephemeral per-run bearer token.
- Move all GitHub writes (`gh issue edit --add-label`, `gh issue comment`) into a separate LLM-free `publish-followup` job backed by `.github/scripts/ci/issue-followup-publish.mjs` with fail-closed JSON, marker, label-existence, secret-leak, and idempotency validation.
- Preserve the eligibility rules the pre-isolation workflow enforced in its prompt — skip assigned issues, skip issues that already carry a bot marker, and treat issue content as untrusted — by restating them for the planner and enforcing them in the trusted publisher.
- Add workflow and publisher unit tests covering the isolated boundary.

### Out of scope

- Remaining Batch 3 workflows (`qwen-ci-flaky-rerun.yml`, `qwen-code-pr-review.yml` `resolve-pr`, and `qwen-autofix.yml`): tracked in #20563 for separate focused PRs.
- Replacing `QWEN_CODE_BOT_TOKEN` / `CI_BOT_PAT` with a dedicated GitHub App: tracked at the repo-wide credential layer under #19346.
- Running the planner under a dedicated unprivileged UID or container — the `runuser -u review-agent` boundary that `qwen-code-pr-review.yml` applies to untrusted fork PRs — is a program-wide change tracked under #19346 / #20563, not a per-slice one.

## Design decisions

1. **Untrusted read-only planner (`follow-up-issues`)**: Sparse-checks out only `.github/scripts/ci/review-openai-proxy.cjs` from `github.sha`. A dedicated staging step writes `OPENAI_API_KEY` and `OPENAI_BASE_URL` into a `0700` `mktemp -d` directory and then exits; the agent step starts the loopback proxy on `127.0.0.1` from that directory and receives neither secret. The key file is unlinked before `qwen` launches, and an `if: always()` step sweeps the staged directory so a failure between the two steps cannot leave the raw key on the persistent ECS pool. Staging is a separate step because `unset` is not a boundary on Linux: the exec-time environment block stays readable at `/proc/<shell-pid>/environ` for the whole life of the process, and the planner runs `run_shell_command` as that same UID under `--approval-mode yolo`, so a prompt-injected issue body could otherwise recover the raw key from its own ancestor shell. The agent step strips `HTTP(S)_PROXY` from `qwen` while the read-only `safe_gh` shim restores runner egress proxies, and writes `followup-plan.json` as an artifact.
2. **Trusted publisher (`publish-followup`)**: Runs on ephemeral `ubuntu-latest`, sparse-checks out only `.github/scripts/ci/issue-followup-publish.mjs` from `github.sha`, downloads `issue-followup-plan`, and validates every action fail-closed (schema, `scheduledLimit`, dispatched `issue_number` binding, existing repository labels, required `<!-- qwen-issue-bot:* -->` marker prefix, no secret substrings, open-issue check, and marker idempotency) before calling `gh` via `execFileSync` argv without a shell. An issue with any assignee is skipped, and an issue that already carries a `<!-- qwen-issue-bot:` or `<!-- qwen-maintain:` marker has its whole action dropped — labels included, not just the comment — unless a maintainer dispatched that exact issue number.
3. **Residual exposure**: the planner still shares a UID with the proxy process, which holds the key in memory. Reaching it there requires ptrace-level access to a non-descendant process (`/proc/<proxy-pid>/mem`), a substantially higher bar than reading an ancestor's `environ`; closing it completely is the separate-UID work listed under out of scope.

## Validation and acceptance criteria

- `node --test .github/scripts/qwen-triage-workflow.test.mjs` passes with the updated read-only planner assertions.
- `npx vitest run scripts/tests/qwen-issue-followup-bot-workflow.test.js scripts/tests/workflow-size.test.js` passes.
- The `Run Qwen issue follow-up` step contains zero references to `CI_BOT_PAT`, `QWEN_CODE_BOT_TOKEN`, `BOT_GITHUB_TOKEN`, `secrets.OPENAI_API_KEY`, or `secrets.OPENAI_BASE_URL`; the only model credential it exports is the ephemeral loopback proxy token, alongside the read-only `GITHUB_TOKEN`. The `follow-up-issues` job references the raw model credentials only in the staging step, which exits before the agent starts.
- `publish-followup` runs no LLM or repo build/test code and holds the write token exclusively inside its validation/publish step.
