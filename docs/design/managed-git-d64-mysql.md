# D64: Offline MySQL observations for LOCAL Clone

[English](managed-git-d64-mysql.md) | [简体中文](managed-git-d64-mysql.zh-CN.md)

## Gap and scope

[D52](managed-git-d52-drain.md) serializes consumption, not all publishers. In D60 a locked account could still write on an existing connection. D64 addresses only the database part of D56. The Java 21 `CloneMySqlDrainProbe` and its test live in `verification` only. No Rust supervisor integration, Spring wiring, migration, cleanup, permissions change, connection termination or Witness. Clone stays disabled.

## Observations

Open two connections with the same observer credentials on a dedicated MySQL 8.4 instance. Pin the externally supplied server UUID and catalog, global and session READ-COMMITTED, autocommit, Performance Schema and the closed domain 1 row from [V27](../../packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V27__clone_ownership.sql). Prove visibility instead of assuming it: the observer must see the second connection in `performance_schema.threads` (without `PROCESS`, MySQL silently hides every other thread), and `SHOW GRANTS` must carry global `XA_RECOVER_ADMIN` or `ALL PRIVILEGES ON *.*` (without it, `XA RECOVER` silently returns only the caller's branches). The observer also needs `SELECT` on `performance_schema` and `mysql.user`; a denied read is a failed observation.

Report the exact old login across host variants as `MISSING`, `NOT_ALL_LOCKED` or `ALL_LOCKED`; that label is evidence, not a precondition, and it is not proof against proxies or alternate accounts. Report whether any other foreground session (including idle), any InnoDB transaction or data lock, and any prepared branch from `XA RECOVER` is visible, excluding both probe connections and server-internal threads, which carry no client user or the `event_scheduler`/`system user` identity. Never filter by current schema or join transactions to live threads. Sample twice and require the same account label plus the same gate generation, modification time and connection ID. These reads happen at different instants, so a sample covers its own window only; a UUID and catalog pin also match a copied data directory, not just the original instance.

Output only fixed labels. Even an apparently quiet sample returns `HOLD` and a nonzero exit. An unproven privilege, warning, missing row or failed query returns `HOLD UNKNOWN`; never try the old credentials.

## Acceptance and outstanding evidence

Locally exercised on 2026-12-31 against a disposable MySQL 8.4 with a CA-signed localhost certificate: a quiet instance, the same instance with a pre-existing idle login, an uncommitted update and a detached prepared XA, an observer without `PROCESS`, an observer without `XA_RECOVER_ADMIN`, and a partially unlocked login. Each run produced a distinct `HOLD` or `HOLD UNKNOWN` label and exit code 2; the focused JDBC regressions pass. Target substitution, proxies, a live mid-sample account or gate change, and host-level writer freezing remain unexercised, and mocks do not establish database behavior.

An independent authority must still authenticate the complete writer and reconnect inventory, continuous exclusion through consumption and permanent predecessor isolation, unfiltered visibility over the whole window, completion of commits and rollbacks, and rollback-resistant instance history. It must bind storage reconciliation and both claims to a fresh challenge and revoke on watch loss. No sample or process exit replaces this authority. Who supplies these guarantees remains open.
