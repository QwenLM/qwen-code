# Personal worker resources in workspace creation

[English](personal-worker-resources.md) | [简体中文](personal-worker-resources.zh-CN.md)

## Problem and scope

Node names, platforms, status and roots alone cannot distinguish suitable build hosts. Add advisory snapshots in the remote workspace picker, not scheduling, monitoring history or new permissions.

## Design

- `packages/cli/src/worker`: send optional `resources` (arch, cpuCount, cpuPercent, totalMemoryBytes, availableMemoryBytes, singleRootFreeBytes) with existing poll and stream presence messages. Use CPU time deltas; omit unknowns. Measure free space on the authorized filesystem, returning `diskFreeBytes` with directory list and probe. Failures must not break work.
- `packages/worker-gateway/src`: whitelist finite bounded values, keep only the latest node snapshot in memory, timestamp receipt as `resources.sampledAt` (ISO). No schema migration. Old workers may omit everything.
- `packages/web-shell/client/components/managed/compute-nodes`: show friendly platforms, static specifications and fresh usage. Hide dynamic values offline or after 90 seconds. Directory-specific space supersedes root estimates; no estimate across multiple roots. Warn without disabling selection. These are host observations, not guarantees of allocation.

## Boundaries

- `sampledAt` is gateway receipt time. The browser tolerates up to 60 seconds of skew ahead of its own clock, so a lagging browser clock does not hide live snapshots.
- The CLI samples cache for 10 seconds against the wall clock, so a host resume resamples instead of resending pre-suspend values.
- When a directory measurement expires, the picker falls back to a single-root estimate labeled as the root, even if that subdirectory sits on another mount. Hiding the value would be the alternative.
- The compute-node management card does not consume these snapshots; that remains out of scope.

## Acceptance

Exercise both transports, legacy and malformed input, stale/offline rendering, low resources and path changes. Check desktop and mobile layouts. No open decisions.
