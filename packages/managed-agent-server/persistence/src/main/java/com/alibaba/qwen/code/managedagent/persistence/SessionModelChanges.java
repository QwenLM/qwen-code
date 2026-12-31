package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelChangeResult;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelSelection;
import com.alibaba.qwen.code.managedagent.model.DirectModelSelection;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnModelSelection;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.springframework.jdbc.core.JdbcTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.Arrays;
import java.util.Map;
import java.util.function.Supplier;

/** Changes the model of a Session, to a catalog entry or to a direct selection of the embedding host. */
final class SessionModelChanges {
    private final AgentSessionPolicies policies;
    private final AgentEventJournal eventJournal;
    private final AgentStoreRows storeRows;
    private final JdbcTemplate jdbc;
    private final Clock clock;
    private final JdbcManagedWorkspaceRegistry workspaces;
    private final ManagedModelCatalogStore modelCatalog;
    private final boolean workspaceFilesEnabled;

    SessionModelChanges(AgentSessionPolicies policies, AgentEventJournal eventJournal, AgentStoreRows storeRows,
            JdbcTemplate jdbc, Clock clock, JdbcManagedWorkspaceRegistry workspaces,
            ManagedModelCatalogStore modelCatalog, boolean workspaceFilesEnabled) {
        this.policies = policies;
        this.eventJournal = eventJournal;
        this.storeRows = storeRows;
        this.jdbc = jdbc;
        this.clock = clock;
        this.workspaces = workspaces;
        this.modelCatalog = modelCatalog;
        this.workspaceFilesEnabled = workspaceFilesEnabled;
    }

    WebShellModelChangeResult fromCatalog(String tenantId, String actorId, String sessionId, String key,
            String digest, String modelId, long expectedRevision, boolean supported, String reasoningEffort,
            boolean reasoningEffortSupported, boolean hostModelCatalogSupported, boolean modelReasoningSupported) {
        return change(tenantId, actorId, sessionId, key, digest, expectedRevision,
                () -> modelCatalog.resolveCatalogChange(tenantId, actorId, workspaceFilesEnabled, supported, modelId,
                        expectedRevision + 1, reasoningEffort, reasoningEffortSupported, hostModelCatalogSupported,
                        modelReasoningSupported));
    }

    WebShellModelChangeResult direct(String tenantId, String actorId, String sessionId, String key,
            String digest, DirectModelSelection selection, long expectedRevision, boolean supported) {
        return change(tenantId, actorId, sessionId, key, digest, expectedRevision,
                () -> modelCatalog.resolveDirectSelection(selection, actorId, expectedRevision + 1,
                        supported && workspaceFilesEnabled));
    }

    private WebShellModelChangeResult change(String tenantId, String actorId, String sessionId, String key,
            String digest, long expectedRevision, Supplier<ManagedModelCatalogStore.ResolvedSelection> resolve) {
        SessionRecord session = storeRows.requireSessionForUpdate(tenantId, sessionId);
        ManagedWorkspaceRegistry.requireSessionVisibility(
                session, actorId, workspaces);
        if (session.workspace() == null) {
            throw new ManagedAgentException(400, "unsupported_feature",
                    "Model selection requires a Workspace Session");
        }
        WorkspaceAccess access = workspaces.accessOf(tenantId, actorId, session.workspace().getWorkspaceId());
        if (!access.canRead()) {
            throw new ManagedAgentException(404, "session_not_found", "The Session was not found");
        }
        String scope = ManagedSchemaKeys
                .key("SET_MODEL", sessionId, actorId);
        var namespace = ManagedSchemaContract.ReceiptNamespace.SESSION_COMMAND;
        var scopeKind = ManagedSchemaContract.ReceiptScope.ACTOR;
        ManagedReceipts.Receipt replay = ManagedReceipts.find(jdbc, namespace, tenantId,
                scopeKind, scope, key, false);
        if (replay != null) {
            if (!digest.equals(replay.requestDigest())
                    || !sessionId.equals(replay.sessionId())
                    || !"SET_MODEL".equals(replay.operation())
                    || !Arrays.equals(actorId.getBytes(StandardCharsets.UTF_8),
                            replay.actorKey())) {
                throw new ManagedAgentException(409, "idempotency_conflict",
                        "The idempotency key was reused with different content");
            }
            return new WebShellModelChangeResult(sessionId,
                    ManagedSessionModelConfigs.selectionFromMap(storeRows.readMap(replay.resultJson())), true);
        }
        if (!access.atLeast(WorkspaceAccess.OPERATOR)) {
            throw new ManagedAgentException(403, "session_operation_forbidden",
                    "Only a Workspace operator may change the model");
        }
        if (session.modelConfigDigest() != null) {
            throw new ManagedAgentException(409, "model_config_immutable", "This Session has an immutable model configuration.");
        }
        var selected = resolve.get();
        TurnModelSelection model = selected.model();
        // 模型选择只影响后续受理，已受理回合继续使用自己的不可变模型快照。
        policies.requirePolicyChange(session, true);
        long current = jdbc.queryForObject("SELECT model_revision FROM ma_session WHERE tenant_id = ?"
                + " AND session_id = ?", Long.class, tenantId, sessionId);
        if (current != expectedRevision || current >= ManagedModelCatalogStore.MAX_SAFE_INTEGER) {
            throw new ManagedAgentException(409, "model_selection_conflict", "The model revision changed");
        }
        long now = clock.millis();
        jdbc.update("UPDATE ma_session SET model_id = ?, model_revision = ?, reasoning_effort = ?,"
                + " model_context_window = ?, model_reasoning_efforts = ?, is_host_catalog_model = ?,"
                + " model_reasoning = ?, model_grant_actor_key = ?, gmt_modified = ?,"
                + " version = version + 1 WHERE tenant_id = ? AND session_id = ? AND model_revision = ?",
                model.modelId(), model.revision(), model.reasoningEffort(), model.contextWindowSize(),
                ManagedModelCatalogStore.encodeReasoningEfforts(model.reasoningEfforts()), model.hostCatalog() ? 1 : 0,
                ManagedModelCatalogStore.encodeReasoning(model.reasoning()), selected.grantActor(), now,
                tenantId, sessionId, current);
        ManagedReceipts.insert(jdbc, namespace, tenantId, scopeKind, scope, key, digest,
                "SET_MODEL", actorId.getBytes(StandardCharsets.UTF_8), sessionId, null,
                "COMPLETED", session.status(), true, now);
        Map<String, Object> payload = ManagedSessionModelConfigs.selectionPayload(
                model.modelId(), model.revision(), model.reasoningEffort());
        jdbc.update("UPDATE ma_request_receipt SET result_json = ? WHERE receipt_key = ?",
                storeRows.writeJson(payload),
                ManagedSchemaKeys.receiptKey(namespace, tenantId, scopeKind, scope, key));
        ManagedModelDiagnosticProjection.clearLegacyModelContext(jdbc, tenantId, sessionId);
        ManagedModelDiagnosticProjection.invalidateModelContext(jdbc, tenantId, sessionId);
        eventJournal.appendEvent(tenantId, sessionId, null, "session.model.changed", payload, false, null, now);
        return new WebShellModelChangeResult(sessionId,
                new WebShellModelSelection(model.modelId(), model.revision(), model.reasoningEffort()), false);
    }
}
