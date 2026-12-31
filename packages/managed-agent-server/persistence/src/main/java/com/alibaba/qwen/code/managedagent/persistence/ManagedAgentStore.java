package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.event.CommittedEventPublisher;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionLifecycleStore.CwdChangeOutcome;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionLifecycleStore.TaskCancelOutcome;
import com.alibaba.qwen.code.managedagent.contracts.session.TurnOverrides;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ActionParkingMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseTimings;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellApprovalChangeResult;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelChangeResult;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionOptions;
import com.alibaba.qwen.code.managedagent.model.DirectModelSelection;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.SessionModelConfig;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.managedagent.model.StoreModels.AcceptanceVerdict;
import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.HarnessEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.MaterializationResult;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationAdmission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ParkedOperation;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ReplayWindow;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionMutation;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionMutationCommand;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionMutationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SyncRename;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.context.annotation.Lazy;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.lang.Nullable;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;

import static com.alibaba.qwen.code.managedagent.persistence.ManagedOpsAuditStore.admitSessionCreation;
import static com.alibaba.qwen.code.managedagent.persistence.ManagedOpsAuditStore.admitTurnUnderTenantThrottle;
@Repository
@Qualifier("managedAgentTransactionManager")
public class ManagedAgentStore extends ManagedAgentReadEntries implements AgentStateStore {
    private final JdbcTemplate jdbc;
    private final AgentEventJournal eventJournal;
    private final AgentMessageProjection messageProjection;
    private final MessageHandoffReader messageHandoffReader;
    private final AgentSessionPolicies sessionPolicies;
    private final SessionModelChanges sessionModels;
    private final AgentSessionCommands sessionCommands;
    private final AgentSessionQueries sessionQueries;
    private final AgentLifecycleOperations lifecycleOperations;
    private final AgentSessionAdmissions sessionAdmissions;
    private final AgentTurnExecution turnExecution;
    private final AgentTurnHandOff turnHandOff;
    private final AgentActionParking actionParking;
    private final AgentExecutionOperations executionOperations;

    public ManagedAgentStore(JdbcTemplate jdbc, ObjectMapper objectMapper, Clock clock,
            CommittedEventPublisher eventPublisher, JdbcManagedWorkspaceRegistry workspaces,
            ManagedAgentSettings properties, HarnessRules harnessRules) {
        this(jdbc, objectMapper, clock, eventPublisher, workspaces, properties, harnessRules,
                null, new JdbcManagedSessionSkills(jdbc, objectMapper, new RequestDigests(), null), null,
                null, null, null, null);
    }

    public ManagedAgentStore(JdbcTemplate jdbc, ObjectMapper objectMapper,
            Clock clock, CommittedEventPublisher eventPublisher,
            JdbcManagedWorkspaceRegistry workspaces, ManagedAgentSettings properties, HarnessRules harnessRules,
            WorktreeFiles worktreeFiles,
            JdbcManagedSessionSkills creationSkills,
            ExtensionPackages extensionPackages,
            JdbcWorkspaceLifecycleStore lifecycle, JdbcManagedAgentDefinitionStore definitions,
            JdbcSessionWorktreeStore sessionWorktrees,
            JdbcManagedExtensionRecordStore configRecords) {
        this(jdbc, objectMapper, clock, eventPublisher, workspaces, properties, harnessRules, worktreeFiles,
                creationSkills, extensionPackages, lifecycle, definitions, sessionWorktrees, configRecords, null, null, null, null);
    }

    public ManagedAgentStore(JdbcTemplate jdbc, ObjectMapper objectMapper,
            Clock clock, CommittedEventPublisher eventPublisher,
            JdbcManagedWorkspaceRegistry workspaces, ManagedAgentSettings properties, HarnessRules harnessRules,
            WorktreeFiles worktreeFiles,
            JdbcManagedSessionSkills creationSkills,
            ExtensionPackages extensionPackages,
            JdbcWorkspaceLifecycleStore lifecycle, JdbcManagedAgentDefinitionStore definitions,
            JdbcSessionWorktreeStore sessionWorktrees,
            JdbcManagedExtensionRecordStore configRecords, ManagedSessionModelConfigs modelConfigs) {
        this(jdbc, objectMapper, clock, eventPublisher, workspaces, properties, harnessRules, worktreeFiles,
                creationSkills, extensionPackages, lifecycle, definitions, sessionWorktrees, configRecords, modelConfigs, null, null, null);
    }

    public ManagedAgentStore(JdbcTemplate jdbc, ObjectMapper objectMapper,
            Clock clock, CommittedEventPublisher eventPublisher,
            JdbcManagedWorkspaceRegistry workspaces, ManagedAgentSettings properties, HarnessRules harnessRules,
            WorktreeFiles worktreeFiles, JdbcManagedSessionSkills creationSkills, ExtensionPackages extensionPackages,
            JdbcWorkspaceLifecycleStore lifecycle, JdbcManagedAgentDefinitionStore definitions,
            JdbcSessionWorktreeStore sessionWorktrees,
            JdbcManagedExtensionRecordStore configRecords, ManagedSessionModelConfigs modelConfigs,
            JdbcJournalPacks journalPacks, ManagedTracer tracer, ActionParkingMetrics actionParkingMetrics) {
        this(jdbc, objectMapper, clock, eventPublisher, workspaces, properties, harnessRules, worktreeFiles,
                creationSkills, extensionPackages, lifecycle, definitions, sessionWorktrees, configRecords,
                modelConfigs, journalPacks, tracer, actionParkingMetrics, null, null);
    }

