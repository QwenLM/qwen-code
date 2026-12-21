# E2E: build once, unpack on every leg

[English](e2e-build-once.md) | [简体中文](e2e-build-once.zh-CN.md)

Design note for the `build` job in `.github/workflows/e2e.yml`: one job
builds and bundles the commit, and the eleven test legs download the
result instead of each rebuilding it.

## Context

Every leg of the E2E workflow — six Linux shards on the shared ECS pool, two
macOS shards, the OpenTUI interactive leg and two nightly isolated legs — ran
`npm ci`, `npm run build` and `npm run bundle` on its own runner before
touching a test. On a hosted VM that is 4–8 minutes; on a busy pool host the
build step alone took 10–17 minutes (run 33718808438: 10–17 minutes of build
before 12–39 minutes of tests). The six pool shards therefore spent more of the
shared hosts rebuilding one commit than testing it, and E2E was 11% of the
pool's slot-minutes over a 21-hour sample. Each push to `main` starts a fresh
run, so this repeats many times a day.

## Decision

- A `build` job installs (with `QWEN_SKIP_PREPARE=1`), builds, bundles, and
  packs the outputs with `.github/scripts/e2e-build-pack.sh`: the bundle
  (`dist/`), every workspace `dist/` under the roots that root
  `package.json`'s `workspaces` declares (node_modules pruned, a matched
  `dist/` not descended again), and an `e2e-build.sha` stamp of the commit.
  The script fails closed — with an `::error::` line — when the bundle is
  missing or when the scan finds no workspace `dist/` at all, the same
  under-pack contract as release.yml's Pack Build Outputs. The archive is one
  gzip tarball uploaded as the `e2e-build` artifact with one day of
  retention.
- Every leg gains `needs: [build]`, keeps its own `npm ci` (node_modules,
  native modules, and the `generate` step that `prepare` still runs), and
  replaces its build and bundle steps with a download plus
  `.github/scripts/e2e-build-unpack.sh`, which refuses — before extracting
  anything — an archive stamped with a different commit or one that holds no
  `dist/cli.js`, and checks after extraction that the bundle is in place.
- The docker sandbox image is unchanged: it builds inside Docker from the
  checkout under the per-host locks, so it is not part of the archive.
- The build job carries the same fork gate as the legs, so a skipped build
  skips them for the same reason instead of failing them on a missing
  artifact.

## Why the build left the hosted runner

The build was hosted-pinned because it is platform-independent JavaScript —
the platform-specific parts are native modules that each leg's own `npm ci`
installs. A hosted VM built it in about four minutes with no pool contention,
and the ECS legs then paid a download rather than a build. Building on the
pool was expected to put the one job the whole run waits on behind the same
queue that made the legs slow.

That premise inverted on 2026-10-28. Hosted ubuntu allocations for this
repository degraded across one day from a 47-minute wait (run created 02:19
UTC, build started 03:06) to 2 hours 16 minutes (build started 04:56) to 2
hours 52 minutes (run created 05:26 UTC, build started 08:18), while the
self-hosted pool — several hundred runners, mostly idle — went unused. Every
leg waits on `build`, and `build` sat on hosted ubuntu, so each push to `main`
accumulated a queued run and the backlog could not drain. The build now shares
the legs' pool-first routing (the ecs-qwen pool, falling back to hosted ubuntu
only when the pool is disabled) and carries the pool's self-hosted contract:
the workspace-ownership heal before checkout, the pre-installed Node preflight,
the persistent npm cache, and the disk-floor gate. On a probe run of the change
(40935790797), the build scheduled onto the pool 4 seconds after creation and
finished in 6m02s.

The OpenTUI interactive leg (`e2e-interactive-opentui`) now also shares the
same pool-first `ecs-qwen` routing and self-hosted contract as `build` and
`e2e-test-linux` (falling back to `ubuntu-latest` only when the pool is
disabled); only macOS and nightly hosted-only legs still depend on hosted
runners.

## Measured locally

- The archive from a build of `a8248eaed3` is 85 MB gzip-compressed, 14,408
  files; packing takes 16 s.
- A clean worktree at the same commit, installed with `QWEN_SKIP_PREPARE=1`
  (no `dist/` anywhere), unpacks it and runs the no-AK integration gate from
  the restored bundle. The unpack step refuses an archive whose stamp does not
  match `GITHUB_SHA` and extracts nothing.
- `.github/scripts/e2e-build.test.mjs` covers the pack and unpack contracts
  (workspace dist/ selection, node_modules pruning, mode preservation, stamp
  check) and runs in the CI helper-test step.

## Alternatives considered

- **Uploading the directories with `upload-artifact` directly.** The artifact
  store does not keep file modes and would upload 14k objects per run; a
  tarball is one object and keeps modes.
- **A host-shared build cache on the pool.** Rejected earlier (#10129) for the
  shared mutable state it introduces between concurrent jobs on one host.
- **Only wiring the six Linux shards.** The macOS, OpenTUI and nightly legs
  build the same JavaScript, so they consume the same archive; leaving them
  out would keep three more builds per run for no gain in signal.

## Follow-ups

- Trim the archive to the workspace `dist/` trees the tests actually resolve
  if download time on the pool turns out to matter.
- Cancel superseded runs on `main` once the queue is enabled, so a burst of
  merges builds and tests only the newest commit.
