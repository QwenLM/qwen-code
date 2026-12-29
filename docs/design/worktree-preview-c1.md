# Worktree storage preview (C1)

[English](worktree-preview-c1.md) | [简体中文](worktree-preview-c1.zh-CN.md)

## Gap and boundary

The daemon inventory measures logical artifact bytes globally; cleanup dry-run aggregates whole stale agent checkouts. Neither explains one checkout. Keep both APIs and deletion policies unchanged. No SDK, UI, scheduler, cache or deletion.

## Proposal

`GET /workspaces/:workspace/git/worktrees/storage-preview?name=…` inspects one direct child of the selected trusted runtime’s contained Git worktree root. Use the workspace Git routes’ generation guard, environment, registration and live protections. Count matching active, archived and removed sidecars separately from disk presence. Never use a sidecar as a filesystem target. Missing directories, unregistered directories and unavailable evidence are not clean checkouts.

Reuse `daemon-storage-inventory.ts` traversal and artifact names. Limit the query to 100,000 entries, depth 8 and a cooperative 3 s deadline plus in-flight I/O and Git timeouts; stop on disconnect. For complete scans report file usage capped by allocation, skipping symlinks and multiply linked files. Withhold estimates on errors, nested repositories, cross-device traversal or incomplete evidence. Only show `reviewBytes` for unblocked clean checkouts, limited to `node_modules` and `dist`. This is not a deletion recommendation or guaranteed free space: snapshots, compression, concurrent changes and retention policy are outside the observation.

`history` counts only the selected workspace’s records. Another registered workspace under the repository blocks the estimate without exposing sibling paths. A tracked artifact suppresses the entire estimate. `bytes` and `reviewBytes` use `null` for unavailable evidence, not zero. `directory` distinguishes `present`, `missing` and `unknown`; `dirty` is nullable. These are observations, not retention eligibility.

## Acceptance and open questions

Test real linked checkouts in disposable repositories, history without disk, dirty, shared and live protection, unknowns, budget exhaustion, invalid names and workspace isolation. Ordinary lists must not trigger measurement. No open rollout decisions; broader storage scans are separate work.
