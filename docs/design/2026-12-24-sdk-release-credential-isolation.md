# SDK Release Build/Publish Credential Separation (Batch 4 — Slice 1)

[English](2026-12-24-sdk-release-credential-isolation.md) | [简体中文](2026-12-24-sdk-release-credential-isolation.zh-CN.md)

Status: Implemented (Batch 4 Slice 1 of #19346; tracks #20564)
Date: 2026-12-24

## Problem statement

`.github/workflows/release-sdk.yml` (TypeScript SDK) and `.github/workflows/release-sdk-python.yml` (Python SDK) previously ran as single monolithic jobs (`release-sdk` and `release-sdk-python`) inside the `production-release` environment with `contents: write`, `id-token: write`, `pull-requests: write`, `issues: write` (and `packages: write` for TypeScript), plus `secrets.CI_BOT_PAT`. That single job executed `pnpm install`, `pip install`, `npm run build`, `npm run bundle`, unit and integration tests (with `OPENAI_API_KEY`), Docker sandbox builds, and packaging in the same runner context that held production npm/PyPI OIDC minting authority and `CI_BOT_PAT`.

## Goals and scope boundaries

### In scope

- Split both `.github/workflows/release-sdk.yml` and `.github/workflows/release-sdk-python.yml` into three jobs on hosted `ubuntu-latest` runners:
  - **`build`**: `permissions: contents: read`, no `production-release` environment, no `id-token: write`, no `CI_BOT_PAT`, and no live registry publication. Runs dependency installation, builds, unit/integration tests, and packaging, emits the resolved candidate `release_sha`, release metadata, and `SHA256SUMS` digest (`artifact_sha256`), uploads the release artifact, and executes dry-run checks without entering `production-release`.
  - **`publish`**: `needs: ['build']`, `environment: production-release`, runs only when `needs.build.outputs.is_dry_run == 'false'`, holds minimal publish permissions (`contents: write`, `id-token: write`, `pull-requests: write`, plus `packages: write` for TypeScript — no `issues: write` and no `OPENAI_API_KEY`). Validates candidate SHA and metadata formats, checks out the exact `needs.build.outputs.release_sha`, verifies `HEAD == release_sha`, downloads the built artifact, verifies exact file sets and `SHA256SUMS` digests via `sha256sum -c` (plus `sdk-release-package.mjs validate` for TypeScript), publishes the pre-built artifact with zero repo build/test/install commands, and performs release branch, GitHub Release, and release PR choreography.
  - **`report-failure`**: `needs: ['build', 'publish']`, `permissions: issues: write`, creates a failure issue using `GITHUB_TOKEN` when either `build` or `publish` fails on a non-dry-run execution.
- Update existing SDK release meta-tests (`scripts/tests/release-sdk-workflow.test.js`, `scripts/tests/downstream-release-runners.test.js`, `scripts/tests/release-handoff.test.js`) and add dedicated Batch 4 contract and behavioral verification tests (`scripts/tests/release-sdk-credential-isolation.test.js`).

### Out of scope

- Replacing `CI_BOT_PAT` with a dedicated GitHub App or introducing separate preview vs. production GitHub Environments / cloud IAM roles: tracked in #20564 and #19346 (requires external GitHub Environment / App provisioning).
- Separating signing steps in `desktop-release.yml`, `live-host-release.yml`, and `finalize-release.yml`: tracked as subsequent Batch 4 slices under #20564.

## Design decisions and rationale

1. **Hosted `ubuntu-latest` for both `build` and `publish`**: Preserves the repository invariant in `downstream-release-runners.test.js` that SDK builds and npm/PyPI provenance publishers stay on ephemeral GitHub-hosted runners rather than self-hosted release hosts, while separating credential boundaries across distinct runner VMs.
2. **Candidate SHA and artifact digest binding**: `build` resolves `release_sha` once and produces a deterministic `SHA256SUMS` manifest whose own SHA-256 travels through job outputs (`artifact_sha256`). `publish` checks out `release_sha` directly (never re-resolving a mutable branch), verifies `HEAD == release_sha`, confirms the downloaded artifact contains no unexpected extra files, verifies `SHA256SUMS` against `artifact_sha256`, and validates every packaged file with `sha256sum -c` before touching npm, PyPI, or git branches.
3. **Dry runs never enter `production-release`**: Gating `publish` on `needs.build.outputs.is_dry_run == 'false'` ensures dry-run dispatches validate packaging completely in `build` without ever requesting `production-release` approvals, OIDC tokens, or `CI_BOT_PAT`.
4. **Zero repo build or lifecycle scripts in `publish`**: TypeScript publication fetches `.github/scripts/sdk-release-package.mjs` from `github.workflow_sha`, validates `sdk.tgz`, extracts `package/package.json` from the verified tarball, and runs `npm publish "$tarball" --ignore-scripts --provenance`. Python publication updates `packages/sdk-python/pyproject.toml` via inline stdlib Python and invokes `pypa/gh-action-pypi-publish` directly on the verified `dist` directory.

## Constraints and residual risks

- **Trusted build integrity**: Because `publish` consumes artifacts produced by `build`, a compromise during `build` could still influence the packaged bytes within the verified candidate commit; however, it can no longer directly mint production npm/PyPI OIDC tokens, exfiltrate `CI_BOT_PAT`, or push branches/tags/releases from the build VM.
- **Preview vs. production environment separation**: Both stable and preview/nightly non-dry-run publishes still target the existing `production-release` environment until dedicated preview environments and tokens are provisioned under #20564.

## Validation and acceptance criteria

- `scripts/tests/release-sdk-credential-isolation.test.js` passes, asserting read-only `build` permissions/credentials, SHA+digest binding and zero build/test execution in `publish`, separate `report-failure` job permissions, and live bash fail-closed checks on tampered or unexpected artifacts for both SDKs.
- Existing suites (`scripts/tests/release-sdk-workflow.test.js`, `scripts/tests/downstream-release-runners.test.js`, `scripts/tests/release-handoff.test.js`, `scripts/tests/workflow-size.test.js`) pass.
- `.github/scripts/check-workflow-size.sh`, `.github/scripts/check-ci-budget.mjs`, `.github/scripts/check-reusable-workflow-permissions.test.mjs`, and `actionlint` pass on both modified workflows.
