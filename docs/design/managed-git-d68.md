# D68: Read-only Linux execution domain observation

[English](managed-git-d68.md) | [简体中文](managed-git-d68.zh-CN.md)

## Gap and scope

D66a (`2090f0e35d6`) reaps one child. A nested writer may survive. D68 is an independent Rust 2024 library under `packages/managed-agent-server/host-supervisor/domain`, not a launcher, CLI, release component or authorization source. No parent slice changes.

## Trust and observation

The trusted owner must pin a dedicated cgroup v2 subtree for one role and generation and supply its already open, read-only `cgroup.events` file with an exclusive cursor. Provenance is a prerequisite, not inferred from file contents. No path, PID or command input. Rewind on every sample; reject I/O errors, invalid or incomplete records, duplicate keys and snapshots over 4096 bytes. Allow additional numeric fields.

`populated 1` means live processes somewhere in the subtree; `populated 0` is only an empty snapshot. Neither proves continuous membership, prevention of migration or refill, or cutoff of copies of file descriptors outside the domain. `frozen` is not a seal. Sealing and external FD status stay unknown and domain exit stays unconfirmed. No `EXITED` or `CUT_OFF` issuance, even after repeated zeros.

## Acceptance and open work

Run `cargo test --frozen` offline in an isolated non-root Linux container. Use synthetic files for both values, refill, malformed records and failed reads. Reap a fixed test child and show that a retained socket copy still transfers data. This does not test real delegation. Future work needs an independent witness for identity and continuous confinement, prevention of re-entry and separate FD cutoff verification on a dedicated Linux deployment.
