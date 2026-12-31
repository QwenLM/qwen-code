# D64: Offline MySQL observations for LOCAL Clone

[English](managed-git-d64-mysql.md) | [简体中文](managed-git-d64-mysql.zh-CN.md)

## Gap and scope

[D52](managed-git-d52-drain.md) serializes consumption, not all publishers. In D60 a locked account could still write on an existing connection. D64 addresses only the database part of D56. The Java 21 `CloneMySqlDrainProbe` and its test live in `verification` only. No Rust supervisor integration, Spring wiring, migration, cleanup, permissions change, connection termination or Witness. Clone stays disabled.

## Observations

Open two connections with the same observer credentials on a dedicated MySQL 8.4 instance; the account must allow two concurrent connections, and both must receive distinct connection IDs, otherwise the probe refuses. Pin the externally supplied server UUID and catalog, global and session READ-COMMITTED, autocommit, Performance Schema and the closed domain 1 row from [V27](../../packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V27__clone_ownership.sql). Prove visibility instead of assuming it: the observer must see the second connection in `performance_schema.threads` (without `PROCESS`, MySQL silently hides every other connection thread), and `SHOW GRANTS` must list a global `XA_RECOVER_ADMIN` in the privilege list before ` ON *.* `; MySQL 8.4 expands `ALL PRIVILEGES` into that list, while a role-granted privilege is not expanded and fails closed. The observer also needs `SELECT` on `performance_schema` and `mysql.user`; a denied read is a failed observation.

Report the exact old login across host variants as `MISSING`, `NOT_ALL_LOCKED` or `ALL_LOCKED`; that label is evidence, not a precondition, and it is not proof against proxies or alternate accounts. Report whether any other client connection thread (including idle and pre-authenticated ones), any InnoDB transaction or data lock, and any prepared branch from `XA RECOVER` is visible, excluding only the probe's two connections; transactions and locks are reported unfiltered. Never filter by current schema or join transactions to live threads. Sample the gate identity, the account label and all four signals twice, require both samples to agree, and re-check `XA_RECOVER_ADMIN` after the second sample. These reads happen at different instants, so a sample covers its own window only; a gate opened and closed between samples is not detectable, and a UUID and catalog pin also match a copied data directory, not just the original instance.

Output only fixed labels. Even an apparently quiet sample returns `HOLD` and a nonzero exit. An unproven privilege, warning, missing row or failed query returns `HOLD UNKNOWN`; never try the old credentials.

## Acceptance and outstanding evidence

Locally exercised on 2026-12-31 against a disposable MySQL 8.4 with a CA-signed localhost certificate: a 2x2 privilege control (with and without `PROCESS`, with and without `XA_RECOVER_ADMIN`), a quiet instance, a combined fixture with a pre-existing idle login, an uncommitted update and a detached prepared XA, and a partially unlocked login. Each run returned `HOLD` or `HOLD UNKNOWN` and exit code 2; the focused unit regressions pass, and the real MySQL evidence is that manual run rather than CI. Target substitution, proxies, live mid-sample changes, pre-authenticated sessions, replication or event-scheduler writers, and host-level freezing remain unexercised, and mocks do not establish database behavior.

An independent authority must still authenticate the complete writer and reconnect inventory, continuous exclusion through consumption and permanent predecessor isolation, unfiltered visibility over the whole window, completion of commits and rollbacks, and rollback-resistant instance history. It must bind storage reconciliation and both claims to a fresh challenge and revoke on watch loss. No sample or process exit replaces this authority. Who supplies these guarantees remains open.
