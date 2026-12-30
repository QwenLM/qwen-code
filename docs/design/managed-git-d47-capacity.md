# D47: Clone creation-root capacity

[English](managed-git-d47-capacity.md) | [简体中文](managed-git-d47-capacity.zh-CN.md)

## Problem and scope

`LinuxGitCloneSupervisor.available()` checks identity, total and usable space, but a path and its self-reported file-system size do not prove that the root is the root of a fixed partition. Add only `LinuxExt4CloneCapacity` in server config and its verification test. No default bean, D45 egress, D48 wiring, SQL or worker changes. Disabled until separately qualified.

## Deployment contract

One owner, one tenant, one dedicated thick fixed GPT partition on a direct PCI-backed Linux `sd` disk, ext4 with internal journal, mounted whole in a private namespace. Keep other creation paths out and state, logs and DB elsewhere. A trusted launcher must verify these properties offline, including actual PARTUUID and filesystem UUID against protected inventory, and supply a fresh boot, namespace, mount ID, device number, disk sequence and exact sector count bound to that inventory. Never learn expectations from the first request. Trusted procfs, sysfs and current root-managed udev links are prerequisites; links correlate devices, not independent superblock authentication. If unavailable or unverifiable, do not register. No mount propagation, raw device access, privileged writers, online replacement or resize. Drain and prove all writers stopped before changes; re-attest after restart.

The runtime additionally requires a canonical root owned by the service UID with mode 0700 and a service that does not run as root, every ancestor owned by root and neither group- nor other-writable on another device, and a capacity mount that is private (no `shared`, `master` or `unbindable` tag). Its source spelling is not compared, so `by-uuid` and `by-partuuid` mounts are accepted; identity comes from the device number. The service must be able to read the disk's `diskseq` attribute in sysfs, available since upstream Linux 5.15 or through a distribution backport. USB-attached disks are rejected.

## Decision and lifecycle

`CloneCapacity.hardLimit` compares the requested path and budget with immutable expectations on startup and each existing grant check, including cancellation polling and transactional publication. Check canonical private service root (inode 2), protected ancestors, unique private rw ext4 mount without aliases or descendants, matching block nodes and sysfs partition. Compare live 512-byte sectors to both inventory and integer budget divided by 512. Bound reads, concurrency and wait; deny missing, malformed, late or changed evidence without caching, and warn at most once a minute per denial cause (configuration mismatch, skipped check, identity mismatch, late evidence, probe failure) so an operator can separate drift from an outage. Keep independent supervisor, actor and route checks.

A denial is also consumed by the cancellation predicate of a running clone, so sustained saturation or a hung probe aborts that clone rather than only refusing new work.

The partition enforces aggregate allocation between samples, not job quotas, availability, logical length, network bytes or tmpfs. Polling cannot defeat privileged swaps. Published trees and failed attempts still consume capacity. ENOSPC or inode exhaustion may block even status/cancel. No automatic cleanup, retry without stop evidence, or inference of exit from revocation.

## Acceptance and remaining work

Simulated tests must distinguish startup refusal, live drift, read failure, timeout and sector boundaries. When all four probes remain blocked after their callers time out, further checks must fail without starting another probe until a slot is released. Separately require isolated Linux, real partition, supervisor, synthetic TLS and MySQL 8.4: publish a small clone, exhaust blocks concurrently and inodes separately, verify no over-limit success, external state writable and no publication after revocation. Reconcile leftovers manually after stop and reference checks. Deployment attestation delivery and real acceptance remain open.
