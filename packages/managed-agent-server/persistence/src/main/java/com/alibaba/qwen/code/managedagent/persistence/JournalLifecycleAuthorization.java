package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedConfigInstall;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceLifecycleStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.IOException;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.function.Function;

final class JournalLifecycleAuthorization {
    private final JournalFencing fencing;
    private final JournalStoreRows storeRows;
    private final HarnessRules harnessRules;
    private final JdbcTemplate jdbc;
    private final JdbcManagedExtensionRecordStore extensionRecords;
    private final JdbcWorkspaceExecutionStore lifecycleExecution;
    private final SessionQueryStore lifecycleSessions;

    JournalLifecycleAuthorization(JournalFencing fencing,
            JournalStoreRows storeRows,
            HarnessRules harnessRules,
            JdbcTemplate jdbc,
            JdbcManagedExtensionRecordStore extensionRecords,
            JdbcWorkspaceExecutionStore lifecycleExecution,
            SessionQueryStore lifecycleSessions) {
        this.fencing = fencing;
        this.storeRows = storeRows;
        this.harnessRules = harnessRules;
        this.jdbc = jdbc;
        this.extensionRecords = extensionRecords;
        this.lifecycleExecution = lifecycleExecution;
        this.lifecycleSessions = lifecycleSessions;
    }

    void authorizeLifecycle(String tenantId, String sessionId, String writerToken,
            ManagedSessionStoreModels.AuthorizeLifecycleRequest request,
            RuntimeLifecycleAuthority authority) {
        JournalStoreRows.validateScope(tenantId, request.workspaceId(), sessionId);
        fencing.requireCredential(tenantId, request.workspaceId(), sessionId,
                writerToken);
        JournalFencing.lockBounded(() -> JdbcWorkspaceLifecycleStore.lockPlacement(jdbc, tenantId,
                JournalFencing.GUARD_ACQUIRE_TIMEOUT_SECONDS));
        JournalFencing.lockBounded(() -> ToolPublicationRetentionStore.lockTenant(jdbc, tenantId,
                JournalFencing.GUARD_ACQUIRE_TIMEOUT_SECONDS));
        storeRows.ensureSessionRoot(tenantId, sessionId);
        fencing.requirePlacement(tenantId, request.workspaceId(), sessionId, writerToken, request.writerId(), false);
        jdbc.queryForList(
                "SELECT session_id FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR"
                    + " UPDATE",
                tenantId,
                sessionId);
        JdbcWorkspaceLifecycleStore.requireClaim(jdbc, tenantId, sessionId, authority, true);
        if (request.kind() != null) {
            String kind =
                    jdbc.queryForObject(
                            "SELECT operation_kind FROM ma_operation WHERE tenant_id = ?"
                                    + " AND session_id = ? AND operation_id = ?",
                            String.class,
                            tenantId,
                            sessionId,
                            authority.operationId());
            if (!kind.toLowerCase(Locale.ROOT).equals(request.kind())) {
                throw WorkspaceLifecycleStore.blocked("workspace_lifecycle_operation_conflict");
            }
        } else if (!"DRAINING"
                .equals(
                        jdbc.queryForObject(
                                "SELECT phase FROM ma_session_head WHERE tenant_id = ? AND"
                                    + " harness_session_id = ?",
                                String.class,
                                tenantId,
                                sessionId))) {
            throw WorkspaceLifecycleStore.blocked("workspace_lifecycle_hooks_unsettled");
        }
        JournalStoreRows.HeadRow head = storeRows.requireHeadForUpdate(tenantId, sessionId);
        storeRows.requireHeadScope(head, tenantId, request.workspaceId(), sessionId);
        if (request.kind() != null) {
            fencing.requireWriter(head, request.writerId(), request.writerGeneration(), writerToken, storeRows.databaseNow(), true);
        } else if (!List.of("ACTIVE", "SEALED").contains(head.state())
                || request.writerGeneration() != head.writerGeneration()
                || !request.writerId().equals(head.writerId())
                || !JournalFencing.secureEquals(JournalFencing.tokenHash(writerToken), head.leaseTokenHash())) {
            throw JournalFencing.writerConflict();
        }
    }

    String authorizeOrdinary(String tenantId, String sessionId, String writerToken,
            ManagedSessionStoreModels.AuthorizeLifecycleRequest request) {
        JournalStoreRows.validateScope(tenantId, request.workspaceId(), sessionId);
        fencing.requireCredential(tenantId, request.workspaceId(), sessionId,
                writerToken);
        // Ordinary authorisation fences per Session (drain + head): the
        // tenant-wide guard rows stay with lifecycle/publication paths, or
        // any long holder of them wedges unrelated Sessions (#13800). The
        // Session root is locked before the head row, keeping the
        // root-then-head order of every other writer. The root row answers
        // placement, retirement and status; the single head lock answers both
        // drain fencing and writer authorization.
        var root = fencing.lockRegisteredRoot(tenantId, sessionId);
        fencing.requirePlacement(root, tenantId, request.workspaceId(), sessionId, writerToken, request.writerId());
        boolean legacyClose = "legacy-close".equals(request.kind())
                && JdbcWorkspaceLifecycleStore.legacyClose(jdbc, tenantId, sessionId);
        if (!legacyClose) {
            fencing.requireNoLifecycleClaim(tenantId, sessionId);
        }
        JournalStoreRows.HeadRow head = storeRows.lockHead(tenantId, sessionId, false);
        if (!legacyClose && head != null && !"OPEN".equals(head.phase())) {
            throw JournalStoreRows.conflict(
                    "managed_session_lifecycle_active", "Ordinary execution admission is closed.");
        }
        if (request.kind() != null && request.kind().startsWith("configuration:")) {
            String operation = request.kind().substring("configuration:".length());
            JsonNode current = ManagedMcpSettings.find(jdbc, tenantId, sessionId);
            if (!ManagedConfigInstall.uuid(operation) || ManagedConfigStore.blocked(jdbc, tenantId, sessionId)
                    && (!ManagedConfigInstall.isPackageConfig(current) || !operation.equals(current.path("operationId").asText()))) {
                throw JournalStoreRows.conflict("session_config_recovery_required", "Only the original configuration operation may continue.");
            }
        } else {
            ManagedConfigStore.requireOpen(jdbc, tenantId, sessionId);
        }
        head = fencing.requireHeadUnderRoot(root, head, tenantId, sessionId);
        storeRows.requireHeadScope(head, tenantId, request.workspaceId(), sessionId);
        fencing.requireWriter(head, request.writerId(), request.writerGeneration(), writerToken, storeRows.databaseNow(), true);
        return root == null ? null : root.status();
    }

