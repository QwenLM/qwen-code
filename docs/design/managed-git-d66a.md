# D66a: Linux cross-process cutoff

[English](managed-git-d66a.md) | [简体中文](managed-git-d66a.zh-CN.md)

## Gap and scope

D62 observes a child; D63 freezes a socketpair in one process. Neither demonstrates cutoff while a stopped application holds a live endpoint. Only `packages/managed-agent-server/host-supervisor` changes at runtime. No external targets, network listener, distribution integration or production authorization.

## Design

Expose the process pidfd and cutoff gate/watcher as local Rust libraries. The supervision binary owns the gate, control pair and peer. It passes one admitted endpoint as stdin to a fixed self-exec child with an empty environment. After a byte exchange the child stops itself. Before and after cutoff, require a kernel stop report, unchanged socket identity and a non-ready pidfd whose fdinfo identifies the child. Use the watcher's freeze timestamps, not join time: EOF must finish freezing before the 2 s deadline, and silent expiry must not start freezing early. Only then resume and check the inherited endpoint. Reap on success or kill and reap on failure.

## Acceptance and limits

Run all three crates offline with `cargo test --frozen` and `cargo run --frozen`. Cover control EOF, control write shutdown, silent expiry and data write shutdown with working reverse traffic. Require frozen state, denied regrant and admission, EOF and broken pipe on drained endpoints, then pidfd exit and successful wait. Missing evidence fails the run. Neither half-close nor one exit proves an empty execution domain: always report `domain=unconfirmed`. Queued bytes, hard deadlines and independent domain proof remain open.
