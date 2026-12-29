# Managed local startup and update guards

[English](2026-12-28-managed-local-guards.md) | [简体中文](2026-12-28-managed-local-guards.zh-CN.md)

## Problem and scope

A development migration on shared MySQL can strand a release. An external script pinned to an npm version can undo a restart. We protect Managed local, without rewriting scripts, changing launchd, repairing Flyway or switching catalogs silently.

## Decisions

- Reject development or unpinned explicit runtimes on `qwen_managed_agent` before opening state. Use a separate catalog and data directory, or deliberately set `QWEN_MANAGED_LOCAL_ALLOW_SHARED_DB=1`. H2 is unchanged.
- A CLI launched directly inside the managed npm version tree uses the existing manual update flow. A stable bootstrap selecting a version is not a fixed entry.
- Check MySQL before Spring using the actual JAR migration resources rather than a second version in an external manifest. Keep normal admission authoritative. Only confirmed incompatible future history or checksum mismatch blocks retries. Save `startup-blocker.json` in the private directory, bound to catalog and JAR fingerprint. After external repair remove it to retry; a different JAR retries automatically. Old JARs without the probe retain normal validation. An external supervisor may still restart Node.

## Acceptance

Test protected and isolated databases, manual and normal update paths, newer incompatible and compatible migrations, checksum failure, unchanged retry suppression and changed JAR recovery. Never store credentials or log excerpts in the blocker.
