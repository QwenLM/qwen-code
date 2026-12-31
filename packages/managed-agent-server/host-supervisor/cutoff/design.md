# D63: Synthetic stream cutoff

[English](design.md) | [简体中文](design.zh-CN.md)

## Gap and decision

D59 needed the application loop to close streams. This standalone Linux Rust experiment leaves that loop idle. No D62, Java, release or default build integration. Clone stays disabled.

## Ownership and loss

`src/main.rs` uses only standard-library Unix socketpairs. A dedicated thread waits for a single `G` on a private control pair. One monotonic deadline covers startup and operation. EOF (including control write shutdown), unexpected input, read failure or silence seals this generation. No renewal. A mutex serializes grant, one synthetic admission and irreversible freeze; check time again before handing out endpoints. This is not atomic with kernel events or scheduling.

The gate retains a duplicate of each data endpoint. Closing duplicates alone is insufficient: call `shutdown(Both)` on both, even if one fails, and report failure. The fixture keeps its handles alive without pumping data during loss. No addresses, listeners, forwarding or external input.

## Acceptance and limits

See [E2E](E2E.md). Require live traffic first, then EOF and failed writes on both idle endpoints, refusal of new admission and late grants. Data half-close alone must preserve reverse traffic.

This is same-process cooperation, not host enforcement. It does not cover buffered bytes, alternative paths, supervisor stalls, process restart or a hard cutoff bound. D55 (`95bcaae5225`) still needs independent ownership, policy and process witnesses. No D54 `ADMITTED`, `CUT_OFF`, `EXITED`, `hostStopped()` or SQL drain evidence. How to enforce expiry outside this process remains open.
