# Personal files worker shutdown

[English](s21-personal-drain.md) | [简体中文](s21-personal-drain.zh-CN.md)

## Problem and scope

Local Managed kills its Personal Worker before stopping the gateway. A completed turn can still hold storage; after restart its original ACK journal is gone. Prevent this on graceful shutdown for idle session-isolated files workers only. A crash or a historical 404 without a receipt remains blocked.

## Design and limits

Before terminating the owned child, request its current storage, lease and runtime IDs over private IPC. The parent alone authenticates to the internal managed-local resource controller. These IDs select candidates, not evidence. The broker checks tenant and lease, then the idle CAS checks the exact external holder, registration, released members and absence of work. Use the existing ACK, attested stop, durable receipt and exact holder release path. Do not close the public session. Timeouts, active work and missing proof cannot authorize release. No change to shared, shell or remote worker lifecycle.

The parent checks the authenticated `/internal/managed-ops/v1/status` response once before draining. Only `X-Qwen-Personal-Files-Drain: 1` enables the POST. A successful response without that declaration preserves legacy shutdown without claiming a stop. A failed status request or a 404 after opt-in remains an error. Neither the declaration nor the HTTP status is a stop receipt.

## Acceptance

Compare direct close with restart after read_file. Require a committed receipt, released binding and successful close after restart. Reject mismatched and active candidates. Check the original waiter regression independently.

## S2.2: cancelled waiters

A released Runtime Session may leave a reusable READY binding while the Worker lives. Normal shutdown closes the runtime, so a surviving RUNNING lease is not reuse. A files-only waiter may drain before or after the holder if it has at least one Runtime Session, all belong to this generation and session and are released without membership or rewind, and there are no tool rows. Recheck before stopping and retiring alongside another holder. Never grant ACK rights or change that holder. Require the original attested stop and committed receipt; neither 404 nor GONE suffices.

Read in A, restart without closing A, close A, finish B, cancel C while waiting, then restart again. Expect A closed, B/C ready, all three bindings released with receipts, no RUNNING leases, members or holder. Test both retirement orders and refusal without proof.
