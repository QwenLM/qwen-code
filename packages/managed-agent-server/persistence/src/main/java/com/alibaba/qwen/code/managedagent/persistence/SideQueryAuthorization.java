package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.SessionPrincipal;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import org.springframework.jdbc.core.JdbcTemplate;

final class SideQueryAuthorization {
    private final JdbcTemplate jdbc;
    private final AgentStoreRows sessions;
    private final AgentSessionQueries sessionQueries;
    private final ManagedWorkspaceRegistry workspaces;

    SideQueryAuthorization(JdbcTemplate jdbc, AgentStoreRows sessions,
            AgentSessionQueries sessionQueries, ManagedWorkspaceRegistry workspaces) {
        this.jdbc = jdbc;
        this.sessions = sessions;
        this.sessionQueries = sessionQueries;
        this.workspaces = workspaces;
    }

    SessionRecord authorize(String tenant, String actor, SessionPrincipal principal,
            String session, boolean execute, boolean lock) {
        SessionRecord visible = lock
                ? sessions.requireSessionForUpdate(tenant, session)
                : sessions.requireSession(tenant, session);
        if ("DELETED".equals(visible.status()) || visible.deletedAt() != null) {
            throw new ManagedAgentException(404, "session_not_found", "session_not_found");
        }
        ManagedWorkspaceRegistry.requireSessionVisibility(visible, actor, workspaces);
        if (visible.workspace() != null) {
            if (!workspaces.canRead(tenant, actor, visible.workspace().getWorkspaceId())) {
                throw new ManagedAgentException(404, "session_not_found", "session_not_found");
            }
        } else {
            if (!workspaces.isSessionOwner(tenant, actor, session)) {
                throw new ManagedAgentException(404, "session_not_found", "session_not_found");
            }
            if (principal != null) {
                ManagedSessionPrincipal.requireReadAuthority(jdbc, tenant, session, principal);
            } else {
                ManagedSessionPrincipal.requireReadAuthority(jdbc, tenant, session, actor);
            }
        }
        if (execute && (!"ACTIVE".equals(visible.status())
                || !canExecute(visible, actor, principal)
                || lifecyclePending(tenant, session))) {
            throw new ManagedAgentException(403, "side_query_execution_forbidden",
                    "side_query_execution_forbidden");
        }
        return visible;
    }

    SessionRecord authorizeClaimed(String tenant, String actor, String session) {
        SessionRecord visible = sessions.requireSession(tenant, session);
        if ("DELETED".equals(visible.status()) || visible.deletedAt() != null) {
            throw new ManagedAgentException(404, "session_not_found", "session_not_found");
        }
        ManagedWorkspaceRegistry.requireSessionVisibility(visible, actor, workspaces);
        if (visible.workspace() != null
                ? !workspaces.canRead(tenant, actor, visible.workspace().getWorkspaceId())
                : !workspaces.isSessionOwner(tenant, actor, session)) {
            throw new ManagedAgentException(404, "session_not_found", "session_not_found");
        }
        if (!"ACTIVE".equals(visible.status()) || lifecyclePending(tenant, session)
                || (visible.workspace() != null && !canExecute(visible, actor, null))) {
            throw new ManagedAgentException(403, "side_query_execution_forbidden",
                    "side_query_execution_forbidden");
        }
        return visible;
    }

    boolean canExecute(SessionRecord session, String actor, SessionPrincipal principal) {
        if (session.workspace() == null) {
            return workspaces.isSessionOwner(session.tenantId(), actor, session.sessionId())
                    && (principal != null
                            ? ManagedSessionPrincipal.permits(jdbc, session.tenantId(), session.sessionId(), principal)
                            : ManagedSessionPrincipal.permitsRawActor(jdbc, session.tenantId(), session.sessionId(), actor));
        }
        return workspaces.accessOf(session.tenantId(), actor, session.workspace().getWorkspaceId()).canCreate()
                && sessionQueries.hasExecutionRegistryFacts(session.tenantId(), session.sessionId())
                && ("qwen-code".equals(session.agentId()) || session.agentDefinitionDigest() != null)
                && WorkspaceExecutionProfile.CONTEXT_CONFIG_REF.equals(session.workspace().getContextConfigRef());
    }

    private boolean lifecyclePending(String tenant, String session) {
        return !jdbc.queryForList("SELECT receipt_key FROM ma_request_receipt WHERE tenant_id=? AND session_id=?"
                        + " AND namespace='SESSION_COMMAND' AND state='PENDING'"
                        + " AND operation IN ('CLOSE_SESSION','ARCHIVE_SESSION','DELETE_SESSION') LIMIT 1",
                tenant, session).isEmpty();
    }
}
