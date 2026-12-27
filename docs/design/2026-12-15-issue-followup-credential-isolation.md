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

## Design decisions

1. **Read-only planner (`follow-up-issues`)** starts the host loopback proxy on ephemeral `ubuntu-latest`. A separate step stages model credentials and exits. The key file is removed after proxy startup. The pinned container runs as unprivileged `node` with its own process namespace, a read-only root and temporary `/tmp`. The CLI and `gh` mounts are read-only. Only `/work` persists writes to the host. The container receives a read-only GitHub token and a temporary proxy token, without workspace, Docker socket or Actions command file mounts. Only a nonempty regular plan file is uploaded.
2. **Trusted publisher (`publish-followup`)**: Runs on ephemeral `ubuntu-latest`, sparse-checks out only `.github/scripts/ci/issue-followup-publish.mjs` from `github.sha`, downloads `issue-followup-plan`, and validates every action fail-closed (schema, `scheduledLimit`, dispatched `issue_number` binding, existing repository labels, required `<!-- qwen-issue-bot:* -->` marker prefix, no secret substrings, open-issue check, and marker idempotency) before calling `gh` via `execFileSync` argv without a shell. An issue with any assignee is skipped, and an issue that already carries a `<!-- qwen-issue-bot:` or `<!-- qwen-maintain:` marker has its whole action dropped — labels included, not just the comment — unless a maintainer dispatched that exact issue number.
3. **Publication limits and residual risk**. Allow only existing `type/*`, `category/*`, `scope/*` and `status/need-information` labels. Comments require a separate body after the marker, without additional hidden markers or mentions. The container shares host networking to reach the loopback proxy and GitHub, so it retains network access. Validation cannot establish the factual accuracy of comments.

## Validation and acceptance criteria

- `node --test .github/scripts/qwen-triage-workflow.test.mjs` passes with the updated read-only planner assertions.
- `npx vitest run scripts/tests/qwen-issue-followup-bot-workflow.test.js scripts/tests/workflow-size.test.js` passes.
- The `Run Qwen issue follow-up` step contains zero references to `CI_BOT_PAT`, `QWEN_CODE_BOT_TOKEN`, `BOT_GITHUB_TOKEN`, `secrets.OPENAI_API_KEY`, or `secrets.OPENAI_BASE_URL`; the only model credential it exports is the ephemeral loopback proxy token, alongside the read-only `GITHUB_TOKEN`. The `follow-up-issues` job references the raw model credentials only in the staging step, which exits before the agent starts.
- `publish-followup` runs no LLM or repo build/test code and holds the write token exclusively inside its validation/publish step.
