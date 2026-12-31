package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.catalog.AgentDefinitionExtensions;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ChildActorId;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.jdbc.core.JdbcTemplate;

import java.time.Clock;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;

/**
 * The child-Session admission arm, split out of AgentSessionAdmissions:
 * private/public child creation receipts, the child row insert and the
 * ready-child-Workspace binding check, plus the shared creation-receipt
 * command read. The SQL, lock order and verdicts are the ones the admissions
 * ran inline.
 */
final class ChildSessionAdmissions {
    private final JdbcTemplate jdbc;
    private final Clock clock;
    private final AgentStoreRows storeRows;
    private final AgentEventJournal eventJournal;
    private final AgentSessionCommands sessionCommands;
    private final ManagedExtensionRecordReader configRecords;
    private final ManagedSessionModelConfigs modelConfigs;
    private final JdbcManagedSessionSkills creationSkills;
    private final JdbcManagedAgentDefinitionStore definitions;
    private final ExtensionPackages extensionPackages;
    private final boolean workspaceFilesEnabled;
    private final JdbcManagedWorkspaceRegistry workspaces;

    ChildSessionAdmissions(JdbcTemplate jdbc, Clock clock, AgentStoreRows storeRows,
            AgentEventJournal eventJournal, AgentSessionCommands sessionCommands,
            ManagedExtensionRecordReader configRecords, ManagedSessionModelConfigs modelConfigs,
            JdbcManagedSessionSkills creationSkills, JdbcManagedAgentDefinitionStore definitions,
            ExtensionPackages extensionPackages, boolean workspaceFilesEnabled, JdbcManagedWorkspaceRegistry workspaces) {
        this.jdbc = jdbc;
        this.clock = clock;
        this.storeRows = storeRows;
        this.eventJournal = eventJournal;
        this.sessionCommands = sessionCommands;
        this.configRecords = configRecords;
        this.modelConfigs = modelConfigs;
        this.creationSkills = creationSkills;
        this.definitions = definitions;
        this.extensionPackages = extensionPackages;
        this.workspaceFilesEnabled = workspaceFilesEnabled;
        this.workspaces = workspaces;
    }

    static String childActorOf(String parentSessionId) {
        return ChildActorId.of(parentSessionId);
    }

    Admission insertChildSessionCommand(String tenantId,
            String parentSessionId, String idempotencyKey,
            String requestDigest, String title, List<Map<String, Object>> input,
            String payloadDigest, StoreModels.SessionLineage lineage) {
        return insertChildSession(tenantId, parentSessionId, idempotencyKey,
                requestDigest, title, input, payloadDigest, lineage, null, null);
    }

    Admission insertChildSessionCommand(String tenantId,
            String parentSessionId, String idempotencyKey,
            String requestDigest, String title, List<Map<String, Object>> input,
            String payloadDigest, StoreModels.SessionLineage lineage,
            String childCwdRelative) {
        if (childCwdRelative == null) {
            throw new IllegalArgumentException("An isolated child needs its Workspace directory");
        }
        return insertChildSession(tenantId, parentSessionId, idempotencyKey,
                requestDigest, title, input, payloadDigest, lineage,
                childCwdRelative, null);
    }

    Admission insertPublicChildSessionCommand(String tenantId, String parentSessionId,
            String idempotencyKey, String requestDigest, String title, List<Map<String, Object>> input,
            String payloadDigest, StoreModels.SessionLineage lineage, JsonNode snapshot) {
        return insertChildSession(tenantId, parentSessionId, idempotencyKey, requestDigest,
                title, input, payloadDigest, lineage, null, snapshot);
    }

