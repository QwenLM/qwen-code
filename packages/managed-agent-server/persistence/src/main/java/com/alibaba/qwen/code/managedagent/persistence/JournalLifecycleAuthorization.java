package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedConfigInstall;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceLifecycleStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.lang.Nullable;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.sql.Timestamp;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.function.Function;

final class JournalLifecycleAuthorization {
    private static final Set<String> IMPORT_ALLOWED_DOMAINS = Set.of(
            "session_metadata", "goal_state", "file_history", "session_source");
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
        if (jdbc.queryForList("SELECT 1 FROM ma_event_stream WHERE tenant_id = ? AND session_id = ?"
                + " AND stream_kind = 'SESSION' AND stream_id = ''", tenantId, sessionId).isEmpty()) {
            storeRows.ensureSessionRoot(tenantId, sessionId);
        } else {
            ToolPublicationRetentionStore.lockSessionRoot(jdbc, tenantId, sessionId);
        }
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

    void authorizeResourceWrite(String tenantId, String sessionId, String writerToken,
            ManagedSessionStoreModels.AuthorizeLifecycleRequest request,
            @Nullable RuntimeLifecycleAuthority authority) {
        if (authority != null) {
            JournalStoreRows.validateScope(tenantId, request.workspaceId(), sessionId);
            fencing.requireCredential(tenantId, request.workspaceId(), sessionId, writerToken);
            var root = fencing.lockRegisteredRoot(tenantId, sessionId);
            fencing.requirePlacement(root, tenantId, request.workspaceId(), sessionId, writerToken, request.writerId());
            if (SessionImportRows.hasLiveImportClaim(jdbc, tenantId, sessionId, authority)) {
                JournalStoreRows.HeadRow head = fencing.requireHeadUnderRoot(
                        root, storeRows.lockHead(tenantId, sessionId, false), tenantId, sessionId);
                storeRows.requireHeadScope(head, tenantId, request.workspaceId(), sessionId);
                fencing.requireWriter(head, request.writerId(), request.writerGeneration(),
                        writerToken, storeRows.databaseNow(), true);
                return;
            }
            if (root != null && "IMPORTING".equals(root.status())) {
                throw WorkspaceLifecycleStore.blocked("workspace_lifecycle_claim_fenced");
            }
        }
        String status = authorizeOrdinary(tenantId, sessionId, writerToken, request);
        if ("IMPORTING".equals(status)) {
            throw JournalStoreRows.conflict("managed_session_not_writable",
                    "The Session is importing and requires an active import authority.");
        }
    }

    private static final String APPROVAL_COLUMNS = ", m.session_id AS session_row_id, m.agent_id,"
            + " m.agent_definition_digest, m.tool_profile, m.workspace_id AS session_workspace_id,"
            + " m.parent_session_id, m.public_child_agents_version, m.approval_mode,"
            + " m.selected_approval_mode, m.approval_revision, m.permission_rules_json";

    private record ApprovalRow(String agentId, String agentDefinitionDigest, String toolProfile,
            String workspaceId, String parentSessionId, int publicChildAgentsVersion, String approvalMode,
            String selectedApprovalMode, long approvalRevision, String permissionRulesJson) {
    }

    private record OrdinarySnapshot(JdbcHarnessPlacementStore.SessionRoot root, JournalStoreRows.HeadRow head,
            boolean hasV2Claim, boolean configBlocked, Timestamp now, ApprovalRow approval,
            boolean openMessages) {
    }

    void authorizeOrdinaryReadOnly(String tenantId, String sessionId, String writerToken,
            ManagedSessionStoreModels.AuthorizeLifecycleRequest request) {
        if (request.kind() != null) {
            throw JournalStoreRows.invalid(
                    "Read-only authorization does not accept lifecycle or configuration kinds.");
        }
        authorizeOrdinarySnapshot(tenantId, sessionId, writerToken, request, false, false);
    }

    /**
     * Whether a user-message claim would answer nothing: the writer authorizes
     * as in {@link #authorizeOrdinaryReadOnly}, and the Session is ACTIVE with
     * no queued or claimed message, which the locked claim also answers with
     * nothing.
     */
    boolean ordinaryClaimFindsNothing(String tenantId, String sessionId, String writerToken,
            ManagedSessionStoreModels.AuthorizeLifecycleRequest request) {
        OrdinarySnapshot snapshot = authorizeOrdinarySnapshot(tenantId, sessionId, writerToken, request, false, true);
        return "ACTIVE".equals(snapshot.root().status()) && !snapshot.openMessages();
    }

