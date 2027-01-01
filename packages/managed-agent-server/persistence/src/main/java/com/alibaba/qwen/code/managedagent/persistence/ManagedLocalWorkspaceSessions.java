package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellExportPage;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceValues;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.context.annotation.Profile;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.List;
import java.util.Map;
import java.util.function.Supplier;

@Repository
@Profile("managed-local")
public class ManagedLocalWorkspaceSessions {
    private static final String VISIBLE = "SELECT session_id, title, creator_actor_key, owner_only FROM ma_session"
            + " WHERE tenant_id = ? AND workspace_id = ? AND workspace_generation = ? AND workspace_storage_id = ?"
            + " AND session_kind = 'PUBLIC' AND status <> 'DELETED' AND deleted_at IS NULL AND retired_at IS NULL"
            + " AND parent_session_id IS NULL AND root_session_id IS NULL AND parent_child_run_id IS NULL"
            + " AND child_depth IS NULL AND memory_store_id IS NULL AND owner_actor_key = creator_actor_key"
            + " AND (owner_only = 0 OR owner_actor_key = ?)";
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;

    public ManagedLocalWorkspaceSessions(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager) {
        this.jdbc = jdbc;
        transaction = new TransactionTemplate(manager);
        transaction.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
    }

    public Map<String, Object> query(TenantContext caller, String workspace, String cursor, int limit) {
        if (cursor != null && !validSessionId(cursor)) {
            throw new ManagedAgentException(400, "invalid_cursor", "Invalid Session cursor.");
        }
        return transaction.execute(status -> {
            Binding binding = requireWorkspace(caller, workspace);
            var rows = jdbc.query(VISIBLE + " AND session_id > ? ORDER BY session_id LIMIT ?",
                    (row, index) -> {
                        boolean mine = caller.actorId().equals(row.getString("creator_actor_key"));
                        String title = row.getString("title");
                        return Map.<String, Object>of("sessionId", row.getString("session_id"),
                                "title", title == null ? "" : title, "shared", !row.getBoolean("owner_only"),
                                "mine", mine, "canShare", mine && binding.access().atLeast(WorkspaceAccess.OPERATOR));
                    }, caller.tenantId(), workspace, binding.generation(), binding.storage(), caller.actorId(),
                    cursor == null ? "" : cursor, limit + 1);
            if (rows.size() <= limit) {
                return Map.of("data", rows, "hasMore", false);
            }
            return Map.of("data", rows.subList(0, limit), "hasMore", true,
                    "nextCursor", rows.get(limit - 1).get("sessionId"));
        });
    }

    public WebShellExportPage read(TenantContext caller, String workspace, String session,
            Supplier<WebShellExportPage> transcript) {
        return transaction.execute(status -> {
            requireSession(caller, workspace, session, false);
            return transcript.get();
        });
    }

    public void share(TenantContext caller, String workspace, String session, boolean shared) {
        transaction.executeWithoutResult(status -> {
            requireSession(caller, workspace, session, true);
            jdbc.update("UPDATE ma_session SET owner_only = ?, version = version + 1, gmt_modified = "
                    + ManagedSchemaTime.SQL_NOW + " WHERE tenant_id = ? AND session_id = ? AND owner_only = ?",
                    shared ? 0 : 1, caller.tenantId(), session, shared ? 1 : 0);
        });
    }

    private void requireSession(TenantContext caller, String workspace, String session, boolean share) {
        Binding binding = requireWorkspace(caller, workspace);
        List<String> creators = validSessionId(session)
                ? jdbc.query(VISIBLE + " AND session_id = ?" + (share ? " FOR UPDATE" : JdbcLockClauses.share(jdbc)),
                        (row, index) -> row.getString("creator_actor_key"), caller.tenantId(), workspace,
                        binding.generation(), binding.storage(), caller.actorId(), session)
                : List.of();
        if (creators.isEmpty()) {
            throw new ManagedAgentException(404, "session_not_found", "Session not found.");
        }
        if (share && (!binding.access().atLeast(WorkspaceAccess.OPERATOR)
                || !caller.actorId().equals(creators.getFirst()))) {
            throw new ManagedAgentException(403, "share_forbidden", "Session sharing is not permitted.");
        }
    }

    private Binding requireWorkspace(TenantContext caller, String workspace) {
        String actor = caller.requireActorId();
        if (WorkspaceValues.isIdentifier(workspace)) {
            var bindings = jdbc.query("SELECT w.workspace_generation, w.storage_id, a.role FROM ma_workspace w"
                    + " JOIN ma_storage s ON s.tenant_id = w.tenant_id AND s.storage_id = w.storage_id"
                    + " JOIN ma_workspace_access a ON a.tenant_id = w.tenant_id AND a.workspace_id = w.workspace_id"
                    + " WHERE w.tenant_id = ? AND w.workspace_id = ? AND w.state = 'ACTIVE' AND w.workspace_kind = 'ROOT'"
                    + " AND s.storage_kind = 'LOCAL' AND s.registration_state = 'REGISTERED'"
                    + " AND a.actor_id = ? AND a.role IN ('READER', 'OPERATOR', 'OWNER')" + JdbcLockClauses.share(jdbc),
                    (row, index) -> new Binding(row.getLong(1), row.getString(2), WorkspaceAccess.valueOf(row.getString(3))),
                    caller.tenantId(), workspace, actor);
            if (bindings.size() == 1) {
                return bindings.getFirst();
            }
        }
        throw new ManagedAgentException(404, "workspace_not_found", "Workspace not found.");
    }

    private static boolean validSessionId(String session) {
        return WorkspaceValues.isIdentifier(session) && session.length() <= 64;
    }

    private record Binding(long generation, String storage, WorkspaceAccess access) {
    }
}
