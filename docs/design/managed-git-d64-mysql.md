# D64: Offline MySQL observations for LOCAL Clone

[English](managed-git-d64-mysql.md) | [简体中文](managed-git-d64-mysql.zh-CN.md)

## Gap and scope

[D52](managed-git-d52-drain.md) serializes consumption, not all publishers. In D60 a locked account could still write on an existing connection. D64 addresses only the database part of D56. The Java 21 `CloneMySqlDrainProbe` and its test live in `verification` only. No Rust supervisor integration, Spring wiring, migration, cleanup, permissions change, connection termination or Witness. Clone stays disabled.

## Observations

Use one fresh direct Connector/J observer on a dedicated MySQL 8.4 instance. Pin external server UUID and catalog, global and session READ-COMMITTED, autocommit, Performance Schema and the closed domain 1 row from [V27](../../packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V27__clone_ownership.sql). Check identity and connection ID again at the end. Require visibility of the observer and zero lost thread instances. Require at least one exact old login and every host variant locked in `mysql.user`; this is not proof against proxies or alternate accounts. Never try the old credentials.

Report all other foreground sessions (including idle ones), all InnoDB transactions and data locks, and presence of prepared branches via `XA RECOVER` separately. Never filter by current schema or join transactions to live threads. These sequential reads can lag, include unrelated activity or miss transitions. Errors, missing rows, warnings and uncertain visibility cannot establish absence. Output only fixed labels; even an apparently quiet sample returns `HOLD` and a nonzero exit.

## Acceptance and outstanding evidence

Pending real isolated MySQL 8.4 validation: vary login locks, idle sessions, uncommitted writes, detached prepared XA, denied visibility and target substitution independently. Require distinct signals and no authorization even after rollback. Run focused JDBC regressions separately; mocks do not establish database behavior.

An independent authority must still authenticate the complete writer and reconnect inventory, continuous exclusion through consumption and permanent predecessor isolation, unfiltered visibility, completion of commits and rollbacks, and rollback-resistant instance history. It must bind storage reconciliation and both claims to a fresh challenge and revoke on watch loss. No sample or process exit replaces this authority. Who supplies these guarantees remains open.