    @Autowired
    public ManagedAgentStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc, @Qualifier("managedAgentObjectMapper") ObjectMapper objectMapper,
            @Qualifier("managedAgentClock") Clock clock, CommittedEventPublisher eventPublisher,
            JdbcManagedWorkspaceRegistry workspaces, ManagedAgentSettings properties, HarnessRules harnessRules,
            WorktreeFiles worktreeFiles, JdbcManagedSessionSkills creationSkills, ExtensionPackages extensionPackages,
            @Nullable JdbcWorkspaceLifecycleStore lifecycle, @Nullable JdbcManagedAgentDefinitionStore definitions,
            @Nullable JdbcSessionWorktreeStore sessionWorktrees,
            @Lazy @Nullable ManagedExtensionRecordReader configRecords, ManagedSessionModelConfigs modelConfigs,
            @Nullable JdbcJournalPacks journalPacks, @Nullable ManagedTracer tracer, @Nullable ActionParkingMetrics actionParkingMetrics,
            @Qualifier("managedAgentTransactionManager") @Nullable PlatformTransactionManager transactionManager,
            @Nullable ToolPublicationObjectStore objects) {
        this(new ManagedStoreAssembly(jdbc, objectMapper, clock, eventPublisher, workspaces, properties, harnessRules,
                worktreeFiles, creationSkills, extensionPackages, lifecycle, definitions,
                sessionWorktrees, configRecords, modelConfigs, journalPacks, tracer, actionParkingMetrics,
                transactionManager, objects));
    }

    private ManagedAgentStore(ManagedStoreAssembly assembly) {
        super(assembly.sessionCommands(), assembly.sessionQueries(), assembly.sessionContentSearch(),
                assembly.eventJournal(),
                assembly.messageProjection(), assembly.turnExecution(), assembly.turnHandOff(), assembly.storeRows(),
                assembly.turnPhaseTimings(), assembly.sessionPolicies(), assembly.lifecycleOperations(),
                assembly.executionOperations(), assembly.turnSettings());
        this.jdbc = assembly.jdbc();
        this.eventJournal = assembly.eventJournal();
        this.messageProjection = assembly.messageProjection();
        this.messageHandoffReader = assembly.messageHandoffReader();
        this.sessionPolicies = assembly.sessionPolicies();
        this.sessionModels = assembly.sessionModels();
        this.sessionCommands = assembly.sessionCommands();
        this.sessionQueries = assembly.sessionQueries();
        this.lifecycleOperations = assembly.lifecycleOperations();
        this.sessionAdmissions = assembly.sessionAdmissions();
        this.turnExecution = assembly.turnExecution();
        this.turnHandOff = assembly.turnHandOff();
        this.actionParking = assembly.actionParking();
        this.executionOperations = assembly.executionOperations();
    }

    @Override @Transactional
    public Admission insertSessionCommand(String tenantId, String actorId, String operation, String idempotencyKey, String requestDigest,
            String agentId, String requestedRevision, String title, List<Map<String, Object>> input, String payloadDigest) {
        return admitSessionCreation(jdbc, tenantId, input, () -> sessionAdmissions.insertSessionCommand(tenantId, actorId, operation, idempotencyKey, requestDigest, agentId, requestedRevision, title, input, payloadDigest, null, null, true));
    }

    @Override @Transactional
    public Admission insertSessionCommand(String tenantId, String actorId, String operation, String idempotencyKey, String requestDigest,
            String agentId, String requestedRevision, String title, List<Map<String, Object>> input, String payloadDigest, SessionModelConfig modelConfig) {
        return admitSessionCreation(jdbc, tenantId, input, () -> sessionAdmissions.insertSessionCommand(tenantId, actorId, operation, idempotencyKey, requestDigest, agentId, requestedRevision, title, input, payloadDigest, modelConfig, null, true));
    }

    @Override @Transactional
    public Admission insertSessionCommand(String tenantId, String actorId, String operation, String idempotencyKey, String requestDigest,
            String agentId, String requestedRevision, String title, List<Map<String, Object>> input, String payloadDigest, SessionModelConfig modelConfig, String memoryStoreId) {
        return admitSessionCreation(jdbc, tenantId, input, () -> sessionAdmissions.insertSessionCommand(tenantId, actorId, operation, idempotencyKey, requestDigest, agentId, requestedRevision, title, input, payloadDigest, modelConfig, memoryStoreId, true));
    }

    @Override @Transactional
    public Admission insertSessionCommand(String tenantId, String actorId, String operation, String idempotencyKey, String requestDigest,
            String agentId, String requestedRevision, String title, List<Map<String, Object>> input, String payloadDigest, SessionModelConfig modelConfig, String memoryStoreId, boolean askUserQuestionEnabled,
            String hostInstructions, List<String> disabledSkills) {
        return admitSessionCreation(jdbc, tenantId, input, () -> turnSettings().created(tenantId, sessionAdmissions.insertSessionCommand(tenantId, actorId, operation, idempotencyKey, requestDigest, agentId, requestedRevision, title, input, payloadDigest, modelConfig, memoryStoreId, askUserQuestionEnabled), hostInstructions, disabledSkills));
    }

    @Override
    @Transactional
    public Admission insertWorkspaceSessionCommand(SessionCreationCommand command) {
        return admitSessionCreation(jdbc, command.tenantId(), command.input(), () -> turnSettings().created(command, sessionAdmissions.insertWorkspaceSessionCommand(command)));
    }

    @Transactional
    public Admission insertInternalTeamLeadSessionCommand(String tenantId,
            String actorId, String idempotencyKey, String requestDigest,
            String title, WorkspaceSelection selection) {
        return sessionAdmissions.insertInternalTeamLeadSessionCommand(tenantId, actorId, idempotencyKey, requestDigest, title, selection);
    }

    @Override
    public Optional<Admission> findWorkspaceCreateReplay(String tenantId, String actorId, String idempotencyKey, String requestDigest) {
        return sessionAdmissions.findWorkspaceCreateReplay(tenantId, actorId, idempotencyKey, requestDigest);
    }

    @Override
    @Transactional
    public Admission replayWorkspaceSessionCommand(String tenantId, String actorId, String idempotencyKey, String requestDigest) {
        return sessionAdmissions.replayWorkspaceSessionCommand(tenantId, actorId, idempotencyKey, requestDigest);
    }

    @Override
    @Transactional
    public Admission insertChildSessionCommand(String tenantId,
            String parentSessionId, String idempotencyKey,
            String requestDigest, String title, List<Map<String, Object>> input,
            String payloadDigest, StoreModels.SessionLineage lineage) {
        return admitSessionCreation(jdbc, tenantId, input, () -> turnSettings().createdChild(tenantId, sessionAdmissions.insertChildSessionCommand(tenantId, parentSessionId, idempotencyKey, requestDigest, title, input, payloadDigest, lineage), lineage));
    }

    @Override
    @Transactional
    public Admission insertChildSessionCommand(String tenantId,
            String parentSessionId, String idempotencyKey,
            String requestDigest, String title, List<Map<String, Object>> input,
            String payloadDigest, StoreModels.SessionLineage lineage,
            String childCwdRelative) {
        return admitSessionCreation(jdbc, tenantId, input, () -> turnSettings().createdChild(tenantId, sessionAdmissions.insertChildSessionCommand(tenantId, parentSessionId, idempotencyKey, requestDigest, title, input, payloadDigest, lineage, childCwdRelative), lineage));
    }

    @Override
    @Transactional
    public Admission insertPublicChildSessionCommand(String tenantId, String parentSessionId,
            String idempotencyKey, String requestDigest, String title, List<Map<String, Object>> input,
            String payloadDigest, StoreModels.SessionLineage lineage, JsonNode snapshot) {
        return admitSessionCreation(jdbc, tenantId, input, () -> turnSettings().createdChild(tenantId, sessionAdmissions.insertPublicChildSessionCommand(tenantId, parentSessionId, idempotencyKey, requestDigest, title, input, payloadDigest, lineage, snapshot), lineage));
    }

    @Override
    @Transactional
    public Admission replayChildSessionCommand(String tenantId,
            String parentSessionId, String idempotencyKey,
            String requestDigest) {
        return sessionAdmissions.replayChildSessionCommand(tenantId, parentSessionId, idempotencyKey, requestDigest);
    }

    @Override
    @Transactional
    public WebShellSessionOptions workspaceSessionOptions(
            String tenantId, String agentId) {
        return sessionPolicies.workspaceSessionOptions(tenantId, agentId);
    }

    @Override
    @Transactional
    public String requireIdleForUserShell(String tenantId, String sessionId, String executionId) {
        return UserShellAdmission.requireIdleForUserShell(sessionPolicies, tenantId, sessionId, executionId);
    }

    @Override
    @Transactional
    public SessionRecord requireMcpManagement(String tenantId, String actorId, String sessionId, String operationId) {
        return sessionPolicies.requireMcpManagement(tenantId, actorId, sessionId, operationId);
    }

    @Override
    @Transactional(propagation = Propagation.MANDATORY)
    public void requireMcpSettingsCommit(String tenantId, String workspaceId, String sessionId) {
        sessionPolicies.requireMcpSettingsCommit(tenantId, workspaceId, sessionId);
    }

    @Override
    @Transactional
    public SessionRecord requireExtensionManagement(String tenantId, String actorId, String sessionId, String operationId, boolean mutation) {
        return sessionPolicies.requireExtensionManagement(tenantId, actorId, sessionId, operationId, mutation);
    }

    @Override
    @Transactional(propagation = Propagation.MANDATORY)
    public void requireConfigurationCommit(String tenantId, String workspaceId, String sessionId, JsonNode body) {
        sessionPolicies.requireConfigurationCommit(tenantId, workspaceId, sessionId, body);
    }

    @Transactional
    public Admission insertTurnCommand(String tenantId, String operation, String idempotencyKey, String requestDigest,
            String sessionId, List<Map<String, Object>> input, String payloadDigest) {
        return insertTurnCommand(tenantId, operation, idempotencyKey, requestDigest, sessionId, input, payloadDigest, null, TurnOverrides.NONE);
    }

    @Transactional
    public Admission insertTurnCommand(String tenantId, String operation, String idempotencyKey, String requestDigest,
            String sessionId, List<Map<String, Object>> input, String payloadDigest, String actorId) {
        return insertTurnCommand(tenantId, operation, idempotencyKey, requestDigest, sessionId, input, payloadDigest, actorId, TurnOverrides.NONE);
    }

    @Override
    @Transactional
    public Admission insertTurnCommand(String tenantId, String operation, String idempotencyKey, String requestDigest, String sessionId,
            List<Map<String, Object>> input, String payloadDigest, String actorId, TurnOverrides overrides) {
        return admitTurnUnderTenantThrottle(jdbc, tenantId, () -> turnSettings().admitted(tenantId, sessionCommands.insertTurnCommand(tenantId, operation, idempotencyKey, requestDigest, sessionId, input, payloadDigest, actorId), overrides));
    }

    @Transactional
    public Admission insertCancelCommand(String tenantId, String operation, String idempotencyKey, String requestDigest,
            String sessionId, String turnId) {
        return sessionCommands.insertCancelCommand(tenantId, operation, idempotencyKey, requestDigest, sessionId, turnId, null);
    }

    @Transactional
    public Admission insertCancelCommand(String tenantId, String operation,
            String idempotencyKey, String requestDigest, String sessionId,
            String turnId, String actorId) {
        return sessionCommands.insertCancelCommand(tenantId, operation, idempotencyKey, requestDigest, sessionId, turnId, actorId);
    }

    @Override
    @Transactional
    public SyncRename settleRenameSync(String tenantId, String key, String digest, String sessionId, String title, String actorId) {
        return sessionCommands.settleRenameSync(tenantId, key, digest, sessionId, title, actorId);
    }

    @Transactional
    public SessionMutationCommand beginSessionMutation(String tenantId, String operation, String idempotencyKey,
            String requestDigest, String sessionId, SessionMutationKind kind) {
        return sessionCommands.beginSessionMutation(tenantId, operation, idempotencyKey, requestDigest, sessionId, kind, null);
    }

    @Transactional
    public SessionMutationCommand beginSessionMutation(String tenantId,
            String operation, String idempotencyKey, String requestDigest,
            String sessionId, SessionMutationKind kind, String actorId) {
        return sessionCommands.beginSessionMutation(tenantId, operation, idempotencyKey, requestDigest, sessionId, kind, actorId);
    }

    @Transactional
    public SessionRecord completeSessionMutation(String tenantId,
            String operation, String idempotencyKey, String sessionId,
            SessionMutationKind kind, String title, String harnessBootId) {
        return sessionCommands.completeSessionMutation(tenantId, operation, idempotencyKey, sessionId, kind, title, harnessBootId);
    }

    @Override
    @Transactional
    public void abandonSessionMutation(String tenantId, String operation, String idempotencyKey, String sessionId) {
        sessionCommands.abandonSessionMutation(tenantId, operation, idempotencyKey, sessionId);
    }

    @Override
    @Transactional
    public OperationAdmission beginOperation(String tenantId,
            String sessionId, OperationKind kind, String actorDigest,
            String idempotencyKey, String requestDigest) {
        return lifecycleOperations.beginOperation(tenantId, sessionId, kind, actorDigest, idempotencyKey, requestDigest);
    }

    @Override
    @Transactional
    public String creationToolProfile(String tenantId, String actorId,
            String agentId, String requestedRevision, String workspaceId) {
        return sessionAdmissions.creationToolProfile(tenantId, actorId, agentId, requestedRevision, workspaceId);
    }

    @Override
    @Transactional
    public OperationAdmission beginWorkspaceClose(String tenantId, String sessionId, String actorId, String actorDigest, String key, String digest, boolean supported) {
        return lifecycleOperations.beginWorkspaceClose(tenantId, sessionId, actorId, actorDigest, key, digest, supported);
    }

    @Override
    @Transactional
    public OperationAdmission beginWorkspaceLifecycle(String tenantId, String sessionId, OperationKind kind, String actorId, String actorDigest, String key, String digest, boolean closeSupported) {
        return lifecycleOperations.beginWorkspaceLifecycle(tenantId, sessionId, kind, actorId, actorDigest, key, digest, closeSupported);
    }

    @Override
    @Transactional
    public OperationAdmission beginWorkspaceLifecycle(String tenantId, String sessionId, OperationKind kind, String actorId, String actorDigest, String key, String digest, boolean supported, int protocolVersion) {
        return lifecycleOperations.beginWorkspaceLifecycle(tenantId, sessionId, kind, actorId, actorDigest, key, digest, supported, protocolVersion);
    }

    @Override
    @Transactional
    public OperationAdmission beginRetiredWorkspaceDelete(String tenantId, String sessionId, String actorId,
            String actorDigest, String key, String digest, boolean supported, int protocolVersion, RetiredWorkspace retired) {
        return lifecycleOperations.beginLifecycle(tenantId, sessionId, OperationKind.DELETE, actorDigest, key, digest,
                actorId, supported, protocolVersion, true, false, Objects.requireNonNull(retired));
    }

    @Override
    @Transactional
    public SessionMutation unarchiveWorkspaceSession(String tenantId, String sessionId, String actorId, String scopedKey, String requestDigest) {
        return lifecycleOperations.unarchiveWorkspaceSession(tenantId, sessionId, actorId, scopedKey, requestDigest);
    }

    static final String SUBMIT_INPUT_UNCONFIRMED = AgentSessionCommands.SUBMIT_INPUT_UNCONFIRMED;

    static final String CANCEL_UNCONFIRMED = AgentSessionCommands.CANCEL_UNCONFIRMED;

    @Override
    @Transactional
    public OperationAdmission beginChildClose(String tenantId, String parentSessionId,
            String childSessionId, String childRunId, String actorDigest, String key,
            String digest, boolean supported) {
        return lifecycleOperations.beginChildClose(tenantId, parentSessionId, childSessionId, childRunId, actorDigest, key, digest, supported);
    }

    @Override
    @Transactional
    public OperationAdmission beginContextCompression(String tenantId, String sessionId,
            String actorId, String actorDigest, String key, String digest,
            long expectedCompactionRevision, boolean supported) {
        return executionOperations.beginContextCompression(tenantId, sessionId, actorId, actorDigest, key, digest, expectedCompactionRevision, supported);
    }

    @Override
    @Transactional
    public Optional<OperationRecord> claimContextCompression(String tenantId, String sessionId, String operationId, String owner, Duration duration) {
        return executionOperations.claimContextCompression(tenantId, sessionId, operationId, owner, duration);
    }

    @Override
    @Transactional
    public boolean markContextCompressionSubmitted(OperationRecord operation, String owner) {
        return executionOperations.markContextCompressionSubmitted(operation, owner);
    }

    @Override
    @Transactional
    public boolean settleContextCompression(OperationRecord operation, String owner, String outcome, Long revision, String failureCode) {
        return executionOperations.settleContextCompression(operation, owner, outcome, revision, failureCode);
    }

    @Override
    @Transactional
    public boolean settleContextCompression(OperationRecord operation, String owner, String outcome,
            Long revision, String failureCode, Map<String, Object> contextCompression) {
        boolean recordsCompaction = contextCompression != null && "compressed".equals(outcome) && revision != null;
        if (recordsCompaction) {
            // Keep the Session -> operation lock order shared by lifecycle admission.
            storeRows().requireSessionForUpdate(operation.tenantId(), operation.sessionId());
        }
        boolean settled = executionOperations.settleContextCompression(operation, owner, outcome, revision, failureCode);
        if (settled && recordsCompaction) {
            recordContextCompacted(operation.tenantId(), operation.sessionId(), revision, contextCompression);
        }
        return settled;
    }

    @Override
    @Transactional
    public void recordContextCompacted(String tenantId, String sessionId,
            long compactionRevision, Map<String, Object> contextCompression) {
        appendPublicEventIfAbsent(tenantId, sessionId, null, "context.compacted",
                ContextCompactionProjection.eventData(compactionRevision, contextCompression),
                false, "context.compacted:" + compactionRevision);
    }

    @Override
    @Transactional
    public boolean retryContextCompressionPreparation(OperationRecord operation, String owner, long retryAt) {
        return executionOperations.retryContextCompressionPreparation(operation, owner, retryAt);
    }

    @Override
    @Transactional
    public void awaitContextCompression(OperationRecord operation, String owner, boolean acceptanceKnown, String failureCode, long retryAt) {
        executionOperations.awaitContextCompression(operation, owner, acceptanceKnown, failureCode, retryAt);
    }

    @Override
    @Transactional
    public CwdChangeOutcome completeCwdChangeOperation(String tenantId,
            String sessionId, String operationId, String owner,
            long claimGeneration) {
        return executionOperations.completeCwdChangeOperation(tenantId, sessionId, operationId, owner, claimGeneration);
    }

    @Override
    @Transactional
    public boolean failCwdChangeOperation(String tenantId, String sessionId,
            String operationId, String owner, long claimGeneration,
            String failureCode) {
        return executionOperations.failCwdChangeOperation(tenantId, sessionId, operationId, owner, claimGeneration, failureCode);
    }

    @Override
    @Transactional
    public OperationAdmission beginTaskCancelOperation(String tenantId,
            String sessionId, String taskId, String actorDigest,
            String idempotencyKey, String requestDigest) {
        return executionOperations.beginTaskCancelOperation(tenantId, sessionId, taskId, actorDigest, idempotencyKey, requestDigest);
    }

    @Override
    @Transactional
    public boolean settleParkedOperation(ParkedOperation parked, AcceptanceVerdict verdict, long retryAt) {
        return executionOperations.settleParkedOperation(parked, verdict, retryAt);
    }

    @Override
    @Transactional
    public boolean settleTaskCancel(String tenantId, String sessionId,
            String operationId, String owner, long claimGeneration,
            TaskCancelOutcome outcome, long retryAt) {
        return executionOperations.settleTaskCancel(tenantId, sessionId, operationId, owner, claimGeneration, outcome, retryAt);
    }

    @Override
    @Transactional
    public Optional<OperationRecord> claimOperation(String tenantId,
            String sessionId, String operationId, String owner,
            Duration leaseDuration) {
        return lifecycleOperations.claimOperation(tenantId, sessionId, operationId, owner, leaseDuration);
    }

    @Override
    @Transactional
    public boolean completeOperation(String tenantId, String sessionId,
            String operationId, String owner, long claimGeneration,
            boolean harnessConfirmed) {
        return lifecycleOperations.completeOperation(tenantId, sessionId, operationId, owner, claimGeneration, harnessConfirmed);
    }

    @Override
    @Transactional
    public boolean failOperation(String tenantId, String sessionId,
            String operationId, String owner, long claimGeneration,
            String failureCode) {
        return lifecycleOperations.failOperation(tenantId, sessionId, operationId, owner, claimGeneration, failureCode);
    }

    @Override
    @Transactional
    public boolean renewLifecycleOperation(String tenantId, String sessionId, String operationId, String owner, long generation, Duration duration) {
        return lifecycleOperations.renewLifecycleOperation(tenantId, sessionId, operationId, owner, generation, duration);
    }

    @Override
    @Transactional
    public void blockLifecycleOperation(String tenantId, String sessionId, String operationId, String owner, long generation, String failureCode, long availableAt) {
        lifecycleOperations.blockLifecycleOperation(tenantId, sessionId, operationId, owner, generation, failureCode,
                availableAt, false);
    }

    @Override
    @Transactional
    public void blockLifecycleOperation(String tenantId, String sessionId, String operationId,
            String owner, long generation, String failureCode, long availableAt,
            boolean budgetExempt) {
        lifecycleOperations.blockLifecycleOperation(tenantId, sessionId, operationId, owner, generation, failureCode, availableAt, budgetExempt);
    }

    @Override
    @Transactional
    public void retryOperation(String tenantId, String sessionId,
            String operationId, String owner, long claimGeneration,
            long availableAt) {
        lifecycleOperations.retryOperation(tenantId, sessionId, operationId, owner,
                claimGeneration, availableAt, false);
    }

    @Override
    @Transactional
    public void retryOperation(String tenantId, String sessionId,
            String operationId, String owner, long claimGeneration,
            long availableAt, boolean budgetExempt) {
        lifecycleOperations.retryOperation(tenantId, sessionId, operationId, owner, claimGeneration, availableAt, budgetExempt);
    }

    @Override
    @Transactional
    public void markOperationAnswered(String tenantId, String sessionId, String operationId, String owner, long claimGeneration) {
        lifecycleOperations.markOperationAnswered(tenantId, sessionId, operationId, owner, claimGeneration);
    }

    @Override
    @Transactional
    public WebShellModelChangeResult changeSessionModel(String tenantId, String actorId, String sessionId, String key, String digest, String modelId, long expectedRevision, boolean supported) {
        return changeSessionModel(tenantId, actorId, sessionId, key, digest, modelId, expectedRevision, supported, null, false, false, false);
    }

    @Override
    @Transactional
    public WebShellModelChangeResult changeSessionModel(String tenantId, String actorId, String sessionId, String key, String digest, String modelId, long expectedRevision, boolean supported, String reasoningEffort, boolean reasoningEffortSupported, boolean hostModelCatalogSupported, boolean modelReasoningSupported) {
        return sessionModels.fromCatalog(tenantId, actorId, sessionId, key, digest, modelId, expectedRevision, supported, reasoningEffort, reasoningEffortSupported, hostModelCatalogSupported, modelReasoningSupported);
    }

    @Override
    @Transactional
    public WebShellModelChangeResult changeSessionModelDirectly(String tenantId, String actorId, String sessionId, String key, String digest, DirectModelSelection selection, long expectedRevision, boolean supported) {
        return sessionModels.direct(tenantId, actorId, sessionId, key, digest, selection, expectedRevision, supported);
    }

    @Override
    @Transactional
    public WebShellApprovalChangeResult changeSessionApproval(String tenantId, String actorId, String sessionId, String key, String digest, String mode, long expectedRevision, boolean supported, boolean agentDefinitionSupported) {
        return sessionPolicies.changeSessionApproval(tenantId, actorId, sessionId, key, digest, mode, expectedRevision, supported, agentDefinitionSupported, null, false, false, null, false, false);
    }

    @Override
    @Transactional
    public WebShellApprovalChangeResult changeSessionApproval(String tenantId, String actorId,
            String sessionId, String key, String digest, String mode, long expectedRevision,
            boolean supported, boolean agentDefinitionSupported, Boolean requestedPlanMode, boolean planModeSupported) {
        return sessionPolicies.changeSessionApproval(tenantId, actorId, sessionId, key, digest, mode, expectedRevision, supported, agentDefinitionSupported, requestedPlanMode, planModeSupported, false, null, false, false);
    }

    @Override
    @Transactional
    public WebShellApprovalChangeResult changeSessionApproval(String tenantId, String actorId,
            String sessionId, String key, String digest, String mode, long expectedRevision,
            boolean supported, boolean agentDefinitionSupported, Boolean requestedPlanMode, boolean planModeSupported,
            boolean liveSupported) {
        return sessionPolicies.changeSessionApproval(tenantId, actorId, sessionId, key, digest, mode, expectedRevision, supported, agentDefinitionSupported, requestedPlanMode, planModeSupported, liveSupported, null, false, false);
    }

    @Override
    @Transactional
    public WebShellApprovalChangeResult changeSessionApproval(String tenantId, String actorId,
            String sessionId, String key, String digest, String mode, long expectedRevision,
            boolean supported, boolean agentDefinitionSupported, Boolean requestedPlanMode, boolean planModeSupported,
            boolean liveSupported, Map<String, List<String>> requestedRules, boolean rulesSupported,
            boolean autoSupported) {
        return sessionPolicies.changeSessionApproval(tenantId, actorId, sessionId, key, digest, mode, expectedRevision,
                supported, agentDefinitionSupported, requestedPlanMode, planModeSupported, liveSupported,
                requestedRules, rulesSupported, autoSupported, false);
    }

    @Override
    @Transactional
    public WebShellApprovalChangeResult changeSessionApproval(String tenantId, String actorId,
            String sessionId, String key, String digest, String mode, long expectedRevision,
            boolean supported, boolean agentDefinitionSupported, Boolean requestedPlanMode, boolean planModeSupported,
            boolean liveSupported, Map<String, List<String>> requestedRules, boolean rulesSupported,
            boolean autoSupported, boolean externalShellFullApprovalSupported) {
        return sessionPolicies.changeSessionApproval(tenantId, actorId, sessionId, key, digest, mode, expectedRevision,
                supported, agentDefinitionSupported, requestedPlanMode, planModeSupported, liveSupported,
                requestedRules, rulesSupported, autoSupported, externalShellFullApprovalSupported);
    }

    @Override
    @Transactional(transactionManager = "managedAgentTransactionManager", readOnly = true,
            isolation = Isolation.REPEATABLE_READ)
    public StoreModels.MessagePage findMessagePage(String tenantId, String sessionId, String cursor, int limit, boolean backward) {
        return messageProjection.findMessagePage(tenantId, sessionId, cursor, limit, backward, 0);
    }

    @Override
    @Transactional(transactionManager = "managedAgentTransactionManager", readOnly = true,
            isolation = Isolation.REPEATABLE_READ)
    public StoreModels.MessagePage findMessagePage(String tenantId, String sessionId, String cursor, int limit, boolean backward, long afterSequence) {
        return messageProjection.findMessagePage(tenantId, sessionId, cursor, limit, backward, afterSequence);
    }

    @Override
    @Transactional(transactionManager = "managedAgentTransactionManager", readOnly = true,
            isolation = Isolation.REPEATABLE_READ)
    public StoreModels.MessageHandoffPage findMessageHandoffPage(String tenantId, String sessionId, String cursor, int limit) {
        return messageHandoffReader.findMessageHandoffPage(tenantId, sessionId, cursor, limit);
    }

    @Transactional
    public ReplayWindow advanceReplayFloor(String tenantId, String sessionId, long floorSequence) {
        return messageProjection.advanceReplayFloor(tenantId, sessionId, floorSequence);
    }

    // Programmatically transactional (READ_COMMITTED) so OSS GET/PUT runs outside the lock.
    public MaterializationResult materializeNextBatch(String tenantId, String sessionId, int limit) {
        return messageProjection.materializeNextBatch(tenantId, sessionId, limit);
    }

    @Override
    @Transactional(isolation = Isolation.READ_COMMITTED)
    public void deferMaterializationTarget(String tenantId, String sessionId) {
        messageProjection.deferMaterializationTarget(tenantId, sessionId);
    }

    @Transactional(isolation = Isolation.READ_COMMITTED)
    public Optional<TurnRecord> claimTurn(String tenantId, String sessionId, String turnId, String owner, Duration leaseDuration) {
        return turnExecution.claimTurn(tenantId, sessionId, turnId, owner, leaseDuration);
    }

    @Override
    @Transactional
    public boolean markTurnRecoveryBlocked(String tenantId,
            String sessionId, String turnId, String owner,
            String errorCode, String errorMessage) {
        return turnHandOff.markTurnRecoveryBlocked(tenantId, sessionId, turnId, owner, errorCode, errorMessage);
    }

    @Override
    @Transactional
    public boolean markTurnFailureRecovery(String tenantId, String sessionId, String turnId, String owner, String message) {
        return turnExecution.markTurnFailureRecovery(tenantId, sessionId, turnId, owner, message);
    }

    @Override
    @Transactional
    public boolean requestRecoveryRecheck(String tenantId, String sessionId, String turnId) {
        return turnExecution.requestRecoveryRecheck(tenantId, sessionId, turnId);
    }

    @Override
    @Transactional
    public boolean parkTurnForRuntimeRecovery(String tenantId, String sessionId, String turnId,
            String owner, String message, long recheckDelayMillis) {
        return turnHandOff.parkTurnForRuntimeRecovery(tenantId, sessionId, turnId, owner, message,
                recheckDelayMillis);
    }

    @Override
    @Transactional
    public boolean parkTurnForAction(String tenantId, String sessionId,
            String turnId, String owner) {
        return actionParking.parkTurnForAction(tenantId, sessionId, turnId, owner);
    }

    @Override
    @Transactional
    public void handOverTurn(String tenantId, String sessionId, String turnId, String owner, String harnessBootId) {
        turnHandOff.handOverTurn(tenantId, sessionId, turnId, owner, harnessBootId);
    }

    @Override
    @Transactional
    public void deferTurnRetry(String tenantId, String sessionId, String turnId, String owner, long retryDelayMillis) {
        turnExecution.deferTurnRetry(tenantId, sessionId, turnId, owner, retryDelayMillis);
    }

    @Transactional
    public void scheduleTurnRetry(String tenantId, String sessionId,
            String turnId, String owner, long retryDelayMillis,
            boolean budgetExempt) {
        turnExecution.scheduleTurnRetry(tenantId, sessionId, turnId, owner, retryDelayMillis, budgetExempt);
    }

    @Transactional
    public boolean bindHarness(String tenantId, String sessionId, String turnId, String owner, String harnessBootId) {
        return turnExecution.bindHarness(tenantId, sessionId, turnId, owner, harnessBootId);
    }

    @Transactional
    public void bindSessionHarness(String tenantId, String sessionId, String harnessBootId) {
        sessionCommands.bindSessionHarness(tenantId, sessionId, harnessBootId);
    }

    @Transactional
    public boolean bindRecoveredHarness(String tenantId, String sessionId,
            String turnId, String owner, String expectedHarnessBootId,
            String harnessBootId) {
        return turnExecution.bindRecoveredHarness(tenantId, sessionId, turnId, owner, expectedHarnessBootId, harnessBootId);
    }

    @Transactional
    public boolean withdrawSubmissionAttempted(String tenantId, String sessionId, String turnId, String owner) {
        return turnExecution.withdrawSubmissionAttempted(tenantId, sessionId, turnId, owner);
    }

    @Transactional
    public void recordAdmission(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch,
            long lastEventId) {
        turnExecution.recordAdmission(tenantId, sessionId, turnId, owner, eventEpoch, lastEventId);
    }

    @Override
    @Transactional
    public boolean recordAdmissionHandOff(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch, long lastEventId,
            String harnessOwner, Duration leaseDuration) {
        return turnHandOff.recordAdmissionHandOff(tenantId, sessionId, turnId, owner,
                eventEpoch, lastEventId, harnessOwner, leaseDuration);
    }

    @Override
    @Transactional
    public boolean adoptIngestAdmission(String tenantId, String sessionId,
            String turnId, String promptId, String writerId, String eventEpoch,
            long lastEventId, Duration leaseDuration) {
        return turnHandOff.adoptIngestAdmission(tenantId, sessionId, turnId, promptId, writerId,
                eventEpoch, lastEventId, leaseDuration);
    }

    @Override
    @Transactional
    public boolean recordStreamHandOff(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch, String harnessOwner,
            Duration leaseDuration) {
        return turnHandOff.recordStreamHandOff(tenantId, sessionId, turnId, owner, eventEpoch,
                harnessOwner, leaseDuration);
    }

    @Override
    @Transactional
    public boolean paceHeldCancel(String tenantId, String sessionId, String turnId, Duration pace) {
        return turnHandOff.paceHeldCancel(tenantId, sessionId, turnId, pace);
    }

    @Transactional
    public void recordRecoveryAdmission(String tenantId, String sessionId,
            String turnId, String owner, String expectedTurnEventEpoch,
            String expectedSessionEventEpoch, String eventEpoch,
            long lastEventId) {
        turnExecution.recordRecoveryAdmission(tenantId, sessionId, turnId, owner, expectedTurnEventEpoch, expectedSessionEventEpoch, eventEpoch, lastEventId);
    }

    // Programmatically transactional so turn-text rebuild OSS GET/PUT runs outside row locks.
    public void retractContinuationOutput(String tenantId, String sessionId,
            String turnId, String owner, String harnessBootId,
            String eventEpoch, long fromSourceId) {
        turnExecution.retractContinuationOutput(tenantId, sessionId, turnId, owner, harnessBootId, eventEpoch, fromSourceId);
    }

    public void retractHarnessTurnOutput(String tenantId, String sessionId, String turnId, String owner, String eventEpoch, long fromSourceId, long retractionSourceId) {
        turnExecution.retractHarnessTurnOutput(tenantId, sessionId, turnId, owner, eventEpoch, fromSourceId, retractionSourceId, null, null, null, null);
    }

    public void retractHarnessTurnOutput(String tenantId, String sessionId, String turnId, String owner, String eventEpoch, long fromSourceId, long retractionSourceId, String sourceBootId, String sourceEventEpoch, Long throughSourceId) {
        turnExecution.retractHarnessTurnOutput(tenantId, sessionId, turnId, owner, eventEpoch, fromSourceId, retractionSourceId, sourceBootId, sourceEventEpoch, throughSourceId, null);
    }

    @Override
    public void retractHarnessTurnOutput(String tenantId, String sessionId, String turnId, String owner, String eventEpoch, long fromSourceId, long retractionSourceId, String sourceBootId, String sourceEventEpoch, Long throughSourceId, @Nullable String messageId) {
        turnExecution.retractHarnessTurnOutput(tenantId, sessionId, turnId, owner, eventEpoch, fromSourceId, retractionSourceId, sourceBootId, sourceEventEpoch, throughSourceId, messageId);
    }

    public void recordHarnessEvents(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch,
            List<HarnessEvent> events) {
        turnExecution.recordHarnessEvents(tenantId, sessionId, turnId, owner, eventEpoch, events);
    }

    @Override
    @Transactional
    public boolean cancelUnadmittedTurn(String tenantId, String sessionId, String turnId, String owner) {
        return turnExecution.cancelUnadmittedTurn(tenantId, sessionId, turnId, owner);
    }

    @Transactional
    public void cancelBeforeAdmission(String tenantId, String sessionId, String turnId, String owner) {
        turnExecution.cancelBeforeAdmission(tenantId, sessionId, turnId, owner);
    }

    @Transactional
    public void failTurn(String tenantId, String sessionId, String turnId, String owner, String code, String message) {
        turnExecution.failTurn(tenantId, sessionId, turnId, owner, code, message);
    }

    @Transactional
    public void failWorktreeInitialTurns(String tenantId, String sessionId, String code) {
        turnExecution.failWorktreeInitialTurns(tenantId, sessionId, code);
    }

    @Transactional
    public boolean failRecoveryBlockedTurn(String tenantId, String sessionId, String turnId, String owner, String message) {
        return turnExecution.failRecoveryBlockedTurn(tenantId, sessionId, turnId, owner, message);
    }

    @Transactional
    public void appendPublicEventIfAbsent(String tenantId, String sessionId,
            String turnId, String type, Map<String, Object> data,
            boolean terminal, String sourceKey) {
        eventJournal.appendPublicEventIfAbsent(tenantId, sessionId, turnId, type, data, terminal, sourceKey);
    }

    @Override
    @Transactional
    public void appendPublicEventsIfAbsent(String tenantId, String sessionId,
            List<com.alibaba.qwen.code.managedagent.contracts.session.EventProjectionStore.PublicEventWrite> entries) {
        eventJournal.appendPublicEventsIfAbsent(tenantId, sessionId, entries);
    }

    @Transactional
    public void appendLiveSessionEventIfAbsent(String tenantId,
            String sessionId, String type, Map<String, Object> data,
            String sourceKey) {
        eventJournal.appendLiveSessionEventIfAbsent(tenantId, sessionId, type, data, sourceKey);
    }

    public static ContextBinding readBinding(ResultSet result)
            throws SQLException {
        return AgentStoreRows.readBinding(result);
    }

    @Override
    public void mergeTurnPhaseTimings(String tenantId, String sessionId, String turnId, TurnPhaseTimings timings) {
        turnPhaseTimings().mergeTurnPhaseTimings(tenantId, sessionId, turnId, timings);
    }

    @Override
    @Transactional
    public Admission insertSessionCommand(String tenantId, String operation,
            String idempotencyKey, String requestDigest, String agentId,
            String requestedRevision, String title,
            List<Map<String, Object>> input, String payloadDigest) {
        return AgentStateStore.super.insertSessionCommand(tenantId, operation, idempotencyKey, requestDigest, agentId, requestedRevision, title, input, payloadDigest);
    }
}
