package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.session.DelegationOrigin;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionLifecycleStore.ContextCompressionState;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ActionParkingMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseDiagnosticsPage;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellApprovalSelection;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellLifecycleOperation;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelContext;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelOption;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelSelection;
import com.alibaba.qwen.code.managedagent.model.StoreModels.AcceptanceVerdict;
import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.CommandRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.DispatchTarget;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventPage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.LeasedTurn;
import com.alibaba.qwen.code.managedagent.model.StoreModels.MaterializationTarget;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationTarget;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ParkedOperation;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ReplayFloorTarget;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ReplayWindow;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionKey;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionPage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionSearchResult;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnModelSelection;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnPage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnSelection;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnSummary;
import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.ChildTaskDetails;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.TaskRow;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Duration;
import java.util.Collection;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

/**
 * Read-only Session, Turn, Workspace, event, message-projection and dispatch-scan delegates. Transactional
 * entries stay on the facade.
 */
class ManagedAgentReadEntries {
    private final AgentSessionCommands sessionCommands;
    private final AgentSessionQueries sessionQueries;
    private final AgentSessionContentSearch sessionContentSearch;
    private final AgentEventJournal eventJournal;
    private final AgentMessageProjection messageProjection;
    private final AgentTurnExecution turnExecution;
    private final AgentTurnHandOff turnHandOff;
    private final AgentStoreRows storeRows;
    private final AgentTurnPhaseTimings turnPhaseTimings;
    private final AgentSessionPolicies sessionPolicies;
    private final AgentLifecycleOperations lifecycleOperations;
    private final AgentExecutionOperations executionOperations;
    private final JdbcTurnSettingsStore turnSettings;
    final JdbcLocalDelivery localDelivery;
    private final TransactionTemplate defaultTx;

    ManagedAgentReadEntries(ManagedStoreAssembly assembly) {
        this.sessionCommands = assembly.sessionCommands();
        this.sessionQueries = assembly.sessionQueries();
        this.sessionContentSearch = assembly.sessionContentSearch();
        this.eventJournal = assembly.eventJournal();
        this.messageProjection = assembly.messageProjection();
        this.turnExecution = assembly.turnExecution();
        this.turnHandOff = assembly.turnHandOff();
        this.storeRows = assembly.storeRows();
        this.turnPhaseTimings = assembly.turnPhaseTimings();
        this.sessionPolicies = assembly.sessionPolicies();
        this.lifecycleOperations = assembly.lifecycleOperations();
        this.executionOperations = assembly.executionOperations();
        this.turnSettings = assembly.turnSettings();
        this.localDelivery = assembly.localDelivery();
        this.defaultTx = assembly.defaultTx();
    }

    AgentTurnPhaseTimings turnPhaseTimings() {
        return turnPhaseTimings;
    }

    JdbcTurnSettingsStore turnSettings() {
        return turnSettings;
    }

    AgentStoreRows storeRows() {
        return storeRows;
    }

    ActionParkingMetrics actionParkingMetrics() {
        return storeRows.actionParkingMetrics();
    }

    public Admission replayCommand(String tenantId, String operation,
            String idempotencyKey, String requestDigest) {
        return sessionCommands.replayCommand(tenantId, operation, idempotencyKey, requestDigest);
    }

    public Optional<CommandRecord> findCommand(String tenantId,
            String operation, String idempotencyKey) {
        return sessionCommands.findCommand(tenantId, operation, idempotencyKey);
    }

    public boolean hasExternalPackageChildAdmission(String tenantId, String sessionId) {
        return sessionQueries.hasExternalPackageChildAdmission(tenantId, sessionId);
    }

    public Set<String> externalPackageChildAdmissions(String tenantId, List<String> sessionIds) {
        return sessionQueries.externalPackageChildAdmissions(tenantId, sessionIds);
    }

    public Optional<SessionRecord> findSession(String tenantId, String sessionId) {
        return sessionQueries.findSession(tenantId, sessionId);
    }

    public Optional<SessionRecord> findSessionById(String sessionId) {
        return sessionQueries.findSessionById(sessionId);
    }

    public JdbcSessionWorktreeStore.Descriptor findSessionWorktree(String tenantId, String sessionId) {
        return sessionQueries.findSessionWorktree(tenantId, sessionId);
    }

    public Map<String, JdbcSessionWorktreeStore.Descriptor> findSessionWorktrees(String tenantId, List<String> sessionIds) {
        return sessionQueries.findSessionWorktrees(tenantId, sessionIds);
    }

    public String projectRelative(String tenantId, String cwdRelative) {
        return sessionQueries.projectRelative(tenantId, cwdRelative);
    }

    public String findChildWorkspaceCwd(String tenantId, String parentSessionId, String childRunId) {
        return sessionQueries.findChildWorkspaceCwd(tenantId, parentSessionId, childRunId);
    }

