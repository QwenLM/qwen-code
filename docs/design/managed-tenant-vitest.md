# S5.4b — Managed tenant Vitest evidence

[English](managed-tenant-vitest.md) | [简体中文](managed-tenant-vitest.zh-CN.md)

## Scope

A green workspace or an old JUnit file does not prove execution of the [resident and cold contracts](managed-tenant-contract-coverage.md). Use the Linux test job's existing [sequencer](../../scripts/ci/linux-unit-sequencer.ts) and in-process Vitest report. No new job, build, permission, Java gate or product change.

## Selection and verdict

Check discovery before weighted sharding for unfiltered serve/core runs. File filters can intentionally omit a contract. After sharding, `sort` also sees PR selections already split by the lane without `--shard`. Only the assigned specification is checked at `onClose`; other shards, cached workspaces and unselected files supply no evidence. Never combine retries or read a previous checkout's XML.

Require a passing module and exactly one passed result per full name: header session and initial workspace at epochs 1 and 2, initial tenant at epoch 1; matching, tenantId, workspaceId and sessionId for cold replay. Missing, duplicate, failed, pending or skipped results fail the owning run. Preserve existing failures. This checks fixture execution, not deployment isolation.

## Verification

Compare real `test:ci` output with JUnit for both files, check the three shard assignments and a preselected run, and filter out a required case to verify nonzero exit. Cover absent reports and non-owners in script tests. Recheck hook order on Vitest upgrades.
