# Finalize Release & Java SDK Credential Isolation (Batch 4 — Slice 2)

[English](2026-12-30-batch4-finalize-and-java-sdk-isolation.md) | [简体中文](2026-12-30-batch4-finalize-and-java-sdk-isolation.zh-CN.md)

Status: Implemented (Batch 4 Slice 2 of #19346; follows #22242; tracks #20564)
Date: 2026-12-30

## Problem statement

After Batch 4 Slice 1 (#22242) separated TypeScript and Python SDK release builds from `production-release` publishers, two remaining high-leverage release workflows still mixed untrusted dependency/build/LLM execution with production publication credentials in a single job:

1. **`.github/workflows/finalize-release.yml`** ran `pnpm install` / `npm run postinstall` / `npm run generate`, AI release-note generation (`OPENAI_API_KEY` over external PR bodies/titles), and `CHANGELOG.md` regeneration inside the same `production-release` job that held `CI_BOT_PAT`, `CI_REVIEW_BOT_PAT`, and `CI_DEV_BOT_PAT`.
2. **`.github/workflows/release-sdk-java.yml`** ran Maven verification, `corepack pnpm install` (with workspace lifecycle scripts), `npm run build`, `npm run bundle`, and the full Java daemon E2E suite inside the same `release` job that entered `production-release` and held `MAVEN_GPG_PRIVATE_KEY`, `MAVEN_GPG_PASSPHRASE`, `CENTRAL_USERNAME`, `CENTRAL_PASSWORD`, and `contents: write`.

## Goals and scope boundaries

### In scope

- Split **`.github/workflows/finalize-release.yml`** into three hosted `ubuntu-latest` jobs while preserving the exact release trigger guard and concurrency group:
  - **`prepare`** (zero checkout, no `production-release`, zero bot PATs, zero `OPENAI_API_KEY`): validates the stable `vX.Y.Z` tag, resolves the immutable `release_sha` and `previous_tag` via GitHub API, pre-fetches GitHub-generated release notes using `GITHUB_TOKEN` (the only job requesting `contents: write` for GitHub's `POST /releases/generate-notes` endpoint, executing zero repository code), hashes `generated-notes.md` into `SHA256SUMS`, and uploads `finalize-release-input`.
  - **`draft`** (`permissions: contents: read` + `pull-requests: read`, no `production-release`, zero bot PATs): checks out `release_sha` (`persist-credentials: false`), verifies `HEAD == release_sha`, installs dependencies (`--ignore-scripts` + root `postinstall`/`generate`), verifies `finalize-release-input` digests, runs `scripts/generate-release-notes.js --generated-notes-file=...` with read-only `GITHUB_TOKEN` + `OPENAI_API_KEY`, collects squash-merge PR numbers (`released-prs.txt`), regenerates `CHANGELOG.md` with `scripts/generate-changelog.js --override-tag=... --override-notes-file=...`, hashes all handoff files into `SHA256SUMS`, and uploads `finalize-release-artifacts`.
  - **`publish`** (`environment: production-release`, zero `actions/checkout`, zero Node/npm/LLM execution, zero `OPENAI_API_KEY`): validates candidate metadata and `SHA256SUMS` digests (rejecting unexpected files, symlinks, and non-numeric PR entries), updates GitHub Release notes, posts idempotent released-in PR comments, pushes only verified `CHANGELOG.md` via a clean hooks-disabled shallow clone verified against `release_sha` (idempotent on rerun-failed-jobs), and opens/approves/auto-merges the release PR using existing bot PATs with isolated `GH_CONFIG_DIR` directories.
- Add backwards-compatible CLI flags `--generated-notes-file` to `scripts/generate-release-notes.js` and `--override-tag` / `--override-notes-file` to `scripts/generate-changelog.js`.
- Split **`.github/workflows/release-sdk-java.yml`** into `prepare -> java_checks -> verify_release -> publish`:
  - **`verify_release`** (`permissions: contents: read`, no `production-release`, zero Maven Central / GPG secrets): checks out `release_sha`, verifies `HEAD == release_sha`, runs `mvn clean verify -Dgpg.skip=true`, `corepack pnpm install`, `npm run build`, `npm run bundle`, `npx tsx scripts/run-java-daemon-sdk-e2e.ts`, clean-tree check, and uploads a SHA-256 manifest covering `pom.xml` and the verified JAR/sources/javadoc artifacts.
  - **`publish`** (`if: ${{ !inputs.dry_run }}`, `environment: production-release`, `permissions: contents: write`, zero Node/pnpm/E2E/unit-test execution): validates candidate SHA and manifest digests, verifies checked-out `pom.xml` matches the verified manifest, checks tag immutability, pushes the annotated tag with `core.hooksPath=/dev/null` and `--no-verify`, signs and deploys with `mvn -DskipTests -Dcheckstyle.skip=true -Djacoco.skip=true deploy`, polls Maven Central availability, and creates the GitHub Release.
- Keep existing bot PATs (`CI_BOT_PAT`, `CI_REVIEW_BOT_PAT`, `CI_DEV_BOT_PAT`) because GitHub Apps are unavailable in this deployment environment.
- Expand `scripts/tests/release-sdk-credential-isolation.test.js` with structural isolation assertions, live bash fail-closed digest tests, real-git changelog push verification, and script flag tests, and update affected workflow contract suites and `.github/workflows/.size-baseline`.

### Out of scope

- Desktop and Live Host signing certificate separation (`desktop-release.yml`, `live-host-release.yml`): tracked as Batch 4 Slice 3 under #20564.
- `release.yml` / companion / Chrome extension digest binding and separate preview vs. production GitHub Environments and cloud IAM roles: tracked as Batch 4 Slice 4 under #20564.

## Design decisions and rationale

1. **Three-job split in `finalize-release.yml` keeps `draft` free of every write permission**: GitHub's `POST /repos/{owner}/{repo}/releases/generate-notes` endpoint requires `contents: write` on `GITHUB_TOKEN` even though it only renders notes. Isolating that single API call inside a zero-checkout `prepare` job keeps `draft` (which runs npm installs and LLM summarization on external PR text) read-only and free of bot PATs. `draft` therefore declares `contents: read` plus the `pull-requests: read` that `generate-release-notes.js` needs to read PR bodies and labels over GraphQL: the base workflow got that reach from `CI_BOT_PAT`, which job `permissions` do not constrain, and omitting the scope fails the step and — because it is `continue-on-error` — silently drops the AI notes.
2. **In-memory release-notes override in `generate-changelog.js`**: Previously `generate-changelog.js` ran after `gh release edit` so it could read the newly updated AI release notes back from the GitHub Releases API. Passing `--override-tag` / `--override-notes-file` lets `draft` render the identical `CHANGELOG.md` without writing to GitHub or holding `CI_BOT_PAT`, while preserving legacy-branch fallback when older checked-out refs predate the flags.
3. **Zero-checkout `publish` in `finalize-release.yml`**: `publish` sets `GH_REPO` and uses a temporary hooks-disabled shallow clone only when `changelog_changed == 'true'`, verifying `HEAD == release_sha` (or allowing an identical prior changelog commit on rerun-failed-jobs) and pushing `--no-verify` via a one-shot host-scoped credential helper.
4. **Dry runs never enter `production-release` in `release-sdk-java.yml`**: Moving Maven verify, pnpm install, CLI build/bundle, and Java daemon E2E into read-only `verify_release` lets `dry_run: true` complete full verification without touching `production-release` or Maven Central / GPG credentials, matching Batch 4 Slice 1 (#22242).

## Constraints and residual risks

- `publish` in `finalize-release.yml` trusts the verified text of `release-notes.md`, `CHANGELOG.md`, and numeric PR IDs produced by `draft`; compromising `draft` could affect release-note or changelog prose, though `draft` cannot read or use `CI_BOT_PAT`, `CI_REVIEW_BOT_PAT`, or `CI_DEV_BOT_PAT`.
- `publish` in `release-sdk-java.yml` still invokes `mvn deploy` to sign and publish via `maven-gpg-plugin` and `central-publishing-maven-plugin` against the verified `release_sha` commit from protected `main`, while eliminating all Node/pnpm/E2E/unit-test execution from the signing VM.

## Validation and acceptance criteria

- `scripts/tests/release-sdk-credential-isolation.test.js` passes for TypeScript SDK, Python SDK, `finalize-release.yml`, and `release-sdk-java.yml`, including live bash fail-closed digest/symlink/PR-number tests, real-git changelog push tests, and unit tests for `--generated-notes-file` and `applyReleaseNotesOverride`.
- Existing suites (`ai-release-notes-workflow.test.js`, `release-sdk-workflow.test.js`, `downstream-release-runners.test.js`, `sdk-java-workflow.test.js`, `release-concurrency-groups.test.js`, `generate-release-notes.test.js`, `workflow-size.test.js`) pass.
- `actionlint`, `yamllint`, `.github/scripts/check-workflow-size.sh`, `.github/scripts/check-ci-budget.mjs`, and `.github/scripts/check-reusable-workflow-permissions.test.mjs` pass cleanly.