    Admission insertChildSession(String tenantId,
            String parentSessionId, String idempotencyKey,
            String requestDigest, String title, List<Map<String, Object>> input,
            String payloadDigest, StoreModels.SessionLineage lineage,
            String childCwdRelative, JsonNode snapshot) {
        BrokerValues.requireChildRunId(lineage.parentChildRunId(), "parentChildRunId");
        WorkspaceMigrationAdmission.lockTenant(jdbc, tenantId);
        List<WorkspaceCommand> existing = findWorkspaceCommand(tenantId,
                childActorOf(parentSessionId), idempotencyKey);
        if (existing.isEmpty()) {
            WorkspaceMigrationAdmission.requireSessionOpenForAdmission(jdbc, tenantId, parentSessionId);
        }
        AgentStoreRows.LockedSessionPolicy lockedParent = storeRows.requireSessionPolicyForUpdate(tenantId,
                parentSessionId);
        SessionRecord parent = lockedParent.session();
        boolean external = parent.workspace() != null && workspaces.isExternal(parent.workspace());
        if (external && !existing.isEmpty()) {
            WorkspaceCommand receipt = existing.getFirst();
            if (!requestDigest.equals(receipt.requestDigest())) {
                throw new ManagedAgentException(409, "idempotency_conflict", "The child creation request changed.");
            }
            if (ManagedReceipts.hasExternalPackageChildAdmission(jdbc, tenantId, receipt.sessionId())) {
                return new Admission(receipt.sessionId(), receipt.turnId(), true, false);
            }
        }
        if (parent.workspace() == null || !"ACTIVE".equals(parent.status())
                || WorkspaceToolProfiles.EXTERNAL_FILES.equals(parent.toolProfile())) {
            throw new ManagedAgentException(409,
                    "child_parent_unavailable",
                    "The parent Session cannot admit a child.");
        }
        String inheritedRules = null;
        WorkspaceAttachmentAuthorizer.PackageChildProof externalPackageProof = null;
        if (external) {
            if (parent.publicChildAgentsVersion() != 1 || !WorkspaceToolProfiles.SHELL.equals(parent.toolProfile())
                    || parent.agentDefinitionDigest() == null || !ManagedReceipts.hasExternalPackageChildAdmission(jdbc, tenantId, parentSessionId)
                    || !parentSessionId.equals(lineage.parentSessionId()) || !parentSessionId.equals(lineage.rootSessionId())
                    || !idempotencyKey.equals(ManagedExtensionProjection
                            .recordKey(parentSessionId, "child_run", lineage.parentChildRunId()))
                    || lineage.depth() != 1 || childCwdRelative != null || input.isEmpty() || snapshot == null
                    || snapshot.path("version").asInt() != 2 || snapshot.path("modelRoute").has("origin")
                    || !workspaces.externalPackageChildrenAllowed(parent.workspace())) {
                throw new ManagedAgentException(409, "child_parent_unavailable", "An external package child requires its admitted root and pinned launch.");
            }
            inheritedRules = requireExternalLaunchPolicy(parent, lineage, snapshot);
        }
        if (parent.publicChildAgentsVersion() == 1) {
            if (snapshot == null || !snapshot.path("version").isIntegralNumber() || !Set.of(1, 2).contains(snapshot.path("version").asInt()) || lineage.depth() != 1
                    || childCwdRelative != null || snapshot.size() != (snapshot.path("version").asInt() == 2 ? 9 : 8)
                    || !snapshot.path("sourcePromptId").isTextual() || snapshot.path("sourcePromptId").asText().isBlank()
                    || snapshot.path("sourcePromptId").asText().length() > 144
                    || !Set.of("default", "auto-edit", "yolo").contains(snapshot.path("approvalMode").asText())
                    || !snapshot.path("approvalRevision").isIntegralNumber() || snapshot.path("approvalRevision").asLong(-1) < 0
                    || !snapshot.path("approvalRevision").canConvertToLong() || snapshot.path("approvalRevision").asLong() > 9_007_199_254_740_991L
                    || !snapshot.path("modelId").isTextual() || snapshot.path("modelId").asText().isBlank()
                    || snapshot.path("modelId").asText().length() > 128
                    || !snapshot.path("modelRevision").isIntegralNumber() || snapshot.path("modelRevision").asLong(-1) < 0
                    || !snapshot.path("modelRevision").canConvertToLong() || snapshot.path("modelRevision").asLong() > 9_007_199_254_740_991L
                    || !snapshot.has("skillsRef") || snapshot.path("modelRoute").size() != (snapshot.path("modelRoute").has("origin") ? 4 : 3)
                    || !snapshot.path("modelRoute").path("authType").isTextual()
                    || !snapshot.path("modelRoute").path("authType").asText().matches("[a-z][a-z0-9_-]{0,63}")
                    || !snapshot.path("modelRoute").path("endpointDigest").isTextual()
                    || !snapshot.path("modelRoute").path("endpointDigest").asText().matches("[a-f0-9]{64}")
                    || !snapshot.path("modelRoute").path("providerPin").isTextual()
                    || !snapshot.path("modelRoute").path("providerPin").asText().matches("[a-f0-9]{64}")) {
                throw new ManagedAgentException(409, "child_launch_snapshot_invalid", "The public child launch snapshot is invalid");
            }
            if (snapshot.path("version").asInt() == 2) {
                if (configRecords == null) {
                    throw new ManagedAgentException(409, "child_launch_snapshot_invalid", "Package agent validation is unavailable");
                }
                externalPackageProof = ManagedExtensionAgentLaunch.require(jdbc, configRecords, parent,
                        lockedParent.effectiveApprovalMode(), lockedParent.approvalRevision(),
                        snapshot, extensionPackages);
                if (external && externalPackageProof == null) {
                    throw invalidExternalLaunch();
                }
            }
            if (snapshot.path("modelRoute").has("origin")) {
                var origin = snapshot.path("modelRoute").get("origin");
                if (origin.size() != 4 || !origin.path("modelId").isTextual() || origin.path("modelId").asText().isBlank()
                        || origin.path("modelId").asText().length() > 128
                        || !origin.path("authType").isTextual()
                        || !origin.path("authType").asText().matches("[a-z][a-z0-9_-]{0,63}")
                        || !origin.path("endpointDigest").isTextual()
                        || !origin.path("endpointDigest").asText().matches("[a-f0-9]{64}")
                        || !origin.path("providerPin").isTextual()
                        || !origin.path("providerPin").asText().matches("[a-f0-9]{64}")) {
                    throw new ManagedAgentException(409, "child_launch_snapshot_invalid", "The public child model origin is invalid");
                }
            }
        } else if (snapshot != null) {
            throw new ManagedAgentException(409, "child_launch_snapshot_invalid", "The parent has no public child admission");
        }
        if (!input.isEmpty() && !workspaceFilesEnabled) {
            throw AgentSessionPolicies.workspaceExecutionUnavailable();
        }
        if (!existing.isEmpty()) {
            WorkspaceCommand command = existing.getFirst();
            if (!command.requestDigest().equals(requestDigest)) {
                throw new ManagedAgentException(409,
                        "idempotency_conflict",
                        "The idempotency key was reused with different content.");
            }
            return new Admission(command.sessionId(), command.turnId(), true,
                    false);
        }
        // The terminal truth fence: the relay can give up on a stalled
        // creation and commit the run's terminal verdict (creation_failed
        // among them), then retire — while a lease-losing worker that
        // paused before this call is about to mint the Session anyway.
        // The row lock serializes that verdict against this read, so a
        // settled record refuses the mint inside its own transaction —
        // addressed by the parent's launch row's unique business key, which
        // is the same key the idempotent admission derives, so the
        // locking read never becomes a cross-tenant table scan under
        // REPEATABLE READ.
        List<String> runState = jdbc.query("SELECT task_state FROM"
                + " ma_session_record"
                + " WHERE tenant_id = ? AND session_id = ? AND domain = 'child_run' AND record_id = ?"
                + " FOR UPDATE",
                (result, row) -> result.getString(1), tenantId, parentSessionId,
                lineage.parentChildRunId());
        if (!runState.isEmpty()
                && ("completed".equals(runState.getFirst())
                        || "failed".equals(runState.getFirst())
                        || "cancelled".equals(runState.getFirst()))) {
            throw new ManagedAgentException(409, "child_run_settled",
                    "The child run already settled; creation owes no more Session.");
        }
        // A child bound to a snapshot reads with the read-only profile
        // whatever its parent's is (#13753 I3): the mode comes from the row
        // this transaction locks, so no caller can bind a snapshot copy to
        // a profile that writes. Only the profile differs from the parent.
        String toolProfile = null;
        if (childCwdRelative != null
                && JdbcChildWorkspaceStore.SNAPSHOT.equals(requireReadyChildWorkspace(
                        tenantId, parentSessionId, lineage.parentChildRunId(),
                        parent.workspace(), childCwdRelative))) {
            toolProfile = WorkspaceToolProfiles.READ;
        }
        long now = clock.millis();
        String sessionId = UUID.randomUUID().toString();
        String turnId = input.isEmpty() ? null : AgentStoreRows.publicId("turn");
        String promptId = input.isEmpty() ? null : UUID.randomUUID().toString();
        jdbc.update("INSERT INTO ma_session (tenant_id,"
                        + " session_id, agent_id, agent_revision,"
                        + " agent_definition_digest, title,"
                        + " status, gmt_create, gmt_modified, workspace_id,"
                        + " workspace_generation, workspace_storage_id,"
                        + " cwd_relative, context_config_ref,"
                        + " context_revision, workspace_config_ref,"
                        + " workspace_policy_ref, tool_profile,"
                        + " creator_actor_key, owner_actor_key, owner_only, approval_mode,"
                        + " is_ask_user_question_enabled,"
                        + " parent_session_id, root_session_id,"
                        + " parent_child_run_id, child_depth)"
                        + " SELECT tenant_id, ?, agent_id,"
                        + " agent_revision, agent_definition_digest,"
                        + " ?, 'ACTIVE', ?, ?,"
                        + " workspace_id, workspace_generation,"
                        + " workspace_storage_id, "
                        + (childCwdRelative == null ? "cwd_relative" : "?")
                        + ", context_config_ref, context_revision,"
                        + " workspace_config_ref, workspace_policy_ref, "
                        + (toolProfile == null ? "tool_profile" : "?")
                        + ", creator_actor_key, COALESCE(owner_actor_key, creator_actor_key), owner_only, approval_mode,"
                        + " is_ask_user_question_enabled,"
                        + " ?, ?, ?, ?"
                        + " FROM ma_session"
                        + " WHERE tenant_id = ? AND session_id = ?",
                childInsertArgs(sessionId, title, now, childCwdRelative,
                        toolProfile, lineage, tenantId, parentSessionId));
        jdbc.update("INSERT INTO ma_event_stream"
                        + " (tenant_id, session_id, stream_kind, stream_id,"
                        + " covered_sequence, gmt_modified) VALUES"
                        + " (?, ?, 'SESSION', '', 0, ?)",
                tenantId, sessionId, now);
        if (parent.modelConfigDigest() != null) {
            if (modelConfigs == null) {
                throw new ManagedAgentException(409, "model_config_unavailable", "The Session model configuration is unavailable.");
            }
            modelConfigs.inherit(tenantId, parentSessionId, sessionId);
        }
        if (snapshot != null) {
            String mode = snapshot.path("approvalMode").asText();
            String childModelId = snapshot.path("modelId").asText();
            Long childContextWindow = null;
            String childReasoningEfforts = null;
            int childHostCatalog = 0;
            String childReasoningEffort = null;
            String childReasoning = null;
            if (parent.modelConfigDigest() == null) {
                String sourcePromptId = snapshot.path("sourcePromptId").asText();
                var sourceRows = jdbc.query("SELECT model_id, model_context_window, model_reasoning_efforts,"
                        + " is_host_catalog_model, reasoning_effort, model_reasoning FROM ma_turn"
                        + " WHERE tenant_id = ? AND session_id = ? AND prompt_id = ?",
                        (row, index) -> {
                            long window = row.getLong("model_context_window");
                            Long contextWindow = row.wasNull() ? null : window;
                            return new Object[] {
                                row.getString("model_id"),
                                contextWindow,
                                row.getString("model_reasoning_efforts"),
                                row.getInt("is_host_catalog_model"),
                                row.getString("reasoning_effort"),
                                row.getString("model_reasoning")
                            };
                        }, tenantId, parentSessionId, sourcePromptId);
                if (sourceRows.isEmpty()) {
                    sourceRows = jdbc.query("SELECT model_id, model_context_window, model_reasoning_efforts,"
                            + " is_host_catalog_model, reasoning_effort, model_reasoning FROM ma_session"
                            + " WHERE tenant_id = ? AND session_id = ?",
                            (row, index) -> {
                                long window = row.getLong("model_context_window");
                                Long contextWindow = row.wasNull() ? null : window;
                                return new Object[] {
                                    row.getString("model_id"),
                                    contextWindow,
                                    row.getString("model_reasoning_efforts"),
                                    row.getInt("is_host_catalog_model"),
                                    row.getString("reasoning_effort"),
                                    row.getString("model_reasoning")
                                };
                            }, tenantId, parentSessionId);
                }
                var origin = snapshot.path("modelRoute").path("origin");
                String sourceModelId = origin.isMissingNode() ? childModelId : origin.path("modelId").asText();
                if (!sourceRows.isEmpty() && sourceModelId.equals(sourceRows.getFirst()[0])) {
                    if (origin.isMissingNode()) {
                        childContextWindow = (Long) sourceRows.getFirst()[1];
                        childReasoningEfforts = (String) sourceRows.getFirst()[2];
                        childHostCatalog = (Integer) sourceRows.getFirst()[3];
                    }
                    // The child's provider pin was captured with the source Turn's effort and declaration applied.
                    childReasoningEffort = (String) sourceRows.getFirst()[4];
                    childReasoning = (String) sourceRows.getFirst()[5];
                }
            }
            jdbc.update("UPDATE ma_session SET public_child_agents_version=1, external_package_child_proof_json=?,"
                            + " approval_mode=?, selected_approval_mode=?,"
                            + " approval_revision=?, permission_rules_json=?, model_id=?, model_revision=1,"
                            + " model_context_window=?, model_reasoning_efforts=?, is_host_catalog_model=?,"
                            + " reasoning_effort=?, model_reasoning=?"
                            + " WHERE tenant_id=? AND session_id=?",
                    external ? externalPackageProof.toJson() : null, mode, inheritedRules == null ? null : mode,
                    inheritedRules == null ? 0 : 1, inheritedRules,
                    childModelId, childContextWindow, childReasoningEfforts, childHostCatalog, childReasoningEffort,
                    childReasoning, tenantId, sessionId);
        }
        if (turnId != null) {
            sessionCommands.insertTurn(tenantId, sessionId, turnId, promptId, input,
                    payloadDigest, now);
            SideQueryConversation.mainInputAccepted(jdbc, tenantId, sessionId);
        }
        ManagedReceipts.insertCreation(jdbc, tenantId,
                ManagedWorkspaceRegistry.actorKey(tenantId, childActorOf(parentSessionId)),
                idempotencyKey, requestDigest, sessionId, turnId, now);
        if (external) {
            ManagedReceipts.pinExternalPackageChildAdmission(jdbc, tenantId, sessionId);
        }
        var inheritedSkills = snapshot == null ? creationSkills.snapshot(tenantId, parentSessionId)
                : creationSkills.fromLaunchReference(tenantId, parentSessionId, snapshot.path("skillsRef"));
        boolean parentDefinitionHasLoop = toolProfile != null
                && parent.agentDefinitionDigest() != null
                && AgentDefinitionExtensions.skills(definitions.pinnedContent(parent).get("skills"), true).stream()
                        .anyMatch(skill -> ManagedLoopSkill.NAME.equals(skill.get("name")));
        boolean parentServerLoop = creationSkills.serverLoopInjected(tenantId, parentSessionId);
        boolean childServerLoop = toolProfile == null && parentServerLoop;
        Optional.ofNullable(ManagedLoopSkill.childCatalog(inheritedSkills, toolProfile, parentDefinitionHasLoop, parentServerLoop))
                .ifPresent(skills -> creationSkills.save(tenantId, sessionId, skills, childServerLoop));
        eventJournal.appendEvent(tenantId, sessionId, null, "session.created",
                Map.of("sessionId", sessionId), false, null, now);
        if (turnId != null) {
            eventJournal.appendEvent(tenantId, sessionId, turnId, "turn.accepted",
                    AgentEventJournal.acceptedData(turnId, input), false, null, now);
        }
        return new Admission(sessionId, turnId, false, true);
    }