    Map<String, Object> approvalSelection(String tenantId, String sessionId, String writerToken,
            ManagedSessionStoreModels.AuthorizeLifecycleRequest request) {
        if (request.kind() != null) {
            throw JournalStoreRows.invalid("Approval queries do not accept lifecycle authority.");
        }
        authorizeOrdinary(tenantId, sessionId, writerToken, request);
        var rows = jdbc.queryForList("SELECT agent_id, agent_definition_digest, tool_profile, workspace_id,"
                + " parent_session_id, public_child_agents_version, approval_mode, selected_approval_mode, approval_revision, permission_rules_json FROM ma_session"
                + " WHERE tenant_id=? AND session_id=?"
                + (fencing.transactional() ? "" : " FOR UPDATE"), tenantId, sessionId);
        if (rows.size() != 1) {
            throw JournalStoreRows.conflict("managed_session_scope_conflict", "The Managed Session is missing.");
        }
        var row = rows.getFirst();
        String profile = (String) row.get("tool_profile");
        int publicChildAgentsVersion = ((Number) row.get("public_child_agents_version")).intValue();
        if (row.get("workspace_id") == null
                || ("qwen-code".equals(row.get("agent_id"))
                        ? row.get("agent_definition_digest") != null : row.get("agent_definition_digest") == null)
                || !(WorkspaceToolProfiles.isExternal(profile)
                        ? "qwen-code".equals(row.get("agent_id")) && row.get("agent_definition_digest") == null
                                && row.get("parent_session_id") == null
                                && (publicChildAgentsVersion == 0 || publicChildAgentsVersion == 1)
                        : WorkspaceToolProfiles.FILES.equals(profile)
                        || WorkspaceToolProfiles.FILES_V3.equals(profile)
                        || WorkspaceToolProfiles.FILES_V4.equals(profile)
                        || WorkspaceToolProfiles.isPublicShell(profile))) {
            return null;
        }
        String mode = (String) row.get("selected_approval_mode");
        if (mode == null) {
            mode = (String) row.get("approval_mode");
        }
        long revision = ((Number) row.get("approval_revision")).longValue();
        if (!WorkspaceToolProfiles.supportsApprovalMode(mode)
                || revision < 0 || revision > 9_007_199_254_740_991L) {
            throw JournalStoreRows.conflict("approval_selection_conflict", "The approval selection is invalid.");
        }
        Map<String, Object> result = new LinkedHashMap<>(Map.of("mode", mode, "revision", revision));
        if (row.get("permission_rules_json") != null) {
            try {
                var rules = harnessRules.nonEmptyPermissionRules(harnessRules.permissionRules(
                        JournalStoreRows.JSON.readValue((String) row.get("permission_rules_json"), Map.class)));
                if (rules != null) {
                    result.put("permissionRules", rules);
                }
            } catch (IOException | IllegalArgumentException invalid) {
                throw JournalStoreRows.conflict("approval_selection_conflict", "The permission rules are invalid.");
            }
        }
        return result;
    }

    void authorizeNewLifecycleDispatch(String tenantId, String sessionId,
            RuntimeLifecycleAuthority authority,
            byte[] recordBytes, Function<String, StoredResource> reader) {
        boolean v2 = authority != null && jdbc.queryForObject(
                                        "SELECT lifecycle_protocol_version FROM ma_operation WHERE"
                                            + " operation_kind IN ('CLOSE', 'ARCHIVE', 'DELETE')"
                                            + " AND tenant_id = ? AND session_id = ? AND"
                                            + " operation_id = ?", Integer.class,
                tenantId, sessionId, authority.operationId()) == 2;
        boolean resourcePhase = v2 && JdbcWorkspaceLifecycleStore.resourceClaim(jdbc, tenantId, sessionId, authority);
        if (authority != null && extensionRecords.hasNewLifecycleDispatch(tenantId, sessionId, recordBytes,
                reader, v2, resourcePhase)) {
            if (lifecycleExecution == null || lifecycleSessions == null) {
                throw WorkspaceLifecycleStore.blocked("workspace_lifecycle_protocol_unavailable");
            }
            try {
                lifecycleExecution.authorizeLifecycle(lifecycleSessions.requireSession(tenantId, sessionId), authority);
            } catch (RuntimeBrokerException refusal) {
                if (refusal.getStatusCode() == 409 && "workspace_unavailable".equals(refusal.getCode())) {
                    throw WorkspaceLifecycleStore.blocked(
                            "workspace_lifecycle_authorization_revoked");
                }
                if (refusal.getStatusCode() == 409) {
                    throw new ManagedAgentException(409, refusal.getCode(), refusal.getMessage());
                }
                throw refusal;
            }
        }
    }
}
