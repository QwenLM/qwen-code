# Repo Hygiene Patrol Credential Isolation (Batch 3 — Slice 1)

[English](2026-12-14-repo-hygiene-credential-isolation.md) | [简体中文](2026-12-14-repo-hygiene-credential-isolation.zh-CN.md)

Status: Implemented (Batch 3 Slice 1 of #19346; tracks #20563)
Date: 2026-12-14

## Problem statement

`.github/workflows/repo-hygiene.yml` previously exposed two credential boundaries inside its untrusted AI/code-execution jobs:

1. `scan` and `fix` passed raw `secrets.AUTOFIX_OPENAI_API_KEY` directly into `OPENAI_API_KEY`, making the upstream model key readable inside the Docker-sandboxed agent process.
2. `scan` and `fix` received `secrets.CI_DEV_BOT_PAT` for credential validation, read-only open-PR dedup queries, and (in `fix`) PR pushing and report-only issue filing inside the same job that executed agent-authored edits and verification commands.

## Goals and scope boundaries

### In scope

- Remove `CI_DEV_BOT_PAT` completely from `scan` and `fix`.
- Move upfront bot credential validation into the checkout-free `dedup` job and switch read-only open-PR dedup queries (`gh pr list`) to `secrets.GITHUB_TOKEN` (`pull-requests: read`).
- Route Docker-sandboxed `scan` and `fix` model traffic through host-side `.github/scripts/ci/review-openai-proxy.cjs` via a reusable `.github/scripts/ci/run-with-openai-proxy.sh` wrapper so the agent only ever receives an ephemeral per-run bearer token.
- Extend `review-openai-proxy.cjs` with a fail-closed `OPENAI_PROXY_BIND_HOST` option (default `127.0.0.1`; permits only loopback or RFC 1918 IPv4 such as Docker's `bridge` gateway IP, rejecting wildcard/public hosts).
- Split GitHub writes (`git push`, `gh pr create`, PR labeling/commenting, and report-only issue filing) into a dedicated trusted `publish` job that checks out no repository code and validates the branch name, base/head SHAs, and git bundle artifact before pushing.

### Out of scope

- Remaining Batch 3 bot workflows (`qwen-issue-followup-bot.yml`, `qwen-ci-flaky-rerun.yml`, `qwen-code-pr-review.yml` `resolve-pr`, and `qwen-autofix.yml`): tracked in #20563 for separate focused PRs reusing `.github/scripts/ci/run-with-openai-proxy.sh`.
- Replacing `CI_DEV_BOT_PAT` with a dedicated GitHub App installation token: tracked at the repo-wide credential layer under #19346 / #20564.

## Proposed solution and design decisions

### 1. Host-side model proxy across the Docker sandbox boundary

`repo-hygiene.yml` runs Qwen Code with `"tools": { "sandbox": "docker" }`, which launches a Docker container with `--add-host host.docker.internal:host-gateway` and forwards only `OPENAI_API_KEY` and `OPENAI_BASE_URL` into the container.

- `.github/scripts/ci/review-openai-proxy.cjs` accepts `OPENAI_PROXY_BIND_HOST` (default `127.0.0.1`) and fails closed unless the address is `127.0.0.1` or RFC 1918 private IPv4 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`). IPv6 literals are refused: the wrapper interpolates the bind host unbracketed into `http://` URLs.
- `.github/scripts/ci/run-with-openai-proxy.sh` writes `UPSTREAM_OPENAI_API_KEY` to a `0600` temp file, unsets `UPSTREAM_OPENAI_API_KEY` and `UPSTREAM_OPENAI_BASE_URL`, starts `review-openai-proxy.cjs` bound to the Docker `bridge` gateway IP (in `docker-bridge` mode) or `127.0.0.1` (in `loopback` mode), verifies `/__health`, unlinks the key file before spawning the child command, exports only the random ephemeral `PROXY_TOKEN` as `OPENAI_API_KEY` and `http://host.docker.internal:<port>` as `OPENAI_BASE_URL`, and tears down the proxy on exit.
- Because the proxy lives on the host while the agent executes in Docker, the agent cannot read the upstream key from its environment, filesystem, or `/proc`.

### 2. Untrusted `fix` -> artifact -> trusted `publish` split

- `fix` packages the verified branch as `${WORKDIR}/hygiene.bundle` (`git bundle create "${WORKDIR}/hygiene.bundle" "${BASE_SHA}..${BRANCH}"`) and exposes `branch`, `base_sha`, `head_sha`, `gate_result`, `verify_result`, and `has_bundle` as job outputs alongside the `fix-artifacts` upload.
- `publish` depends on `['dedup', 'fix']`, checks out nothing, downloads `fix-artifacts`, validates `BRANCH` against `^hygiene/[0-9]{8}-[0-9]{4}$` and `BASE_SHA`/`EXPECTED_HEAD_SHA` against `^[0-9a-f]{40}$`, fetches only `BASE_SHA` (`--depth=1`) into a fresh bare repo with `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_SYSTEM=/dev/null`, runs `git bundle verify`, fetches the branch from the bundle, asserts the resolved commit SHA matches `EXPECTED_HEAD_SHA`, and pushes with `--no-verify`.
- Report-only issue filing also runs exclusively inside `publish`.

## Constraints, risks, and validation

- **Risk**: On a non-standard Docker host where `bridge` network has no IPv4 gateway or host firewall blocks bridge-to-host traffic, `docker-bridge` mode would fail closed at proxy startup or health check.
  - **Mitigation**: `repo-hygiene.yml` `fix` already enforces `runner.environment == 'github-hosted'` (`ubuntu-latest`), where Docker's default `bridge` gateway (`172.17.0.1`) is reachable via `host.docker.internal` without UFW blocking it.
- **Validation**:
  - `node --test .github/scripts/ci/review-openai-proxy.test.mjs` covers unsafe bind host rejection and end-to-end `run-with-openai-proxy.sh` secret stripping + proxying.
  - `npx vitest run scripts/tests/qwen-repo-hygiene-workflow.test.js scripts/tests/workflow-size.test.js` verifies zero `CI_DEV_BOT_PAT` in `scan`/`fix`, proxy invocation in both agent steps, checkout-free `publish` job, and real local git bundle transfer + bare-repo push.

## Acceptance criteria

- Neither `scan` nor `fix` references `CI_DEV_BOT_PAT` or injects raw `OPENAI_API_KEY` into the agent step.
- Both `scan` and `fix` invoke `.github/scripts/ci/run-with-openai-proxy.sh` in `docker-bridge` mode.
- `publish` is a separate job that checks out no repo code, validates branch/SHA/bundle inputs fail-closed, and performs all PR and issue writes.
- All proxy unit tests and repo-hygiene workflow meta-tests pass.