    static Object[] childInsertArgs(String sessionId, String title,
            long now, String childCwdRelative, String toolProfile,
            StoreModels.SessionLineage lineage, String tenantId,
            String parentSessionId) {
        List<Object> args = new ArrayList<>(List.of(sessionId, title, now, now));
        if (childCwdRelative != null) {
            args.add(childCwdRelative);
        }
        if (toolProfile != null) {
            args.add(toolProfile);
        }
        args.addAll(List.of(lineage.parentSessionId(), lineage.rootSessionId(),
                lineage.parentChildRunId(), lineage.depth(), tenantId,
                parentSessionId));
        return args.toArray();
    }

    /**
     * Decision 13 of the isolation slice: an isolated child binds only to a ready, unfinished child
     * Workspace prepared from the parent's current Workspace and storage. The locking read
     * serializes the creation against a finish request, which locks the same row. Answers
     * the row's mode (#13753 I3), which its operation's request fixed when it was admitted.
     */
    String requireReadyChildWorkspace(String tenantId,
            String parentSessionId, String childRunId, ContextBinding parent,
            String childCwdRelative) {
        List<Boolean> ready =
                jdbc.query(
                        "SELECT child_state AS state, finish_request, parent_workspace_id AS"
                            + " workspace_id, workspace_generation, storage_id, child_cwd_relative"
                            + " FROM ma_workspace WHERE workspace_kind = 'CHILD_GIT' AND"
                            + " parent_session_id = ? AND child_run_id = ? AND tenant_id = ? FOR"
                            + " UPDATE",
                        (row, index) ->
                                "ready".equals(row.getString("state"))
                                        && row.getString("finish_request") == null
                                        && parent.getWorkspaceId()
                                                .equals(row.getString("workspace_id"))
                                        && parent.getWorkspaceGeneration()
                                                == row.getLong("workspace_generation")
                                        && parent.getStorageId().equals(row.getString("storage_id"))
                                        && childCwdRelative.equals(
                                                row.getString("child_cwd_relative")),
                        parentSessionId,
                        childRunId,
                        tenantId);
        if (ready.size() != 1 || !ready.getFirst()) {
            throw new ManagedAgentException(409, "child_workspace_not_ready",
                    "The child run's Workspace is not ready to bind a child Session.");
        }
        // The request is written once, when the row is admitted, so the
        // locked row's mode needs no lock of its own.
        List<String> requests = jdbc.queryForList("SELECT o.request_json FROM ma_workspace w"
                        + " JOIN ma_operation o ON o.tenant_id = w.tenant_id"
                        + " AND o.operation_id = w.child_workspace_id AND o.operation_kind = 'CHILD_WORKSPACE'"
                        + " WHERE w.workspace_kind = 'CHILD_GIT' AND w.parent_session_id = ?"
                        + " AND w.child_run_id = ? AND w.tenant_id = ?",
                String.class, parentSessionId, childRunId, tenantId);
        if (requests.size() != 1) {
            throw new ManagedAgentException(409, "child_workspace_not_ready",
                    "The child run's Workspace is not ready to bind a child Session.");
        }
        return JdbcChildWorkspaceStore.workspaceMode(requests.getFirst());
    }

