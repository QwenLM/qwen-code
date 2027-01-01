# Drain an unfinished external Workspace provision

[English](2026-11-30-managed-external-first-provision-drain.md) | [简体中文](2026-11-30-managed-external-first-provision-drain.zh-CN.md)

## Problem

An external Workspace provider can accept a worker provision before the Broker
persists its attested lease. Session DELETE and fenced storage retirement then
repeatedly fail with `workspace_close_identity_unverified` because drain
requires the original lease.

## Recovery

Drain may resume a registered external Workspace binding in `PROVISIONING`
with a saved seed, no lease, and no previous attestation. The Session drain fence
authorizes recovery of that Session's binding. For a shared binding, the
matching storage retirement fence is required. The Broker claims the existing
binding and uses the existing bounded provisioning path with the saved
`provisionRequestId` and handle. The provider validates the current storage
registration. The Broker persists a missing handle under the claim before
sending the provision request.

An independent worker attestation must match the original scope, storage,
provision request, incarnation and lease. The Broker persists it directly in
`DRAINING` under its claim. The usual drain verifies the saved identity,
commits the worker's stop receipt, and releases the binding. A failed provision
or attestation leaves the binding in `PROVISIONING` for a later attempt.
A different Broker with a live claim keeps ownership until it releases the
claim or the lease expires. Ephemeral storage and previously blocked bindings
continue to require their existing recovery procedures.

## Validation

Exercise the Session and storage retirement paths against MySQL. With a live
warm claim, DELETE waits and sends no provider request. Once it can claim the
binding, exactly the original seed is provisioned, independently attested and
stopped. The stop receipt matches the released binding and another Session can
still acquire a Runtime in the Workspace. A Session drain does not provision
or stop a shared worker. A failed attestation during storage retirement leaves
the same handle and seed, with no lease or receipt, and a later retry can drain it.