    public SessionLineage findChildLineage(String tenantId, String sessionId) {
        return sessionQueries.findChildLineage(tenantId, sessionId);
    }

    public Map<String, SessionLineage> findChildLineages(String tenantId, List<String> sessionIds) {
        return sessionQueries.findChildLineages(tenantId, sessionIds);
    }

    public boolean hasCompletedWorkspaceClose(String tenantId, String sessionId) {
        return sessionQueries.hasCompletedWorkspaceClose(tenantId, sessionId);
    }

    public Set<String> completedWorkspaceCloses(String tenantId, List<String> sessionIds) {
        return sessionQueries.completedWorkspaceCloses(tenantId, sessionIds);
    }

    public SessionPage listSessions(String tenantId, String actorId,
            Long beforeCreatedAt, String beforeSessionId, int limit) {
        return sessionQueries.listSessions(tenantId, actorId, beforeCreatedAt, beforeSessionId, limit, "all", "");
    }

    public SessionPage listSessions(String tenantId, String actorId,
            Long beforeCreatedAt, String beforeSessionId, int limit, String archiveState) {
        return sessionQueries.listSessions(tenantId, actorId, beforeCreatedAt, beforeSessionId,
                limit, archiveState, "");
    }

    public SessionPage listSessions(String tenantId, String actorId,
            Long beforeCreatedAt, String beforeSessionId, int limit, String archiveState, String titleQuery) {
        return sessionQueries.listSessions(tenantId, actorId, beforeCreatedAt, beforeSessionId, limit, archiveState, titleQuery);
    }

    public SessionSearchResult searchSessions(String tenantId, String actorId,
            String query, String archiveState, String workspaceId,
            boolean unassignedOnly, int limit) {
        return sessionContentSearch.searchSessions(
                tenantId, actorId, query, archiveState, workspaceId, unassignedOnly, limit);
    }

    public Map<String, WebShellLifecycleOperation>
            findLatestLifecycleOperations(String tenantId, List<String> sessionIds) {
        return sessionQueries.findLatestLifecycleOperations(tenantId, sessionIds);
    }

    public Optional<TurnRecord> findTurn(String tenantId, String sessionId, String turnId) {
        return sessionQueries.findTurn(tenantId, sessionId, turnId);
    }

    public Map<String, TurnSummary> findActiveTurns(String tenantId, List<String> sessionIds) {
        return sessionQueries.findActiveTurns(tenantId, sessionIds);
    }

    public Map<String, TurnSummary> findLatestTurns(String tenantId,
            List<String> sessionIds) {
        return sessionQueries.findLatestTurns(tenantId, sessionIds);
    }

    public Map<String, WebShellModelContext> findModelContexts(
            String tenantId, List<String> sessionIds) {
        return sessionQueries.findModelContexts(tenantId, sessionIds);
    }

    public List<WebShellModelOption> modelOptions() {
        return sessionQueries.modelOptions();
    }

    public List<WebShellModelOption> modelOptions(String tenantId, String actorId) {
        return sessionQueries.modelOptions(tenantId, actorId);
    }

    public List<WebShellModelOption> modelOptions(
            String tenantId, String actorId, boolean hostModelCatalogSupported, boolean modelReasoningSupported) {
        return sessionQueries.modelOptions(tenantId, actorId, hostModelCatalogSupported, modelReasoningSupported);
    }

    public Map<String, WebShellModelSelection> findModelSelections(String tenantId,
            List<String> sessionIds) {
        return sessionQueries.findModelSelections(tenantId, sessionIds);
    }

    public WebShellModelSelection findTurnModelSelection(String tenantId, String sessionId,
            String promptId) {
        return sessionQueries.findTurnModelSelection(tenantId, sessionId, promptId);
    }

    public TurnSelection findTurnSelection(String tenantId, String sessionId, String promptId) {
        return sessionQueries.findTurnSelection(tenantId, sessionId, promptId);
    }

    public TurnModelSelection findTurnModelSnapshot(String tenantId, String sessionId,
            String promptId) {
        return sessionQueries.findTurnModelSnapshot(tenantId, sessionId, promptId);
    }

    public TurnModelSelection findSessionModelSnapshot(String tenantId, String sessionId) {
        return sessionQueries.findSessionModelSnapshot(tenantId, sessionId);
    }

    public Map<String, WebShellApprovalSelection> findApprovalSelections(String tenantId,
            List<String> sessionIds) {
        return sessionQueries.findApprovalSelections(tenantId, sessionIds);
    }

    public Set<String> findApprovalOwners(String tenantId, String actorId, List<String> sessionIds) {
        return sessionQueries.findApprovalOwners(tenantId, actorId, sessionIds);
    }