    private String requireExternalLaunchPolicy(SessionRecord parent, StoreModels.SessionLineage lineage, JsonNode snapshot) {
        if (configRecords == null) {
            throw invalidExternalLaunch();
        }
        JsonNode run = configRecords.findRecord(parent.tenantId(), parent.sessionId(), "child_run", lineage.parentChildRunId())
                .orElseThrow(ChildSessionAdmissions::invalidExternalLaunch);
        if (!lineage.parentChildRunId().equals(run.path("childRunId").textValue())
                || !parent.sessionId().equals(run.path("rootSessionId").textValue()) || run.path("depth").asInt(-1) != 1
                || !"child_agent".equals(run.path("kind").textValue()) || !"shared".equals(run.path("workspaceMode").textValue())
                || !run.path("childSessionId").isNull()) {
            throw invalidExternalLaunch();
        }
        JsonNode envelope = configRecords.readRecordResource(parent.tenantId(), parent.sessionId(), run.required("inputRef"));
        if (!snapshot.equals(envelope.path("publicLaunch"))) {
            throw invalidExternalLaunch();
        }
        // The locked root owns the current approval revision. The source Turn owns the model pin.
        var policies = jdbc.query("SELECT s.permission_rules_json, t.model_id, t.model_revision FROM ma_session s"
                        + " JOIN ma_turn t ON t.tenant_id=s.tenant_id AND t.session_id=s.session_id"
                        + " WHERE s.tenant_id=? AND s.session_id=? AND s.parent_session_id IS NULL"
                        + " AND s.is_plan_enabled=FALSE AND t.is_plan_enabled=FALSE AND s.approval_revision=? AND t.prompt_id=?",
                (row, index) -> {
                    String model = row.getString("model_id");
                    if ((model != null && !model.equals(snapshot.path("modelId").asText()))
                            || row.getLong("model_revision") != snapshot.path("modelRevision").asLong(-1)) {
                        throw invalidExternalLaunch();
                    }
                    return row.getString("permission_rules_json");
                }, parent.tenantId(), parent.sessionId(), snapshot.path("approvalRevision").asLong(-1),
                snapshot.path("sourcePromptId").asText());
        if (policies.size() != 1) {
            throw invalidExternalLaunch();
        }
        return policies.getFirst();
    }

    private static ManagedAgentException invalidExternalLaunch() {
        return new ManagedAgentException(409, "child_launch_snapshot_invalid", "The external package launch does not match its source Turn.");
    }

    // H2 truncates bare BINARY casts; the suffix also prevents NUL-padding aliases.
    List<WorkspaceCommand> findWorkspaceCommand(String tenantId,
            String actorId, String idempotencyKey) {
        ManagedReceipts.Receipt row = ManagedReceipts.creation(jdbc, tenantId,
                ManagedWorkspaceRegistry.actorKey(tenantId, actorId), idempotencyKey);
        return row == null
                ? List.of()
                : List.of(
                        new WorkspaceCommand(
                                row.requestDigest(), row.sessionId(), row.turnId()));
    }

    record WorkspaceCommand(String requestDigest, String sessionId,
            String turnId) {
    }
}
