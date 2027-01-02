# Worktree storage preview (C1)

[English](worktree-preview-c1.md) | [简体中文](worktree-preview-c1.zh-CN.md)

## Gap and boundary

The daemon inventory measures logical artifact bytes globally; cleanup dry-run aggregates whole stale agent checkouts. Neither explains one checkout. Keep both APIs and deletion policies unchanged. No SDK, UI, scheduler, cache or deletion.

## Proposal

`GET /workspaces/:workspace/git/worktrees/storage-preview?name=…` inspects one direct child of the selected trusted runtime’s contained Git worktree root. Use the workspace Git routes’ generation guard, environment, registration and live protections. Count matching active, archived and removed sidecars separately from disk presence. Never use a sidecar as a filesystem target. Missing directories, unregistered directories and unavailable evidence are not clean checkouts.

Reuse `daemon-storage-inventory.ts` traversal and artifact names. Limit the query to 100,000 entries, depth 8 and a cooperative 3 s deadline; in-flight I/O and Git probes are bounded by their timeouts, and the disk walk and streamed index scan stop on disconnect. For complete scans report file usage capped by reported allocation, skipping symlinks and multiply linked files; when allocation is unavailable for a non-empty file (zero blocks), use its logical size as an upper-bound estimate instead of zero. Withhold estimates on errors, nested repositories, cross-device traversal or incomplete evidence. Only show `reviewBytes` for unblocked clean checkouts, limited to `node_modules` and `dist`. This is not a deletion recommendation or guaranteed free space: snapshots, compression, concurrent changes and retention policy are outside the observation.

`history` counts only the selected workspace’s records. Another registered workspace under the repository blocks the estimate without exposing sibling paths. A tracked artifact suppresses the entire estimate. `bytes` and `reviewBytes` use `null` for unavailable evidence, not zero. `directory` distinguishes `present`, `missing` and `unknown`; `dirty` is nullable. These are observations, not retention eligibility.

Resolve the root relative to the selected workspace, not its enclosing Git repository. Accept a canonical default prefix only inside that workspace, never a linked leaf or custom symlink prefix. Reject invalid settings with `400 invalid_worktree_root`. Compare Windows Git separators without folding case or treating POSIX backslashes as separators.

When the configured root and the default root resolve to the same directory, match both spellings against history and require a single matching Git registration. Count streamed Git index entries against the scan budget. A gitlink at, above or below an artifact directory suppresses the estimate because the parent repository cannot report the files inside that submodule.

Every observation includes `reasons`. `active-binding` and `shared` describe history; `reused-path` requires a directory at a previously removed path. `in-use`, `registered-workspace`, `shared-root`, `locked` (including temporary locks), `dirty`, `operation-in-progress`, `nested-repository` (including a retained admin `modules` path), `tracked-artifacts` and `unknown` also suppress the estimate. Hidden index bits (assume-unchanged or skip-worktree) and unreadable index output make the checkout unknown. History comparison follows platform path identity (case folding on Windows/macOS, Unicode composition normalization only on macOS) without using sidecar paths as filesystem targets. Missing directories return history reasons only. An empty list is not permission to remove anything. Detached commit reachability and force-removal decisions belong to removal checks, not checkout artifact measurement.

## Acceptance and open questions

Test real linked checkouts in disposable repositories, history without disk, dirty, shared and live protection, unknowns, budget exhaustion, invalid names and workspace isolation. Ordinary lists must not trigger measurement. No open rollout decisions; broader storage scans are separate work.
