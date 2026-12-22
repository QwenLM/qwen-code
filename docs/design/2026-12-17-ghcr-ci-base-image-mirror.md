# GHCR Mirror for Pinned CI & Release Base Images

[English](./2026-12-17-ghcr-ci-base-image-mirror.md) | [简体中文](./2026-12-17-ghcr-ci-base-image-mirror.zh-CN.md)

## Problem

GitHub-hosted runners share NAT egress IPs and regularly hit anonymous Docker
Hub rate limits (`429 Too Many Requests` at `auth.docker.io/token` or transient
`unauthorized` errors at `registry-1.docker.io`). Release run `49905358377`
(`#20978`) failed both Linux audio prebuild jobs before compilation began.

PR `#20979` mitigated the immediate outage for `audio-capture-prebuilds.yml` by
pinning the digest and falling back across public mirrors (`mirror.gcr.io` and
`public.ecr.aws`), but three structural gaps remained:

1. **Third-party anonymous mirrors have no SLA**: `mirror.gcr.io` is a GCP
   pull-through cache with no third-party availability guarantee, and
   `public.ecr.aws` still enforces per-IP anonymous throttling. Upstream
   security retags can also cause third-party caches to evict old untagged
   digests.
2. **Compound `tag@digest` refs in `docker image inspect`**: passing
   `repo:tag@sha256:...` works on legacy `overlay2` stores, but newer
   containerd-backed image stores can fail local cache lookup with `No such
image` because `docker pull` records only canonical `repo@sha256:...`
   digests.
3. **Repository-wide exposure**: other GitHub-hosted workflows (`Dockerfile`,
   `qwen-code-pr-review.yml` fork lanes, `desktop-release.yml`) still pull
   pinned Docker Hub images directly.

## Goals and Scope

- Mirror digest-pinned upstream base images into our own GitHub Container
  Registry namespace (`ghcr.io/qwenlm/qwen-code-mirror/<repo>`) while
  preserving byte-for-byte identical OCI manifest digests.
- Avoid introducing external secrets (use `GITHUB_TOKEN` with `packages: write`
  inside `QwenLM/qwen-code`).
- Keep self-hosted mainland ECS runners (`ecs-qwen`, `ecs-review`,
  `ecs-qwen-release-host`) fast by preserving Docker Hub / local daemon mirrors
  first on self-hosted runners.
- Execute cutover in two zero-outage phases so no workflow ever fails with
  `403 denied` or `404 manifest unknown` before GHCR packages are seeded and
  verified public.

## Design

### 1. Declarative Mirror Manifest (`.github/ci-base-images.json`)

A single JSON manifest lists every mirrored Docker Hub library image with:

- `id`: stable identifier for targeted `--image` syncs.
- `upstream` / `upstreamTag`: canonical Docker Hub library repository and human
  tag.
- `mirrorRepo` / `mirrorTag`: target path under
  `ghcr.io/qwenlm/qwen-code-mirror/<mirrorRepo>:<mirrorTag>`.
- `digest`: immutable `sha256:<64-hex>` OCI index/manifest digest.
- `consumers`: repository paths that pin this digest (checked by
  `scripts/tests/ci-base-images.test.js` to prevent silent drift).

### 2. Digest-Preserving Sync Helper & Workflow

- `.github/scripts/sync-ci-base-images.mjs` (dependency-free ESM) checks
  whether `ghcr.io/qwenlm/qwen-code-mirror/<mirrorRepo>:<mirrorTag>` already
  serves the exact raw manifest bytes whose SHA-256 equals `digest`. Matching
  entries are skipped as no-ops.
- Missing or stale entries are copied with
  `skopeo copy --all --preserve-digests --retry-times 2` across ordered
  upstream sources (`mirror.gcr.io` → `public.ecr.aws` → `docker.io`).
  `--all --preserve-digests` copies multi-arch indexes unmodified and fails
  loudly rather than silently mutating a digest.
- After copying, the script inspects both the tagged and canonical
  `repo@digest` references in GHCR and verifies the SHA-256 matches `digest`.