    private OrdinarySnapshot authorizeOrdinarySnapshot(String tenantId, String sessionId, String writerToken,
            ManagedSessionStoreModels.AuthorizeLifecycleRequest request, boolean includeApproval,
            boolean includeQueue) {
        JournalStoreRows.validateScope(tenantId, request.workspaceId(), sessionId);
        fencing.requireCredential(tenantId, request.workspaceId(), sessionId, writerToken);
        // Pure read-only authorization reads one consistent snapshot in a single
        // statement, needing no transaction or row locks. Either row may be
        // missing, and the refusals keep the locking path's order.
        String sql = "SELECT " + ManagedSchemaProjection.SESSION_HEAD.columns("h")
                + ", " + HeadLiveness.bootLeaseColumn("h") + ", m.harness_instance_id, m.harness_owner_boot_id, m.harness_placement_epoch,"
                + " m.harness_placement_state, m.retired_at"
                + (includeApproval ? APPROVAL_COLUMNS : "")
                + ", CASE WHEN EXISTS (SELECT 1 FROM ma_operation WHERE scope_kind = 'SESSION' AND scope_id = ?"
                + " AND operation_kind IN ('CLOSE', 'ARCHIVE', 'DELETE') AND tenant_id = ? AND session_id = ?"
                + " AND lifecycle_protocol_version = 2) THEN 1 ELSE 0 END AS has_v2_claim,"
                + " CASE WHEN EXISTS (SELECT 1 FROM ma_session_record WHERE tenant_id = ? AND session_id = ?"
                + " AND record_kind = 'DOMAIN' AND domain = 'config_install' AND record_id = ?"
                + " AND settled_at IS NULL) THEN 1 ELSE 0 END AS is_config_blocked, "
                + (includeQueue ? "m.status AS session_status, CASE WHEN EXISTS (SELECT 1 FROM ma_user_message"
                        + " WHERE tenant_id = ? AND session_id = ? AND "
                        + JdbcManagedUserMessageStore.CLAIMABLE_STATES + ")"
                        + " THEN 1 ELSE 0 END AS has_open_messages, " : "")
                + ManagedSchemaTime.SQL_NOW + " AS database_now"
                + " FROM (SELECT 1 AS present) one"
                + " LEFT JOIN ma_session m ON m.tenant_id = ? AND m.session_id = ?"
                + " LEFT JOIN ma_session_head h ON h.tenant_id = ? AND h.harness_session_id = ?";
        List<Object> arguments = new ArrayList<>(List.of(ManagedSchemaKeys.identity(sessionId), tenantId, sessionId,
                tenantId, sessionId, ManagedMcpSettings.RECORD_ID));
        if (includeQueue) {
            arguments.addAll(List.of(tenantId, sessionId));
        }
        arguments.addAll(List.of(tenantId, sessionId, tenantId, sessionId));
        OrdinarySnapshot snapshot = jdbc.query(sql, (row, index) -> new OrdinarySnapshot(
                        new JdbcHarnessPlacementStore.SessionRoot(new JdbcHarnessPlacementStore.Placement(
                                tenantId, sessionId, request.workspaceId(),
                                row.getString("harness_instance_id"), row.getString("harness_owner_boot_id"),
                                row.getLong("harness_placement_epoch"), row.getString("harness_placement_state")),
                                includeQueue ? row.getString("session_status") : null, null, false,
                                row.getObject("retired_at") != null),
                        row.getString("tenant_id") == null ? null : storeRows.headMapper.mapRow(row, index),
                        row.getInt("has_v2_claim") == 1,
                        row.getInt("is_config_blocked") == 1,
                        ManagedSchemaTime.timestamp(row, "database_now"),
                        includeApproval && row.getString("session_row_id") != null
                                ? new ApprovalRow(
                                        row.getString("agent_id"),
                                        row.getString("agent_definition_digest"),
                                        row.getString("tool_profile"),
                                        row.getString("session_workspace_id"),
                                        row.getString("parent_session_id"),
                                        row.getInt("public_child_agents_version"),
                                        row.getString("approval_mode"),
                                        row.getString("selected_approval_mode"),
                                        row.getLong("approval_revision"),
                                        row.getString("permission_rules_json"))
                                : null,
                        includeQueue && row.getInt("has_open_messages") == 1),
                arguments.toArray()).getFirst();
        fencing.requirePlacement(snapshot.root(), tenantId, request.workspaceId(), sessionId,
                writerToken, request.writerId());
        if (snapshot.hasV2Claim()) {
            throw WorkspaceLifecycleStore.blocked("workspace_lifecycle_claim_fenced");
        }
        JournalStoreRows.HeadRow head = snapshot.head();
        if (head != null && !"OPEN".equals(head.phase())) {
            throw JournalStoreRows.conflict(
                    "managed_session_lifecycle_active", "Ordinary execution admission is closed.");
        }
        if (snapshot.configBlocked()) {
            throw JournalStoreRows.conflict(
                    "session_config_recovery_required",
                    "The Session configuration operation must be reconciled first.");
        }
        if (snapshot.root().retired()) {
            throw ToolPublicationRetentionStore.retired();
        }
        if (head == null || !"MANAGED_SESSION".equals(head.headKind())) {
            throw JournalStoreRows.sessionNotFound();
        }
        storeRows.requireHeadScope(head, tenantId, request.workspaceId(), sessionId);
        fencing.requireWriter(head, request.writerId(), request.writerGeneration(),
                writerToken, snapshot.now(), true);
        return snapshot;
    }

