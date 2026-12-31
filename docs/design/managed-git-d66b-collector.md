# D66b: Linux LOCAL Clone inventory collector

[English](managed-git-d66b-collector.md) | [简体中文](managed-git-d66b-collector.zh-CN.md)

## Boundary

[D65](managed-git-d65-inventory.md) compares supplied scans. The standalone, unpublished `packages/managed-agent-server/host-supervisor/inventory` Rust library accepts only an already trusted exclusive tenant directory handle; the caller establishes trust and exclusivity, while the library verifies structure and identity only. No path CLI, shared build, deployment, Java wiring or Clone enablement.

## Observation

On 64-bit GNU Linux (arm64/x86-64), reopen `.` for independent offsets each pass. Use `openat2` beneath the descriptor without symlinks or mount crossings, `getdents64` through EOF (skip only dot and dot-dot), and `statx` for device, inode, mount ID, link count, birth and change times. Call `getdents64` through the raw syscall, which removes the crate's own glibc 2.30 dependency; a linked artifact still carries its toolchain and std floor. Enumeration work grows with direct entries and the future adapter owns the overall deadline. Require stable parent, child and marker stamps and recheck name bindings. Include hidden roots, reject duplicate names or identities and more than 1024 roots. Enumerate each child for the fixed marker and temporary leftovers, without auditing workspace contents recursively. Require a single-link regular marker and exact 1–4096 UTF-8 bytes through EOF; never normalize JSON.

## Acceptance and handoff

Return two equal scans or an error, never substitute empty evidence. Test synthetic empty and populated trees, invalid entries, non-regular markers, non-UTF-8 names, links, read failures, size boundaries and changes as an unprivileged user in a restricted offline container; this host exercises arm64, a reviewer reproduced the logic on x86-64/glibc 2.28, and this suite does not run x86-64. Unsupported kernel evidence fails closed. A future authenticated adapter must bind host and absolute root independently, map device and inode to unsigned decimal strings, birth time to the canonical epoch `Instant.toString()`, root to its canonical absolute path and host to D65's 64-hex HMAC-SHA-256, then supply independent registrations for exact v2 comparison. Stamps come from a coarse change-time clock; on the tested tmpfs an mmap write changed bytes without changing ctime, and same-tick updates cannot be excluded (filesystems that refresh times on write faults differ). Two equal scans compare every parent, child and marker stamp plus the marker bytes, but they still only sample: writer exclusion must come from an external freeze. Equality cannot exclude intervening writes or surviving writable handles, prove freeze, or replace D52 or continuous monitoring.
