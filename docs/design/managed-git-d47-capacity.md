# D47: Clone creation-root capacity

[English](managed-git-d47-capacity.md) | [简体中文](managed-git-d47-capacity.zh-CN.md)

## Problem and scope

`LinuxGitCloneSupervisor.available()` checks identity, total and usable space. A small filesystem can still sit on a large device. Add only `LinuxExt4CloneCapacity` in server config and its verification test. No default bean, D45 egress, D48 wiring, SQL or worker changes. Disabled until separately qualified.

## Deployment contract

One owner, one tenant, one dedicated thick fixed GPT partition on a direct PCI-backed Linux `sd` disk, ext4 with internal journal, mounted whole in a private namespace. Keep other creation paths out and state, logs and DB elsewhere. A trusted launcher must verify these properties offline, including actual PARTUUID and filesystem UUID against protected inventory, and supply a fresh boot, namespace, mount ID, device number, disk sequence and exact sector count bound to that inventory. Never learn expectations from the first request. Trusted procfs, sysfs and current root-managed udev links are prerequisites; links correlate devices, not independent superblock authentication. If unavailable or unverifiable, do not register. No mount propagation, raw device access, privileged writers, online replacement or resize. Drain and prove all writers stopped before changes; re-attest after restart.

## Decision and lifecycle

`CloneCapacity.hardLimit` compares the requested path and budget with immutable expectations on startup and each existing grant check, including cancellation polling and transactional publication. Check canonical private service root (inode 2), protected ancestors, unique private rw ext4 mount without aliases or descendants, matching block nodes and sysfs partition. Compare live 512-byte sectors to both inventory and integer budget divided by 512. Bound reads, concurrency and wait; deny missing, malformed, late or changed evidence without caching. Keep independent supervisor, actor and route checks.

The partition enforces aggregate allocation between samples, not job quotas, availability, logical length, network bytes or tmpfs. Polling cannot defeat privileged swaps. Published trees and failed attempts still consume capacity. ENOSPC or inode exhaustion may block even status/cancel. No automatic cleanup, retry without stop evidence, or inference of exit from revocation.

## Acceptance and remaining work

Simulated tests must distinguish startup refusal, live drift, read failure, timeout and sector boundaries. Separately require isolated Linux, real partition, supervisor, synthetic TLS and MySQL 8.4: publish a small clone, exhaust blocks concurrently and inodes separately, verify no over-limit success, external state writable and no publication after revocation. Reconcile leftovers manually after stop and reference checks. Deployment attestation delivery and real acceptance remain open.
