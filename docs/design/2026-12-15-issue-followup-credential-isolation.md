# Issue Follow-up Bot Credential Isolation (Batch 3 — Slice 2)

[English](2026-12-15-issue-followup-credential-isolation.md) | [简体中文](2026-12-15-issue-followup-credential-isolation.zh-CN.md)

Status: Implemented (Batch 3 Slice 2 of #19346; tracks #20563)
Date: 2026-12-15

## Problem statement

`.github/workflows/qwen-issue-followup-bot.yml` previously declared `BOT_GITHUB_TOKEN: '${{ secrets.QWEN_CODE_BOT_TOKEN || secrets.CI_BOT_PAT }}'` at the workflow level, requested workflow-level `issues: write`, and passed both the write PAT and raw `secrets.OPENAI_API_KEY` directly into the LLM step analyzing untrusted external GitHub issue text.

## Goals and scope boundaries

### In scope

- Remove workflow-level `BOT_GITHUB_TOKEN` and narrow workflow/planner permissions to `contents: read` and `issues: read`.
- Keep the LLM planner (`follow-up-issues`) strictly read-only: read-only `GITHUB_TOKEN`, read-only `safe_gh` shim (`gh issue view`, `gh issue list`, `gh label list` only), and loopback `.github/scripts/ci/review-openai-proxy.cjs` so the agent process only ever sees an ephemeral per-run bearer token.
- Move all GitHub writes (`gh issue edit --add-label`, `gh issue comment`) into a separate LLM-free `publish-followup` job backed by `.github/scripts/ci/issue-followup-publish.mjs` with fail-closed JSON, marker, label-existence, secret-leak, and idempotency validation.
- Add workflow and publisher unit tests covering the isolated boundary.

### Out of scope

- Remaining Batch 3 workflows (`qwen-ci-flaky-rerun.yml`, `qwen-code-pr-review.yml` `resolve-pr`, and `qwen-autofix.yml`): tracked in #20563 for separate focused PRs.
- Replacing `QWEN_CODE_BOT_TOKEN` / `CI_BOT_PAT` with a dedicated GitHub App: tracked at the repo-wide credential layer under #19346.

## Design decisions

1. **Untrusted read-only planner (`follow-up-issues`)**: Sparse-checks out only `.github/scripts/ci/review-openai-proxy.cjs` from `github.sha`, starts the loopback proxy on `127.0.0.1` with a `0600` key file that is unlinked before `qwen` launches, unsets `UPSTREAM_OPENAI_API_KEY` and `UPSTREAM_OPENAI_BASE_URL`, strips `HTTP(S)_PROXY` from `qwen` while restoring runner egress proxies inside the read-only `safe_gh` shim, and writes `followup-plan.json` as an artifact.
2. **Trusted publisher (`publish-followup`)**: Runs on ephemeral `ubuntu-latest`, sparse-checks out only `.github/scripts/ci/issue-followup-publish.mjs` from `github.sha`, downloads `issue-followup-plan`, and validates every action fail-closed (schema, `scheduledLimit`, dispatched `issue_number` binding, existing repository labels, required `<!-- qwen-issue-bot:* -->` marker prefix, no secret substrings, open-issue check, and marker idempotency) before calling `gh` via `execFileSync` argv without a shell.

## Validation and acceptance criteria

- `node --test .github/scripts/qwen-triage-workflow.test.mjs` passes with the updated read-only planner assertions.
- `npx vitest run scripts/tests/qwen-issue-followup-bot-workflow.test.js scripts/tests/workflow-size.test.js` passes.
- `follow-up-issues` contains zero references to `CI_BOT_PAT`, `QWEN_CODE_BOT_TOKEN`, `BOT_GITHUB_TOKEN`, or raw `OPENAI_API_KEY`.
- `publish-followup` runs no LLM or repo build/test code and holds the write token exclusively inside its validation/publish step.