    public WebShellApprovalSelection findTurnApprovalSelection(String tenantId, String sessionId,
            String promptId) {
        return sessionQueries.findTurnApprovalSelection(tenantId, sessionId, promptId);
    }

    public boolean hasExecutionRegistryFacts(String tenantId, String sessionId) {
        return sessionQueries.hasExecutionRegistryFacts(tenantId, sessionId);
    }

    public Set<String> sessionsWithExecutionRegistryFacts(String tenantId, Collection<String> sessionIds) {
        return sessionQueries.sessionsWithExecutionRegistryFacts(tenantId, sessionIds);
    }

    public TurnPage listTurns(String tenantId, String sessionId, Long beforeCreatedAt, String beforeTurnId, int limit) {
        return sessionQueries.listTurns(tenantId, sessionId, beforeCreatedAt, beforeTurnId, limit);
    }

    public Optional<TurnSummary> findTurnSummary(String tenantId, String sessionId, String turnId) {
        return sessionQueries.findTurnSummary(tenantId, sessionId, turnId);
    }

    public Optional<String> findLastVisibleStatusBeforeDelete(String tenantId, String sessionId) {
        return sessionQueries.findLastVisibleStatusBeforeDelete(tenantId, sessionId);
    }

    public SessionRecord requireSession(String tenantId, String sessionId) {
        return sessionQueries.requireSession(tenantId, sessionId);
    }

    public List<EventRecord> findEvents(String tenantId, String sessionId, long afterSequence, int limit) {
        return eventJournal.findEvents(tenantId, sessionId, afterSequence, limit);
    }

    public Map<SessionKey, Long> findEventTails(Collection<SessionKey> sessions) {
        return eventJournal.findEventTails(sessions);
    }

    public Map<String, EventRecord> findLatestEnvironmentEvents(
            String tenantId, Map<String, TurnSummary> latestTurns) {
        return eventJournal.findLatestEnvironmentEvents(tenantId, latestTurns);
    }

    public List<EventRecord> findControlEvents(String tenantId, String sessionId, long throughSequence) {
        return eventJournal.findControlEvents(tenantId, sessionId, throughSequence);
    }

    public EventPage findTranscriptEvents(String tenantId, String sessionId, Long beforeSequence, int limit) {
        return eventJournal.findTranscriptEvents(tenantId, sessionId, beforeSequence, limit);
    }

    public Map<String, Long> findMessageCoveredSequences(String tenantId, List<String> sessionIds) {
        return messageProjection.findMessageCoveredSequences(tenantId, sessionIds);
    }

    public ReplayWindow findReplayWindow(String tenantId, String sessionId) {
        return messageProjection.findReplayWindow(tenantId, sessionId);
    }

    public List<ReplayFloorTarget> findReplayFloorTargets(int limit) {
        return messageProjection.findReplayFloorTargets(limit);
    }

    public List<MaterializationTarget> findMaterializationTargets(int limit) {
        return messageProjection.findMaterializationTargets(limit);
    }

    public List<DispatchTarget> findDispatchable(int limit) {
        return turnExecution.findDispatchable(limit);
    }

    public List<DispatchTarget> findRuntimeRecoveryParked(int limit) {
        return turnExecution.findRuntimeRecoveryParked(limit);
    }

    public List<DispatchTarget> findPullHeldCancels(int limit) {
        return turnHandOff.findPullHeldCancels(limit);
    }

    public long databaseNow() {
        return turnExecution.databaseNow();
    }

    public Optional<LeasedTurn> findLeasedTurn(String tenantId, String sessionId, String turnId) {
        return turnExecution.findLeasedTurn(tenantId, sessionId, turnId);
    }

    public boolean isHarnessSettledPrompt(String tenantId, String sessionId, String promptId) {
        return turnExecution.isHarnessSettledPrompt(tenantId, sessionId, promptId);
    }

    public boolean renewTurn(String tenantId, String sessionId, String turnId, String owner, Duration leaseDuration) {
        return turnExecution.renewTurn(tenantId, sessionId, turnId, owner, leaseDuration);
    }

    public void releaseTurnLease(String tenantId, String sessionId, String turnId, String owner) {
        turnExecution.releaseTurnLease(tenantId, sessionId, turnId, owner);
    }

    public void markSubmissionAttempted(String tenantId, String sessionId, String turnId, String owner) {
        turnExecution.markSubmissionAttempted(tenantId, sessionId, turnId, owner);
    }

    public Optional<TurnPhaseDiagnostics> findTurnPhaseDiagnostics(
            String tenantId, String sessionId, String turnId) {
        return turnPhaseTimings.findTurnPhaseDiagnostics(tenantId, sessionId, turnId);
    }

