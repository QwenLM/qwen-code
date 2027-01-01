# Immutable extension store snapshots

[English](immutable-extension-store.md) | [简体中文](immutable-extension-store.zh-CN.md)

## Problem and scope

A host can publish the same extension generation to many readers. Normal startup may acquire locks, repair projections or write leases. These operations require writable storage. A read-only mount alone can therefore prevent startup. The host owns the filesystem boundary and the lifecycle of the generation. This option does not sandbox extension code.

## Publication and startup

Install and reconcile in a separate writable directory. Stop writers, then publish the store, artifacts and activation data together. Keep paths stable. Launch readers with `QWEN_CODE_IMMUTABLE_EXTENSION_STORE=1`. A store shared with a live writer is unsupported because readers skip writer coordination. The CLI and Serve must ignore this flag in settings and dotenv files, including home files. Otherwise an ordinary writable deployment could lose coordination.

Readers accept an empty store or an initialized snapshot. They reject pending transactions, required repairs and store mutations. Existing declarations can be toggled in trusted writable workspaces. Reject a mixed batch requiring a store write before changing any declaration. Use a private writable `QWEN_RUNTIME_DIR` for Agent Plugin data. Settings inside the snapshot remain read-only.

## Rollout and verification

Publish a separate generation for upgrades and restart readers. Retain the old mount until its last reader exits. Roll back by starting readers on the previous snapshot. Leave the flag unset for writable installations.

Verify CLI and Serve startup against a read-only snapshot, compare files before and after, and check that updates fail. Verify that home dotenv files cannot enable this mode and that an explicit host value survives. See the [test plan](../../.qwen/e2e-tests/immutable-extension-store.md).
