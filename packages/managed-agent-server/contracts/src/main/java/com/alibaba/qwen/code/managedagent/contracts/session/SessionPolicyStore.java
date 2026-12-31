package com.alibaba.qwen.code.managedagent.contracts.session;

import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellApprovalChangeResult;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellApprovalSelection;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelChangeResult;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelContext;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelOption;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelSelection;
import com.alibaba.qwen.code.managedagent.model.DirectModelSelection;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnModelSelection;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnSelection;
import com.fasterxml.jackson.databind.JsonNode;

import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Per-Session policy selection and management guards: model, approval,
 * MCP and extension configuration.
 */
public interface SessionPolicyStore {
    default String requireIdleForUserShell(String tenantId, String sessionId, String executionId) {
        throw new UnsupportedOperationException("User Shell is unavailable");
    }

    public default Map<String, WebShellModelContext> findModelContexts(
            String tenantId, List<String> sessionIds) {
        return Map.of();
    }

    public default List<WebShellModelOption> modelOptions() { return List.of(); }

    public default List<WebShellModelOption> modelOptions(String tenantId, String actorId) {
        return modelOptions();
    }

    public default List<WebShellModelOption> modelOptions(
            String tenantId, String actorId, boolean hostModelCatalogSupported, boolean modelReasoningSupported) {
        return modelOptions(tenantId, actorId);
    }

    public default Map<String, WebShellModelSelection> findModelSelections(
            String tenantId, List<String> sessionIds) { return Map.of(); }

    public default WebShellModelChangeResult changeSessionModel(String tenantId, String actorId,
            String sessionId, String key, String digest, String modelId, long expectedRevision,
            boolean supported) {
        throw new UnsupportedOperationException("Model selection is unavailable");
    }

    public default WebShellModelChangeResult changeSessionModel(String tenantId, String actorId,
            String sessionId, String key, String digest, String modelId, long expectedRevision,
            boolean supported, String reasoningEffort, boolean reasoningEffortSupported,
            boolean hostModelCatalogSupported, boolean modelReasoningSupported) {
        if (reasoningEffort != null) {
            throw new UnsupportedOperationException("Reasoning effort selection is unavailable");
        }
        return changeSessionModel(tenantId, actorId, sessionId, key, digest, modelId, expectedRevision, supported);
    }

    /** Applies a selection that the embedding host made for {@code actorId}, without a catalog check. */
    public default WebShellModelChangeResult changeSessionModelDirectly(String tenantId, String actorId,
            String sessionId, String key, String digest, DirectModelSelection selection, long expectedRevision,
            boolean supported) {
        throw new UnsupportedOperationException("Direct model selection is unavailable");
    }

    public default Map<String, WebShellApprovalSelection> findApprovalSelections(
            String tenantId, List<String> sessionIds) { return Map.of(); }

    public default boolean supportsPlanMode(SessionRecord session) { return false; }

    /**
     * Sessions belonging to {@code tenantId} that support Plan mode.
     * {@code childLineages} is the caller's child-lineage map for the same
     * sessions, keyed by session id; callers must not mix tenants in one call.
     */
    public default Set<String> planModeSupportedSessions(String tenantId,
            List<SessionRecord> sessions,
            Map<String, SessionLineage> childLineages) {
        Set<String> supported = new HashSet<>();
        for (SessionRecord session : sessions) {
            if (tenantId.equals(session.tenantId()) && supportsPlanMode(session)) {
                supported.add(session.sessionId());
            }
        }
        return Set.copyOf(supported);
    }

    public default boolean hasMcpServers(SessionRecord session) { return false; }

    /**
     * Resolved tool profile of a prospective workspace creation, or null when
     * the Workspace can never admit extension pins (external storage).
     * Read-only: takes no Workspace locks, so an omitted default selection
     * keeps its tenant-scan lock order until admission.
     */
    public default String creationToolProfile(String tenantId, String actorId,
            String agentId, String requestedRevision, String workspaceId) {
        return null;
    }

    public default SessionRecord requireMcpManagement(String tenantId, String actorId, String sessionId, String operationId) {
        throw new UnsupportedOperationException("MCP management is unavailable");
    }

    public default void requireMcpSettingsCommit(String tenantId, String workspaceId, String sessionId) {
        throw new UnsupportedOperationException("MCP management is unavailable");
    }

