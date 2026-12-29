# Runner Fleet R10.0 storage governance

[English](runner-storage.md) | [简体中文](runner-storage.zh-CN.md)

## Problem and boundary

R9 reports the state filesystem, not Docker capacity. Docker 26 overlay2/ext4 rejected `size=30G`. A budget is not isolation. Keep the two-script distribution, local policy, existing grant identity and TTL; no scheduler, host changes or live CI.

## Design

- `manager.mjs`: optional local `storage` with `mode` (`soft` or `hard`), positive integer `bytes` per writable layer and optional positive `inodes` (always soft). Omission means observation. Optional `minFreeInodes` complements `minDiskBytes` on Docker root. Only `fleet.mjs` accepts the new options; standalone and SSH managers retain legacy behavior only.
- Report Docker driver and backing filesystem, never infer support from XFS alone. Limit hard mode to overlay2/XFS: pass `--storage-opt size=<bytes>` on every create and require exact StorageOpt readback before start. Capability probe failures reject new starts and replenishment without draining already-running quota-verified slots, and do not latch quota. A storage option refusal or a successful readback with a missing or mismatched size latches `quota` and stops the pool. Other create or inspect errors prevent that slot from starting and follow its normal retry policy. Missing host reserve readings block starts and drain, except that a wholly unreadable hard capability probe does not drain already-running quota-verified slots; once Docker root is readable, a low or missing host reserve still drains even if the capability probe is unavailable. This verifies Docker configuration, not physical enforcement or volumes/logs.
- Observe peaks across live containers via SizeRw and bounded `du --inodes` on local UpperDir. Missing GraphDriver reads null without discarding SizeRw; only an inode budget requires UpperDir. Missing or expired optional samples remain unknown, never host usage. Required soft readings (soft bytes and configured inodes) that are missing or expire past their 15-second validity latch `sampling`, stop replenishment and drain; inspect and restart fleet to clear. On budget breach use the same drain and latch. Host reserve recovers on fresh readings. A runtime single-slot cleanup anomaly keeps its state and retries on that slot without draining siblings; startup and post-shutdown reconciliation must finish clean before the pool starts. Never prune unrelated objects.
- `fleet.mjs` sends optional `resources.storage`; Gateway `runner-fleet.ts` validates and projects only known fields. Web Shell `FleetResources` separates Docker host free space from layer peaks and shows mode, evidence and risk per node.

## Sampling and failure

Keep layer scans off the heartbeat on a per-slot timer with a 10-second cadence, independent of monitoring-loop network stalls. With an inode budget, retry a failed scan after 250 ms. If GNU `du` then reports a vanished child under UpperDir, retry once more after 500 ms. Discard partial counts on failure. Missing required soft measurements (soft bytes or configured inodes) latch `sampling` and drain. Only one layer scan runs per slot at a time; a hung scan cannot be renewed by later ticks. A replacement scan started while the prior sample is valid extends that sample once through the scan; an in-progress first sample stays within its validity window. Expiry after the latest scan start still latches and drains. Missing advisory metrics alone do not block. While running, schedule the next host check within 6.5 seconds of a grant. The 15-second lease allows 3 seconds for the host check, 5 seconds for the report and 0.5 seconds for scheduling delays. Preserve #22954 Job and API observations within 8192 UTF-8 bytes; discard optional job details first, then busy identities if needed.

## Acceptance and open questions

Use command/statfs fixtures for rejection, mismatch, matching configuration, unknowns, pressure, drain and cleanup. Check old reports, stable grants, and narrow/light/dark browser layouts. Real quota exhaustion, probe cost at scale and parallel jobs remain unverified; no claim of physical isolation.
