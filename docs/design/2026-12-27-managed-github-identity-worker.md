# Local Managed GitHub repository identity worker

[English](2026-12-27-managed-github-identity-worker.md) | [简体中文](2026-12-27-managed-github-identity-worker.zh-CN.md)

## Purpose and scope

The repository selected in a workspace can change even when its path stays the same. A future PR list cache needs to detect a local remote change without contacting GitHub. Starting the entire CLI just for Git resolution is expensive. This increment adds an internal local workspace operation only. It does not invoke the probe on existing list reads, advertise a cache to Web Shell, or change CI, Session, SSH or Channel behavior.

## Protocol and lifetime

The bundled CLI advertises `workspaceGitHubListIdentity: 1` alongside the existing GitHub capability. Java accepts `listIdentity` only on the workspace-reader path for `LOCAL` storage. Keep existing workspace checks before and after execution. The new operation shares the existing execution limit. After checking capability, resolve the sibling `managed-workspace-github-identity.mjs` beside the real CLI path; refuse missing or symbolic-link entries. Include the file in npm and standalone distributions.

Use one Node process per probe, 65,536 bytes per direction and a 5 s process deadline separate from capability discovery. The local workspace request carries directory anchors and `github: {protocolVersion: 1, operation: 'listIdentity'}` without credentials. Inherit only `PATH`, `HOME` and `SystemRoot`: Git must apply the same global `url.*.insteadOf` rules as the workspace-token list. Do not forward GitHub token variables. On timeout terminate descendants and allow up to 250 ms for the parent to reap them before forcing exit.

Share directory and Git resolution with the existing worker. Require an unambiguous `github.com` target. Recheck the root, directory identities and selected remote. On success return `result.github` with `protocolVersion: 1`, `kind: ok` and an opaque 64-character lowercase hexadecimal `key`. Reject malformed requests and responses. Never fall back to a remote query. The key is a local observation, not proof of repository visibility, immutable remote ID, authorization or absence of intervening changes.

## Acceptance and follow-up

Verify repeatability offline, remote changes, global URL rewrites, ambiguous remotes, wrong root identity, missing capability or helper, malformed output, timeout cleanup and release archives. Retain ordinary list behavior. Before cache integration measure end-to-end latency, include independent reader and credential version checks, and verify remote identity and visibility at publication. Do not infer Web Shell latency from subprocess benchmarks.