    public List<TurnPhaseDiagnostics> listTurnPhaseDiagnostics(
            String tenantId, String sessionId) {
        return turnPhaseTimings.listTurnPhaseDiagnostics(tenantId, sessionId);
    }

    public Optional<TurnPhaseDiagnosticsPage> listTurnPhaseDiagnosticsPage(
            String tenantId, String sessionId, String afterTurnId, int limit) {
        return turnPhaseTimings.listTurnPhaseDiagnosticsPage(tenantId, sessionId, afterTurnId, limit);
    }

    public List<TurnPhaseDiagnostics> findTurnPhaseDiagnosticsByTurnIds(
            String tenantId, String sessionId, Collection<String> turnIds) {
        return turnPhaseTimings.findTurnPhaseDiagnosticsByTurnIds(tenantId, sessionId, turnIds);
    }

    public List<TurnPhaseDiagnostics> findTurnPhaseDiagnosticsByPromptIds(
            String tenantId, String sessionId, Collection<String> promptIds) {
        return turnPhaseTimings.findTurnPhaseDiagnosticsByPromptIds(tenantId, sessionId, promptIds);
    }

    public boolean supportsPlanMode(SessionRecord session) { return sessionPolicies.supportsPlanMode(session); }
    public Set<String> planModeSupportedSessions(String tenantId, List<SessionRecord> sessions,
            Map<String, SessionLineage> childLineages) {
        return sessionPolicies.planModeSupportedSessions(tenantId, sessions, childLineages);
    }
    public Optional<List<String>> externalPackageChildMcpServers(SessionRecord session, RuntimeBindingRecord binding,
            List<Map<String, Object>> packages) {
        return sessionPolicies.externalPackageChildMcpServers(session, binding, packages);
    }
    public boolean hasMcpServers(SessionRecord session) { return sessionPolicies.hasMcpServers(session); }
    public boolean canApplyExtensions(SessionRecord session) { return sessionPolicies.canApplyExtensions(session); }
    public boolean workspaceFilesEnabled() { return sessionPolicies.workspaceFilesEnabled(); }
    public boolean workspaceShellEnabled() { return sessionPolicies.workspaceShellEnabled(); }
    public ContextCompressionState contextCompressionState(String tenantId, String sessionId) {
        return executionOperations.contextCompressionState(tenantId, sessionId);
    }
    public Map<String, ContextCompressionState> contextCompressionStates(String tenantId, List<String> sessionIds) {
        return executionOperations.contextCompressionStates(tenantId, sessionIds);
    }
    public Map<String, Object> contextCompressionRequest(String tenantId, String sessionId, String operationId) {
        return executionOperations.contextCompressionRequest(tenantId, sessionId, operationId);
    }
    public List<OperationTarget> findContextCompressions(int limit) { return executionOperations.findContextCompressions(limit); }
    public void requireContextCompressionCommit(String tenantId, String sessionId, String operationId) {
        executionOperations.requireContextCompressionCommit(tenantId, sessionId, operationId);
    }
    public List<OperationTarget> findDeliverableTaskCancels(int limit) { return executionOperations.findDeliverableTaskCancels(limit); }
    public List<ParkedOperation> findParkedOperations(int limit) { return executionOperations.findParkedOperations(limit); }
    public AcceptanceVerdict turnInputAcceptance(String tenantId, String sessionId, String operationId) {
        return executionOperations.turnInputAcceptance(tenantId, sessionId, operationId);
    }
    public Optional<OperationRecord> findOperation(String tenantId, String sessionId, String operationId) {
        return lifecycleOperations.findOperation(tenantId, sessionId, operationId);
    }
    public Optional<OperationRecord> findTurnCommandOperation(String tenantId, String sessionId, String operationId) {
        return lifecycleOperations.findTurnCommandOperation(tenantId, sessionId, operationId);
    }
    public List<OperationTarget> findDeliverableOperations(int limit) { return lifecycleOperations.findDeliverableOperations(limit); }

    public String taskDeliverySha(String tenant, String actor, String parent, TaskRow task,
            ChildTaskDetails child, ManagedExtensionRecordStore records) {
        return localDelivery == null || defaultTx == null ? null : defaultTx.execute(status ->
                localDelivery.taskDeliverySha(tenant, actor, parent, task, child, records));
    }

    public List<DelegationOrigin.LocalReceipt> resolveLocalDeliveries(String tenantId, String parentSessionId,
            String workspaceId, List<String> referencedSessionIds, ChildResultRelayStore records) {
        if (localDelivery == null || defaultTx == null) {
            throw new ManagedAgentException(409, "delegation_base_unavailable",
                    "Local delivery lookup is unavailable.");
        }
        return defaultTx.execute(status -> localDelivery.resolveAll(tenantId, parentSessionId, workspaceId,
                referencedSessionIds, records));
    }
}
