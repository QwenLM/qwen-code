# Runner Fleet R10.0 storage governance

[English](runner-storage.md) | [简体中文](runner-storage.zh-CN.md)

## Problem and boundary

R9 reports the state filesystem, not Docker capacity. Docker 26 overlay2/ext4 rejected `size=30G`. A budget is not isolation. Keep the two-script distribution, local policy, existing grant identity and TTL; no scheduler, host changes or live CI.

## Design

- `manager.mjs`: optional local `storage` with `mode` (`soft` or `hard`), positive integer `bytes` per writable layer and optional positive `inodes` (always soft). Omission means observation. Optional `minFreeInodes` complements `minDiskBytes` on Docker root. Only `fleet.mjs` accepts the new options; standalone and SSH managers retain legacy behavior only.
- Report Docker driver and backing filesystem, never infer support from XFS alone. Limit hard mode to overlay2/XFS: pass `--storage-opt size=<bytes>` on every create and require exact StorageOpt readback before start. Failure blocks, no fallback. This verifies Docker configuration, not physical enforcement or volumes/logs.
- Observe peaks across live containers via SizeRw and bounded `du --inodes` on local UpperDir. Missing or expired samples are unknown, not host usage. On budget breach stop replenishing and use bounded drain; latch until operator restart to avoid churn. Host reserve recovers on fresh readings. Alert on cleanup failure, never prune unrelated objects.
- `fleet.mjs` sends optional `resources.storage`; Gateway `runner-fleet.ts` validates and projects only known fields. Web Shell `FleetResources` separates Docker host free space from layer peaks and shows mode, evidence and risk per node.

## Sampling and failure

Keep layer scans off the heartbeat. Retry a failed inode scan once for an inode budget; do not trust partial output or infer a cause from exit 1. Missing required soft measurements (soft bytes or configured inodes) latch `sampling` and drain. Missing advisory metrics alone do not block. Bound the host check separately. Preserve #22954 Job and API observations within 8192 UTF-8 bytes; discard optional job details first, then busy identities if needed.

## Acceptance and open questions

Use command/statfs fixtures for rejection, mismatch, matching configuration, unknowns, pressure, drain and cleanup. Check old reports, stable grants, and narrow/light/dark browser layouts. Real quota exhaustion, probe cost at scale and parallel jobs remain unverified; no claim of physical isolation.
