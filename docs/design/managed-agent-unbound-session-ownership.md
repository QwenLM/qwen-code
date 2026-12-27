# Managed Agent unbound Session ownership

[English](managed-agent-unbound-session-ownership.md) | [简体中文](managed-agent-unbound-session-ownership.zh-CN.md)

## Contract

Public and WebShell creation without a Workspace requires an authenticated actor. The creating actor owns the Session for its lifetime. Other callers in the tenant receive `session_not_found` on direct reads and mutations, and the Session is excluded from their lists. Existing shared Sessions retain tenant-wide access. Workspace-bound Sessions continue to use Workspace grants and the existing owner-only rules.

## Storage and replay

Creation sets the existing `owner_only` flag and `owner_actor_key` in the same transaction as the Session and its creation receipt. This uses the trusted actor obtained by the existing authentication boundary. No schema migration is needed. The existing read and mutation gates use the same stored owner. Session deletion preserves the stored owner for replay checks.

A creation key remains reserved for its creation shape. For an existing receipt, authority is checked against the Session named by that receipt before comparing request digests. The same check guards a key reused across Sessions, including a receipt discovered during admission. A retained creation-mode claim without a receipt cannot create a replacement Session.

## Verification

Check both creation surfaces with a trusted owner and an anonymous caller. Verify that a same-tenant sibling cannot discover, change or replay the owner's Session, and that a shared legacy Session remains accessible. Verify with MySQL that simultaneous creates under the same owner and key produce one Session and one replay.

Business-subject identity and a separate revocation mechanism are future work.
