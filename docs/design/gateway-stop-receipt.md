# Recover a confirmed external file drain

[English](gateway-stop-receipt.md) | [简体中文](gateway-stop-receipt.zh-CN.md)

## Scope and contract

A gateway can fence a drained lease before the broker saves its receipt. STOPPED and GONE are ambiguous. Persist only the bounded, validated file drain response in the same SQLite transaction as the RUNNING to STOPPED change. Keep raw lease credentials and the original request out of the receipt. Replace the receipt on lease replacement. Existing leases have no proof.

## Recovery

Only after the original file stop attestation is fenced, query the same pinned origin using a dedicated read-only POST with the original credentials, epoch, incarnation and storage revision. Never proxy the query to a worker. Require an active node, unchanged registration and matching receipt. Never reopen attestation or execution. Validate the exact response again in Java; do not weaken normal stop or redirects. Abort on mismatch, missing evidence or failure. This does not cover loss before gateway persistence, remote Shell retirement or replacing a node.

## Verification

Restart with the same SQLite store. Confirm no duplicate call, unchanged proof, rejection of ordinary access, missing or mismatched identity and old stops without evidence. Validate Java fences and invalid responses independently. Test under a disposable instance only.