    public default SessionRecord requireExtensionManagement(String tenantId, String actorId, String sessionId, String operationId, boolean mutation) {
        throw new UnsupportedOperationException("Extension management is unavailable");
    }

    public default boolean canApplyExtensions(SessionRecord session) { return false; }

    public default void requireConfigurationCommit(String tenantId, String workspaceId, String sessionId, JsonNode body) {
        throw new UnsupportedOperationException("Extension management is unavailable");
    }

    public default Set<String> findApprovalOwners(String tenantId, String actorId,
            List<String> sessionIds) { return Set.of(); }

    public default WebShellApprovalChangeResult changeSessionApproval(String tenantId, String actorId,
            String sessionId, String key, String digest, String mode, long expectedRevision,
            boolean supported, boolean agentDefinitionSupported) {
        throw new UnsupportedOperationException("Approval selection is unavailable");
    }

    public default WebShellApprovalSelection findTurnApprovalSelection(String tenantId, String sessionId,
            String promptId) { return null; }

    public default WebShellApprovalChangeResult changeSessionApproval(String tenantId, String actorId,
            String sessionId, String key, String digest, String mode, long expectedRevision,
            boolean supported, boolean agentDefinitionSupported, Boolean planMode, boolean planModeSupported) {
        if (planMode != null) {
            throw new UnsupportedOperationException("Plan mode is unavailable");
        }
        return changeSessionApproval(tenantId, actorId, sessionId, key, digest, mode, expectedRevision,
                supported, agentDefinitionSupported);
    }

    public default WebShellApprovalChangeResult changeSessionApproval(String tenantId, String actorId,
            String sessionId, String key, String digest, String mode, long expectedRevision,
            boolean supported, boolean agentDefinitionSupported, Boolean planMode, boolean planModeSupported,
            boolean liveSupported, Map<String, List<String>> permissionRules, boolean rulesSupported,
            boolean autoSupported) {
        return changeSessionApproval(tenantId, actorId, sessionId, key, digest, mode, expectedRevision,
                supported, agentDefinitionSupported, planMode, planModeSupported, liveSupported,
                permissionRules, rulesSupported, autoSupported, false);
    }

    public default WebShellApprovalChangeResult changeSessionApproval(String tenantId, String actorId,
            String sessionId, String key, String digest, String mode, long expectedRevision,
            boolean supported, boolean agentDefinitionSupported, Boolean planMode, boolean planModeSupported,
            boolean liveSupported, Map<String, List<String>> permissionRules, boolean rulesSupported,
            boolean autoSupported, boolean externalShellFullApprovalSupported) {
        if (permissionRules != null || "auto".equals(mode)) {
            throw new UnsupportedOperationException("Extended approval policy is unavailable");
        }
        return changeSessionApproval(tenantId, actorId, sessionId, key, digest, mode, expectedRevision,
                supported, agentDefinitionSupported, planMode, planModeSupported, liveSupported);
    }

    public default WebShellModelSelection findTurnModelSelection(String tenantId, String sessionId,
            String promptId) { return null; }

    public default TurnSelection findTurnSelection(String tenantId, String sessionId, String promptId) {
        return new TurnSelection(findTurnModelSnapshot(tenantId, sessionId, promptId), null);
    }

    public default TurnModelSelection findTurnModelSnapshot(String tenantId, String sessionId,
            String promptId) {
        WebShellModelSelection selection = findTurnModelSelection(tenantId, sessionId, promptId);
        return selection == null ? null : new TurnModelSelection(
                selection.modelId(), selection.revision(), selection.reasoningEffort(), null, null, false);
    }

    public default TurnModelSelection findSessionModelSnapshot(String tenantId, String sessionId) {
        WebShellModelSelection selection = findModelSelections(tenantId, List.of(sessionId)).get(sessionId);
        return selection == null || selection.modelId() == null ? null : new TurnModelSelection(
                selection.modelId(), selection.revision(), selection.reasoningEffort(), null, null, false);
    }

    public default WebShellApprovalChangeResult changeSessionApproval(String tenantId, String actorId,
            String sessionId, String key, String digest, String mode, long expectedRevision,
            boolean supported, boolean agentDefinitionSupported, Boolean planMode, boolean planModeSupported,
            boolean liveSupported) {
        return changeSessionApproval(tenantId, actorId, sessionId, key, digest, mode, expectedRevision,
                supported, agentDefinitionSupported, planMode, planModeSupported);
    }
}