    Map<String, Object> approvalSelection(String tenantId, String sessionId, String writerToken,
            ManagedSessionStoreModels.AuthorizeLifecycleRequest request) {
        if (request.kind() != null) {
            throw JournalStoreRows.invalid("Approval queries do not accept lifecycle authority.");
        }
        ApprovalRow row = authorizeOrdinarySnapshot(tenantId, sessionId, writerToken, request, true, false).approval();
        if (row == null || row.workspaceId() == null
                || ("qwen-code".equals(row.agentId())
                        ? row.agentDefinitionDigest() != null : row.agentDefinitionDigest() == null)
                || !(WorkspaceToolProfiles.isExternal(row.toolProfile())
                        ? row.parentSessionId() == null
                                && (row.publicChildAgentsVersion() == 0
                                        || row.publicChildAgentsVersion() == 1 && "qwen-code".equals(row.agentId()))
                        : WorkspaceToolProfiles.FILES.equals(row.toolProfile())
                        || WorkspaceToolProfiles.FILES_V3.equals(row.toolProfile())
                        || WorkspaceToolProfiles.FILES_V4.equals(row.toolProfile())
                        || WorkspaceToolProfiles.isPublicShell(row.toolProfile()))) {
            return null;
        }
        String mode = row.selectedApprovalMode() != null ? row.selectedApprovalMode() : row.approvalMode();
        if (!WorkspaceToolProfiles.supportsApprovalMode(mode)
                || !WorkspaceToolProfiles.admitsExternalApprovalMode(row.toolProfile(), mode)
                || row.approvalRevision() < 0 || row.approvalRevision() > 9_007_199_254_740_991L) {
            throw JournalStoreRows.conflict("approval_selection_conflict", "The approval selection is invalid.");
        }
        Map<String, Object> result = new LinkedHashMap<>(Map.of("mode", mode, "revision", row.approvalRevision()));
        if (row.permissionRulesJson() != null) {
            try {
                var rules = harnessRules.nonEmptyPermissionRules(harnessRules.permissionRules(
                        JournalStoreRows.JSON.readValue(row.permissionRulesJson(), Map.class)));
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
        if (authority != null && SessionImportRows.hasLiveImportClaim(jdbc, tenantId, sessionId, authority)) {
            requireImportJournalRecords(recordBytes);
            return;
        }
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

    private static void requireImportJournalRecords(byte[] recordBytes) {
        for (String line : new String(recordBytes, StandardCharsets.UTF_8).split("\n")) {
            JsonNode parsed = ManagedExtensionRecordStore.parse(line);
            if (parsed == null) {
                throw new ManagedAgentException(400,
                        ManagedSessionStoreModels.ERROR_INVALID_REQUEST,
                        "Record line is not a JSON object the Session authority can read.");
            }
            JsonNode event = parsed.path("managedSession");
            String kind = event.path("kind").asText();
            JsonNode payload = event.path("payload");
            if ("input.accepted".equals(kind)
                    || "tool.intent".equals(kind)
                    || ("model.attempt".equals(kind) && "started".equals(payload.path("state").asText()))) {
                throw WorkspaceLifecycleStore.blocked("workspace_lifecycle_admission_closed");
            }
            if ("domain.committed".equals(kind)
                    && !IMPORT_ALLOWED_DOMAINS.contains(payload.path("domain").asText())) {
                throw WorkspaceLifecycleStore.blocked("workspace_lifecycle_admission_closed");
            }
        }
    }
}
