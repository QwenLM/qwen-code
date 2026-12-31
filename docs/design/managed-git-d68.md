# D68: Read-only Linux execution domain observation

[English](managed-git-d68.md) | [简体中文](managed-git-d68.zh-CN.md)

## Gap and scope

A single-child reaping prototype (D66a) confirms only that child's exit; a nested writer may survive. D68 is an independent Rust 2024 library under `packages/managed-agent-server/host-supervisor/domain`, not a launcher, CLI, release component or authorization source. No parent slice, CI job or release wiring changes.

## Trust and observation

The trusted owner must pin a dedicated cgroup v2 subtree for one role and generation and supply its already open, read-only `cgroup.events` file with an exclusive cursor. Provenance is a prerequisite, not inferred from file contents. No path, PID, pidfd or command input. A single-process exit is a separate fact and is not observed here.

Rewind on every sample and read at most 4097 bytes. The extra byte detects oversized snapshots even when the first 4096 bytes form a complete record set. Reject I/O errors, snapshots over 4096 bytes, invalid or incomplete records and duplicate keys. Both `populated` and `frozen` must be present and each must be exactly `0` or `1`. Additional keys must match `[a-z_]+` and their values must consist of ASCII decimal digits and fit in a `u64`.

`populated 1` means live processes somewhere in the subtree; `populated 0` is only an empty snapshot. Neither proves continuous membership, prevention of migration or refill, or cutoff of copies of file descriptors outside the domain. `frozen` is not a seal. Sealing and external FD status stay unknown and domain exit stays unconfirmed. No `EXITED` or `CUT_OFF` issuance, even after repeated zeros.

## Acceptance and open work

Run `cargo test --frozen` offline in an isolated non-root Linux container with `/bin/cat` and `/bin/true`. Non-Linux builds fail explicitly rather than passing zero tests. Use synthetic files for both values, refill, malformed records, invalid UTF-8, size boundaries and failed reads. Reap a fixed test child while a separate live holder process keeps a socket copy usable and transfers data. This does not test real delegation. Future work needs an independent witness for identity and continuous confinement, prevention of re-entry and separate FD cutoff verification on a dedicated Linux deployment.
