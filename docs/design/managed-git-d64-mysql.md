# D64: Offline MySQL observations for LOCAL Clone

[English](managed-git-d64-mysql.md) | [简体中文](managed-git-d64-mysql.zh-CN.md)

## Gap and scope

[D52](managed-git-d52-drain.md) serializes consumption, not all publishers. In D60 a locked account could still write on an existing connection. D64 addresses only the database part of D56. The Java 21 `CloneMySqlDrainProbe` and its test live in `verification` only. No Rust supervisor integration, Spring wiring, migration, cleanup, permissions change, connection termination or Witness. Clone stays disabled.

## Observations

Use an observer account that permits two simultaneous connections on a dedicated MySQL 8.4 instance. The two connections must have distinct IDs. Pin the externally supplied server UUID and catalog, global and session READ-COMMITTED, autocommit, Performance Schema and the closed domain 1 row from [V27](../../packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V27__clone_ownership.sql). The observer needs read access to the catalog gate, `mysql.user` and the relevant Performance Schema tables.

The probe checks that the second connection is visible in [`performance_schema.threads`](https://dev.mysql.com/doc/refman/8.4/en/performance-schema-threads-table.html). Anyone with `SELECT` on that table can see other users' threads, so this check cannot prove `PROCESS`. Reading [`information_schema.innodb_trx`](https://dev.mysql.com/doc/refman/8.4/en/information-schema-innodb-trx-table.html) requires `PROCESS`. The probe also checks `SHOW GRANTS` for global `XA_RECOVER_ADMIN` before MySQL enforces that privilege on [`XA RECOVER`](https://dev.mysql.com/doc/refman/8.4/en/xa-statements.html). On MySQL 8.4.11, reading `innodb_trx` without `PROCESS` raised error 1227. Executing `XA RECOVER` directly without `XA_RECOVER_ADMIN` raised error 1401. A failed precheck or denied query yields `HOLD UNKNOWN`.

Report the exact old login across host variants as `MISSING`, `NOT_ALL_LOCKED` or `ALL_LOCKED`. That label cannot rule out reconnects through proxies or alternate accounts. Count other foreground sessions, including idle clients. Exclude the two probe connections by ID and the `thread/sql/event_scheduler` and `thread/sql/compress_gtid_table` threads by `NAME`. A real client can log in as `event_scheduler` or `system user`, so the query never excludes a login name. Count unknown foreground threads as activity.

Report any visible InnoDB transaction, data lock and prepared branch from `XA RECOVER` separately. Never filter by current schema or join transactions to live threads. Sample twice. The account label, gate generation, modification time, connection ID and all four signals must agree. Recheck the global `XA_RECOVER_ADMIN` grant after the second sample. These reads happen at different instants, so a sample covers its own window only. A gate that briefly opens between reads may go unnoticed. A UUID and catalog pin can also match a copied data directory.

Output only fixed labels. Even an apparently quiet sample returns `HOLD` and a nonzero exit. An unproven privilege, warning, missing row or failed query returns `HOLD UNKNOWN`; never try the old credentials.

## Acceptance and outstanding evidence

Local tests on 2026-12-31 used a disposable MySQL 8.4 instance with a CA-signed localhost certificate. The probe reported `sessions=false` with only the probe and the two internal daemons. An idle client that stayed connected after account locking produced `sessions=true` for each of `ordinary`, `event_scheduler` and `system user`. Other cases covered an uncommitted update alongside a detached prepared XA branch, all four combinations of `PROCESS` and `XA_RECOVER_ADMIN`, and a partially unlocked login. Every run returned `HOLD` or `HOLD UNKNOWN` and exited with code 2. These MySQL checks ran locally. Target substitution, proxies, live mid-sample changes, pre-authentication, replication or event-scheduler writers and host-level freezing remain untested.

An independent authority must still authenticate the complete writer and reconnect inventory, continuous exclusion through consumption and permanent predecessor isolation, unfiltered visibility over the whole window, completion of commits and rollbacks, and rollback-resistant instance history. It must bind storage reconciliation and both claims to a fresh challenge and revoke on watch loss. No sample or process exit replaces this authority. Who supplies these guarantees remains open.
