package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import org.springframework.dao.support.DataAccessUtils;
import org.springframework.jdbc.core.JdbcTemplate;

/** Ownership and Workspace-role arms shared by Action admission and package-child grant resolution. */
final class ActionAdmissionGuards {
    private ActionAdmissionGuards() { }

    record OwnerRow(String owner, String creator, String workspaceId, String toolProfile) {
    }

    static OwnerRow ownerRow(JdbcTemplate jdbc, String tenantId, String sessionId) {
        return DataAccessUtils.nullableSingleResult(jdbc.query(
                "SELECT owner_actor_key, creator_actor_key, workspace_id, tool_profile"
                        + " FROM ma_session WHERE"
                        + " tenant_id = ? AND session_id = ? AND session_kind = 'PUBLIC'",
                (result, row) -> new OwnerRow(result.getString(1),
                        result.getString(2), result.getString(3), result.getString(4)),
                tenantId, sessionId));
    }

    // Persisted ownership and the anonymous tenant-owned shape precede replay.
    static boolean ownerIdentityAdmits(OwnerRow session, String actorId) {
        String recorded = session == null ? null
                : session.owner() != null ? session.owner() : session.creator();
        if (recorded != null) {
            return actorId != null && recorded.equals(actorId);
        }
        return session != null && session.workspaceId() == null;
    }

    // The mutable half: any actor holding OPERATOR on the Session's
    // Workspace. Revocable out from under an admitted caller, so admit
    // evaluates it after the actor-scoped replay.
    static boolean workspaceOperatorAdmits(JdbcTemplate jdbc, String tenantId,
            OwnerRow session, String actorId) {
        return session != null && session.workspaceId() != null
                && new JdbcManagedWorkspaceRegistry(jdbc)
                        .accessOf(tenantId, actorId, session.workspaceId()).canCreate();
    }

    static ManagedAgentException forbidden() {
        return new ManagedAgentException(
                403,
                "action_forbidden",
                "Only the Session's owner or a Workspace operator may answer its Actions.");
    }

    static ManagedAgentException shellForbidden() {
        return new ManagedAgentException(
                403,
                "action_forbidden",
                "Only the Session's recorded owner may answer its Shell Actions.");
    }
}