- `.github/workflows/sync-ci-base-images.yml` runs on `ubuntu-latest` for
  `QwenLM/qwen-code` only, triggered on `main` pushes touching the manifest,
  helper, or workflow, or via `workflow_dispatch` (with
  optional `image` and `dry_run` inputs).

### 3. Canonical Digest Pulls with GHCR-First Fallback

In `.github/workflows/audio-capture-prebuilds.yml`:

- All candidate references drop the `:22.22.3-bookworm` tag suffix and use pure
  canonical `repo@sha256:...` refs so `docker image inspect`, `docker pull`, and
  `docker run` behave identically across both `overlay2` and containerd image
  stores.
- GitHub-hosted runners try
  `ghcr.io/qwenlm/qwen-code-mirror/node@sha256:...` first, falling back to
  `mirror.gcr.io` → `public.ecr.aws` → Docker Hub. This makes Phase 1 safe even
  before the first sync completes.
- Self-hosted runners keep `node@sha256:...` first (so host-level Docker
  registry mirrors remain on the hot path), then fall back to GHCR →
  `public.ecr.aws` → `mirror.gcr.io`.

## Two-Phase Rollout Plan

### Phase 1 (this change — zero-outage foundation)

1. Land `.github/ci-base-images.json`, `.github/scripts/sync-ci-base-images.mjs`,
   `.github/workflows/sync-ci-base-images.yml`, contract tests, and the
   GHCR-first canonical fallback in `.github/workflows/audio-capture-prebuilds.yml`.
2. After merge to `main`, the `Sync CI Base Images to GHCR` workflow seeds
   `ghcr.io/qwenlm/qwen-code-mirror/node` and
   `ghcr.io/qwenlm/qwen-code-mirror/fedora`.
3. Confirm both GHCR packages are set to **Public** in GitHub org/package
   settings (first-time GHCR packages may default to private depending on org
   policy) and verify anonymous `docker manifest inspect` succeeds on each
   mirrored digest.

### Phase 2 (follow-up PR — non-fallback consumers)

After verifying anonymous GHCR pulls, remove the weekly sync and keep manual dispatch for repairs.

1. Switch `.github/workflows/qwen-code-pr-review.yml` fork container image,
   issue follow-up container, both `Dockerfile` stages, and the desktop Fedora
   build and RPM verification images to `ghcr.io/qwenlm/qwen-code-mirror/<repo>@<digest>`.
2. Evaluate mainland ECS latency to `ghcr.io` before deciding whether
   ECS-only lanes (`pnpm-store.yml`, `verify-maven-repo.yml`, `qwen-triage.yml`)
   should migrate or remain on `node:22-bookworm` via local host mirrors.

## Risks and Constraints

- **Private-by-default GHCR package**: Until package visibility is confirmed
  Public, `audio-capture-prebuilds.yml` safely falls back to `mirror.gcr.io`,
  and Phase 2 must wait until anonymous pulls succeed.
- **Manifest bump discipline**: Upgrading a pinned image version requires
  updating `.github/ci-base-images.json` (and letting the sync workflow run on
  `main`) before switching non-fallback consumers to a new digest.

## Validation Plan

- `scripts/tests/ci-base-images.test.js`: validates manifest schema, consumer
  digest alignment, workflow security contracts, idempotent up-to-date skip,
  upstream mirror fallback, `--all --preserve-digests` invocation, post-copy
  digest mismatch rejection, and dry-run read-only behavior.
- `scripts/tests/downstream-release-runners.test.js`: exercises the verbatim
  `Build Linux prebuild` bash script across hosted GHCR-first, GHCR-fallback,
  self-hosted Hub-first, warm cache reuse, retry, timeout failover, and wedged
  daemon fast-fail paths.
- `scripts/tests/action-pins.test.js` and `scripts/tests/workflow-size.test.js`:
  confirm all actions remain commit-pinned and `.size-baseline` tracks the new
  workflow.
