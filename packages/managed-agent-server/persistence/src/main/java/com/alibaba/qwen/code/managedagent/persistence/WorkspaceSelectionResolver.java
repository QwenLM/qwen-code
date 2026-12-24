package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.ResolvedBinding;
import com.alibaba.qwen.code.managedagent.settings.SshSettings;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses.LockMode;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceRecord;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceState;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.List;

final class WorkspaceSelectionResolver {
    private static final ObjectMapper JSON = new ObjectMapper();

    private WorkspaceSelectionResolver() {
    }

    static void lockSelectionForCreation(JdbcTemplate jdbc, String tenantId, WorkspaceSelection selection) {
        jdbc.queryForList("SELECT workspace_id FROM ma_workspace WHERE "
                + selectionPredicate(selection) + JdbcLockClauses.share(jdbc),
                selectionArguments(tenantId, selection));
    }

    static ResolvedBinding resolve(JdbcTemplate jdbc, JdbcManagedWorkspaceRegistry registry,
            String tenantId, String actorId, WorkspaceSelection selection,
            boolean lock, boolean requireOwner, boolean requireCreate) {
        if (!TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException(
                    "Workspace resolution requires a transaction");
        }
        if (actorId == null || actorId.isEmpty()) {
            throw new ManagedAgentException(401,
                    "actor_required", "A trusted actor is required.");
        }
        try {
            ManagedWorkspaceRegistry.actorKey(tenantId, actorId);
        } catch (IllegalArgumentException error) {
            throw new ManagedAgentException(403,
                    "actor_scope_mismatch", "Authenticated actor scope is invalid.");
        }
        String shareLock = JdbcLockClauses.clause(jdbc, lock ? LockMode.SHARE : LockMode.NONE);
        List<RegistryRow> records = jdbc.query(
                "SELECT workspace_id, workspace_generation, storage_id, display_name,"
                        + " config_ref, policy_ref, state, workspace_kind FROM"
                        + " ma_workspace WHERE "
                        + selectionPredicate(selection)
                        + shareLock,
                (result, row) -> new RegistryRow(workspaceRow(tenantId, result.getString("workspace_id"), result),
                        result.getString("workspace_kind")),
                selectionArguments(tenantId, selection));
        if (records.isEmpty()) {
            if (selection == null) {
                throw workspaceRequired();
            }
            throw new ManagedAgentException(404,
                    "workspace_not_found", "Workspace not found.");
        }
        WorkspaceRecord record = records.getFirst().workspace();
        String workspaceId = record.getWorkspaceId();
        List<AccessRow> access = jdbc.query(
                "SELECT role FROM ma_workspace_access"
                        + " WHERE tenant_id = ? AND workspace_id = ?"
                        + " AND actor_id = ? AND role IN ('READER', 'OPERATOR',"
                        + " 'OWNER')" + shareLock,
                (result, row) -> new AccessRow(WorkspaceAccess.valueOf(
                        result.getString("role"))), tenantId,
                workspaceId, actorId);
        if (access.isEmpty() || !access.getFirst().value().canRead()
                || !ExternalPrivateWorkspaceGuard.admitsStorage(jdbc, tenantId, actorId, record.getStorageId())) {
            if (selection == null) {
                throw workspaceRequired();
            }
            throw new ManagedAgentException(404,
                    "workspace_not_found", "Workspace not found.");
        }
        if (requireCreate && !access.getFirst().value().canCreate()) {
            if (selection == null) {
                throw workspaceRequired();
            }
            throw new ManagedAgentException(403,
                    "workspace_forbidden", "Workspace cannot be used.");
        }
        registry.requireSshNodeAccess(tenantId, actorId, record.getStorageId());
        if (record.getState() != WorkspaceState.ACTIVE) {
            if (selection == null) {
                throw workspaceRequired();
            }
            throw new ManagedAgentException(409,
                    "workspace_unavailable", "Workspace is unavailable.");
        }
        ContextBinding binding = new ContextBinding(tenantId, workspaceId,
                record.getWorkspaceGeneration(), record.getStorageId(),
                selection == null ? "." : selection.cwdRelative(),
                JdbcManagedWorkspaceRegistry.descriptorRef(record.getConfigRef(), record.getPolicyRef()), 1);
        if (requireOwner && (access.getFirst().value() != WorkspaceAccess.OWNER
                || !"ROOT".equals(records.getFirst().kind()))) {
            throw new ManagedAgentException(404, "workspace_not_found", "Workspace not found.");
        }
        if (registry.isExternal(binding)
                && !ExternalWorkspaceSessionPolicies.externalExecutionAllowedOrRefuse(registry, binding)) {
            throw new ManagedAgentException(HttpStatus.CONFLICT.value(),
                    "workspace_unavailable", "External Workspace execution is unavailable.");
        }
        return new ResolvedBinding(binding, record.getConfigRef(),
                record.getPolicyRef());
    }

    static void requireSshNodeAccess(JdbcTemplate jdbc, SshSettings ssh,
            String tenantId, String actorId, String storageId) {
        var remote = jdbc.queryForList("SELECT registration_json FROM ma_storage"
                + " WHERE tenant_id = ? AND storage_id = ? AND storage_kind = 'SSH_LOCAL'",
                String.class, tenantId, storageId);
        if (!remote.isEmpty()) {
            boolean allowed = false;
            if (ssh != null && ssh.isEnabled()) {
                try {
                    String nodeId = JSON.readTree(remote.getFirst()).path("nodeId").asText();
                    allowed = ssh.getNodes().stream()
                            .anyMatch(node -> node.nodeId().equals(nodeId) && node.admits(tenantId, actorId));
                } catch (JsonProcessingException error) {
                    throw new ManagedAgentException(409, "workspace_unavailable",
                            "Workspace registration is invalid.");
                }
            }
            if (!allowed) {
                throw new ManagedAgentException(403, "runtime_node_forbidden",
                        "SSH runtime node is disabled or unauthorized.");
            }
        }
    }

    // Default switches lock the tenant/workspace key before the row. Keep the
    // same lookup order: default_tenant would lock its secondary index first
    // and deadlock with a switch that already holds the row.
    private static String selectionPredicate(WorkspaceSelection selection) {
        return selection == null ? "tenant_id = ? AND is_default = TRUE" : "tenant_id = ? AND workspace_id = ?";
    }

    private static Object[] selectionArguments(String tenantId, WorkspaceSelection selection) {
        return selection == null ? new Object[] {tenantId} : new Object[] {tenantId, selection.workspaceId()};
    }

    private static WorkspaceRecord workspaceRow(String tenantId,
            String workspaceId, ResultSet result) throws SQLException {
        try {
            return new WorkspaceRecord(tenantId, workspaceId,
                    result.getLong("workspace_generation"),
                    result.getString("storage_id"),
                    result.getString("display_name"),
                    WorkspaceState.valueOf(result.getString("state")),
                    result.getString("policy_ref"),
                    result.getString("config_ref"));
        } catch (IllegalArgumentException error) {
            throw new IllegalStateException("Invalid Workspace Registry row for "
                    + workspaceId + " of tenant " + tenantId, error);
        }
    }

    private static ManagedAgentException workspaceRequired() {
        return new ManagedAgentException(400,
                "workspace_required", "Select a Workspace.");
    }

    private record AccessRow(WorkspaceAccess value) {
    }

    private record RegistryRow(WorkspaceRecord workspace, String kind) {
    }
}
