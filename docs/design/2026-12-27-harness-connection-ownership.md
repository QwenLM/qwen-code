# S3.3 Java Harness connection ownership

[English](2026-12-27-harness-connection-ownership.md) | [简体中文](2026-12-27-harness-connection-ownership.zh-CN.md)

## Decision

For [S3](2026-12-26-managed-harness-session-ownership.md), `HarnessPoolConnector` checks the authorized tenant and session against placement before opening a channel. Keep the nullable registered workspace ID in `PoolCall` through retry. The configured Store namespace is only a transport default, never proof of registration.

`QwenHostedHarnessConnector` compares existing session reads with that scope before attachment and includes the nullable ID in both caches alongside tenant, session and placement epoch. The channel already scopes instance and boot. Passive loads retain their existing authorization and do not grant write authority.

## Limits and acceptance

No new reads, processes, schema or protocol changes. Placement does not attest storage identity, workspace generation or writer generation. Workspace authorization and Store writer fencing remain separate; neither boot nor epoch proves a writer lease. This slice does not classify incomplete historical rows.

Use synthetic connector fixtures to verify bound and unbound cache reuse, passive attachment on a second replica, scope consistency and epoch separation. No claims about live Store writes or recovery.
