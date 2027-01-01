package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceActor;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceValues;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.context.annotation.Profile;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.List;
import java.util.Map;
import java.util.Set;

@Repository
@Profile("managed-local")
public class ManagedLocalWorkspaceMembers {
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;

    public ManagedLocalWorkspaceMembers(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager) {
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(manager);
    }

    public List<Map<String, String>> query(TenantContext caller, String workspace) {
        return transaction.execute(status -> {
            lockOwnedWorkspace(caller, workspace);
            return members(caller.tenantId(), workspace);
        });
    }

    public List<Map<String, String>> set(TenantContext caller, String workspace, String actor, String role) {
        String tenant = caller.tenantId();
        String target = new WorkspaceActor(tenant, actor).getActorId();
        if (role == null || !Set.of("READER", "OPERATOR", "NONE").contains(role)) {
            throw new ManagedAgentException(400, "invalid_role", "Invalid Workspace member role.");
        }
        return transaction.execute(status -> {
            lockOwnedWorkspace(caller, workspace);
            List<String> current = jdbc.queryForList("SELECT role FROM ma_workspace_access"
                    + " WHERE tenant_id = ? AND workspace_id = ? AND actor_id = ? FOR UPDATE",
                    String.class, tenant, workspace, target);
            if (target.equals(caller.actorId()) || current.contains("OWNER")) {
                throw new ManagedAgentException(403, "owner_immutable", "Workspace owners cannot be changed.");
            }
            if ("NONE".equals(role)) {
                jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ? AND workspace_id = ?"
                        + " AND actor_id = ? AND role IN ('READER', 'OPERATOR')", tenant, workspace, target);
            } else if (current.isEmpty()) {
                jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, ?)", tenant, workspace, target, role);
            } else {
                jdbc.update("UPDATE ma_workspace_access SET role = ? WHERE tenant_id = ? AND workspace_id = ?"
                        + " AND actor_id = ? AND role IN ('READER', 'OPERATOR')", role, tenant, workspace, target);
            }
            return members(tenant, workspace);
        });
    }

    private void lockOwnedWorkspace(TenantContext caller, String workspace) {
        String actor = caller.requireActorId();
        if (!WorkspaceValues.isIdentifier(workspace) || jdbc.queryForList("SELECT w.workspace_id FROM ma_workspace w"
                + " JOIN ma_storage s ON s.tenant_id = w.tenant_id AND s.storage_id = w.storage_id"
                + " JOIN ma_workspace_access a ON a.tenant_id = w.tenant_id AND a.workspace_id = w.workspace_id"
                + " WHERE w.tenant_id = ? AND w.workspace_id = ? AND w.state = 'ACTIVE'"
                + " AND w.workspace_kind = 'ROOT' AND s.storage_kind = 'LOCAL'"
                + " AND a.actor_id = ? AND a.role = 'OWNER' FOR UPDATE",
                String.class, caller.tenantId(), workspace, actor).isEmpty()) {
            throw new ManagedAgentException(404, "workspace_not_found", "Workspace not found.");
        }
    }

    private List<Map<String, String>> members(String tenant, String workspace) {
        return jdbc.query("SELECT actor_id, role FROM ma_workspace_access"
                + " WHERE tenant_id = ? AND workspace_id = ? ORDER BY actor_id",
                (row, index) -> Map.of("actorId", row.getString("actor_id"), "role", row.getString("role")),
                tenant, workspace);
    }
}
