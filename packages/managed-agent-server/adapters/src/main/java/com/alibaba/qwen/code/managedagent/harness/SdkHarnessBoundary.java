package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.fasterxml.jackson.databind.JsonNode;

import java.io.InputStream;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.Supplier;

/** Converts SDK failures at the adapter boundary, including deferred stream reads. */
public final class SdkHarnessBoundary implements HarnessConnector {
    private final HarnessConnector delegate;

    public SdkHarnessBoundary(HarnessConnector delegate) {
        this.delegate = delegate;
    }

    @Override
    public boolean isAvailable() {
        return call(delegate::isAvailable);
    }

    @Override
    public void recoverForWake(String tenantId, String sessionId) {
        run(() -> delegate.recoverForWake(tenantId, sessionId));
    }

    @Override
    public boolean supportsPublicChildAgents() {
        return call(delegate::supportsPublicChildAgents);
    }

    @Override
    public boolean supportsExternalPackageChildAgents() {
        return call(delegate::supportsExternalPackageChildAgents);
    }

    @Override
    public String closeSession(OperationRecord operation) {
        return call(() -> delegate.closeSession(operation));
    }

    @Override
    public void runLifecycleChildOperation(OperationRecord operation, Map<String, Object> body) {
        run(() -> delegate.runLifecycleChildOperation(operation, body));
    }

    @Override
    public Map<String, Object> releaseOwnership(String tenantId, String sessionId,
            String operationId, long expectedPlacementEpoch) {
        return call(() -> delegate.releaseOwnership(tenantId, sessionId, operationId, expectedPlacementEpoch));
    }

    @Override
    public boolean supportsApprovalSelection() {
        return call(delegate::supportsApprovalSelection);
    }

    @Override
    public boolean supportsLiveApprovalSelection() {
        return call(delegate::supportsLiveApprovalSelection);
    }

    @Override
    public boolean supportsAutoApproval() {
        return call(delegate::supportsAutoApproval);
    }

    @Override
    public boolean supportsPermissionRules() {
        return call(delegate::supportsPermissionRules);
    }

    @Override
    public boolean supportsAgentDefinitionApprovalSelection() {
        return call(delegate::supportsAgentDefinitionApprovalSelection);
    }

    @Override
    public boolean supportsModelSelection() {
        return call(delegate::supportsModelSelection);
    }

    @Override
    public boolean supportsModelConfiguration() {
        return call(delegate::supportsModelConfiguration);
    }

    @Override
    public boolean supportsPersonalMemory() {
        return call(delegate::supportsPersonalMemory);
    }

    @Override
    public boolean supportsUserMessageQueue() {
        return call(delegate::supportsUserMessageQueue);
    }

    @Override
    public boolean supportsContextCompression() {
        return call(delegate::supportsContextCompression);
    }

    @Override
    public boolean supportsSideQueries() {
        return call(delegate::supportsSideQueries);
    }

    @Override
    public SideQueryTarget prepareSideQuery(String tenantId, String sessionId) {
        return call(() -> {
            var prepared = delegate.prepareSideQuery(tenantId, sessionId);
            return new SideQueryTarget() {
                @Override public String instanceId() { return prepared.instanceId(); }
                @Override public String bootId() { return prepared.bootId(); }
                @Override public Map<String, Object> submit(Map<String, Object> body) {
                    return call(() -> prepared.submit(body));
                }
                @Override public Map<String, Object> status(String queryId, Map<String, Object> claim) {
                    return call(() -> prepared.status(queryId, claim));
                }
                @Override public void cancel(String queryId, Map<String, Object> claim) {
                    run(() -> prepared.cancel(queryId, claim));
                }
                @Override public void close() { run(prepared::close); }
            };
        });
    }

    @Override
    public void cancelSideQuery(String tenantId, String sessionId, String queryId,
            String instanceId, String bootId, Map<String, Object> claim) {
        run(() -> delegate.cancelSideQuery(tenantId, sessionId, queryId, instanceId, bootId, claim));
    }

    @Override
    public boolean supportsEventIngest() {
        return call(delegate::supportsEventIngest);
    }

    @Override
    public boolean acceptsWorkPullClaims(String instanceId, String bootId) {
        return call(() -> delegate.acceptsWorkPullClaims(instanceId, bootId));
    }

    @Override
    public void recordHolderPoller(String instanceId, String bootId, byte[] capabilities) {
        run(() -> delegate.recordHolderPoller(instanceId, bootId, capabilities));
    }

    @Override
    public boolean awaitsContract() {
        return call(delegate::awaitsContract);
    }

    @Override
    public Long unclaimedDemandAgeMillis(String tenantId, String sessionId) {
        return call(() -> delegate.unclaimedDemandAgeMillis(tenantId, sessionId));
    }

    @Override
    public boolean acceptsWorkPullReoffers(String instanceId, String bootId) {
        return call(() -> delegate.acceptsWorkPullReoffers(instanceId, bootId));
    }

    @Override
    public boolean servesClaim(HarnessPlacementStore.Placement placement,
            HarnessPlacementStore.LifecycleClaim lifecycle) {
        return call(() -> delegate.servesClaim(placement, lifecycle));
    }

    @Override
    public boolean acceptsPackagePreparation(String instanceId, String bootId) {
        return call(() -> delegate.acceptsPackagePreparation(instanceId, bootId));
    }

    @Override
    public Map<String, Object> claimLoad(String tenantId, String sessionId,
            HarnessPlacementStore.Placement placement) {
        return call(() -> delegate.claimLoad(tenantId, sessionId, placement));
    }

    @Override
    public void onClaimDemand(Runnable listener) {
        delegate.onClaimDemand(listener);
    }

    @Override
    public void onRequestQueued(Consumer<String> listener) {
        delegate.onRequestQueued(listener);
    }

    @Override
    public void requestAnswered(String tenantId, String requestId) {
        delegate.requestAnswered(tenantId, requestId);
    }

    @Override
    public void observeTerminal(String tenantId, String sessionId, String bootId, String promptId) {
        delegate.observeTerminal(tenantId, sessionId, bootId, promptId);
    }

    @Override
    public String pullHolderBoot(String tenantId, String sessionId) {
        return call(() -> delegate.pullHolderBoot(tenantId, sessionId));
    }

    @Override
    public void pushEvents(String tenantId, String sessionId, String holderBootId, String turnId,
            String promptId, String eventEpoch, long afterSequence, long deadlineNanos) {
        run(() -> delegate.pushEvents(tenantId, sessionId, holderBootId, turnId, promptId, eventEpoch, afterSequence,
                deadlineNanos));
    }

    @Override
    public ContextCompressionSubmission prepareContextCompression(String tenantId, String sessionId,
            Map<String, Object> body) {
        return call(() -> {
            var prepared = delegate.prepareContextCompression(tenantId, sessionId, body);
            return () -> call(prepared::submit);
        });
    }

    @Override
    public Map<String, Object> runContextCompression(String tenantId, String sessionId,
            Map<String, Object> body) {
        return call(() -> delegate.runContextCompression(tenantId, sessionId, body));
    }

    @Override
    public Map<String, Object> readContextCompression(String tenantId, String sessionId,
            String operationId) {
        return call(() -> delegate.readContextCompression(tenantId, sessionId, operationId));
    }

    @Override
    public boolean supportsPlanMode() {
        return call(delegate::supportsPlanMode);
    }

    @Override
    public boolean supportsInputAttachments() {
        return call(delegate::supportsInputAttachments);
    }

    @Override
    public boolean supportsSessionSkills() {
        return call(delegate::supportsSessionSkills);
    }

    @Override
    public boolean supportsClientFiles() {
        return call(delegate::supportsClientFiles);
    }

    @Override
    public boolean supportsTurnHostActions() {
        return call(delegate::supportsTurnHostActions);
    }

    @Override
    public boolean supportsClientFiles(SessionRecord session) {
        return call(() -> delegate.supportsClientFiles(session));
    }

    @Override
    public Map<String, Object> clientFilesOperation(String tenantId, String sessionId,
            Map<String, Object> body) {
        return call(() -> delegate.clientFilesOperation(tenantId, sessionId, body));
    }

    @Override
    public boolean supportsMcpManagement() {
        return call(delegate::supportsMcpManagement);
    }

    @Override
    public Map<String, Object> mcpManagement(String tenantId, String sessionId) {
        return call(() -> delegate.mcpManagement(tenantId, sessionId));
    }

    @Override
    public Map<String, Object> manageMcp(String tenantId, String sessionId, Map<String, Object> command) {
        return call(() -> delegate.manageMcp(tenantId, sessionId, command));
    }

    @Override
    public Map<String, Object> mcpManagementOperation(String tenantId, String sessionId, String operationId) {
        return call(() -> delegate.mcpManagementOperation(tenantId, sessionId, operationId));
    }

    @Override
    public boolean supportsSessionExtensions() {
        return call(delegate::supportsSessionExtensions);
    }

    @Override
    public boolean supportsSkillAllowedTools() {
        return call(delegate::supportsSkillAllowedTools);
    }

    @Override
    public boolean supportsMcpTrust() {
        return call(delegate::supportsMcpTrust);
    }

    @Override
    public boolean supportsSubagentApprovalMode() {
        return call(delegate::supportsSubagentApprovalMode);
    }

    @Override
    public boolean supportsPackagePreparation() { return call(delegate::supportsPackagePreparation); }

    @Override
    public PreparedPackage preparePackage(Map<String, Object> metadata, InputStream source) {
        return call(() -> delegate.preparePackage(metadata, source));
    }

    @Override
    public PreparedPackage preparePackage(Map<String, Object> metadata, InputStream source, Instant deadline) {
        return call(() -> delegate.preparePackage(metadata, source, deadline));
    }

    @Override
    public Map<String, Object> inspectPackage(Map<String, Object> metadata, InputStream source) {
        return call(() -> delegate.inspectPackage(metadata, source));
    }

    @Override
    public Map<String, Object> previewPackage(Map<String, Object> metadata, InputStream source) {
        return call(() -> delegate.previewPackage(metadata, source));
    }

    @Override
    public boolean supportsRuntimeSkillImport() { return call(delegate::supportsRuntimeSkillImport); }

    @Override
    public Map<String, Object> runtimeSkillCandidates(String tenant, String session) {
        return call(() -> delegate.runtimeSkillCandidates(tenant, session));
    }

    @Override
    public Map<String, Object> runtimeSkillSnapshot(String tenant, String session, Map<String, Object> request) {
        return call(() -> delegate.runtimeSkillSnapshot(tenant, session, request));
    }

    @Override
    public Map<String, Object> runtimeSkillArchive(String tenant, String session, Map<String, Object> request) {
        return call(() -> delegate.runtimeSkillArchive(tenant, session, request));
    }

    @Override
    public Map<String, Object> applyExtensions(String tenantId, String sessionId, Map<String, Object> command) {
        return call(() -> delegate.applyExtensions(tenantId, sessionId, command));
    }

    @Override
    public Map<String, Object> continueExtensionOperation(String tenantId, String sessionId, String operationId, boolean recoverPrevious) {
        return call(() -> delegate.continueExtensionOperation(tenantId, sessionId, operationId, recoverPrevious));
    }

    @Override
    public boolean isWorkspaceFilesAvailable() {
        return call(delegate::isWorkspaceFilesAvailable);
    }

    @Override
    public boolean supportsLifecycle() {
        return call(delegate::supportsLifecycle);
    }

    @Override
    public boolean supportsLifecycle(String profile) {
        return call(() -> delegate.supportsLifecycle(profile));
    }

    @Override
    public boolean supportsSavedLifecycle(String profile) {
        return call(() -> delegate.supportsSavedLifecycle(profile));
    }

    @Override
    public void prepareLifecycleResources(OperationRecord operation) {
        run(() -> delegate.prepareLifecycleResources(operation));
    }

    @Override
    public void settleLifecycleResources(OperationRecord operation) {
        run(() -> delegate.settleLifecycleResources(operation));
    }

    @Override
    public boolean supportsFencedTitles() {
        return call(delegate::supportsFencedTitles);
    }

    @Override
    public JsonNode settleLifecycle(OperationRecord operation) {
        return call(() -> delegate.settleLifecycle(operation));
    }

    @Override
    public void detachLifecycle(OperationRecord operation) {
        run(() -> delegate.detachLifecycle(operation));
    }

    @Override
    public Attachment createOrLoad(String tenantId, String sessionId,
            boolean loadExisting) {
        return call(() -> delegate.createOrLoad(tenantId, sessionId, loadExisting));
    }

    @Override
    public Attachment createOrLoad(String tenantId, String sessionId,
            boolean loadExisting, boolean passiveManagedRuntimeRecovery) {
        return call(() -> delegate.createOrLoad(tenantId, sessionId, loadExisting, passiveManagedRuntimeRecovery));
    }

    @Override
    public Attachment recoverManagedRuntime(String tenantId, String sessionId,
            boolean cancellation) {
        return call(() -> delegate.recoverManagedRuntime(tenantId, sessionId, cancellation));
    }

    @Override
    public Attachment recoverManagedRuntime(String tenantId, String sessionId,
            boolean cancellation, String promptId) {
        return call(() -> delegate.recoverManagedRuntime(tenantId, sessionId, cancellation, promptId));
    }

    @Override
    public Attachment recoverManagedCancellation(String tenantId,
            String sessionId) {
        return call(() -> delegate.recoverManagedCancellation(tenantId, sessionId));
    }

    @Override
    public Attachment recoverManagedCancellation(String tenantId,
            String sessionId, String promptId) {
        return call(() -> delegate.recoverManagedCancellation(tenantId, sessionId, promptId));
    }

    @Override
    public Attachment recoverManagedFailureCancellation(String tenantId,
            String sessionId, String turnId, String dispatchOwner) {
        return call(() -> delegate.recoverManagedFailureCancellation(tenantId, sessionId, turnId, dispatchOwner));
    }

    @Override
    public Attachment recoverManagedFailureCancellation(String tenantId,
            String sessionId, String turnId, String dispatchOwner, String promptId) {
        return call(() -> delegate.recoverManagedFailureCancellation(tenantId, sessionId, turnId, dispatchOwner, promptId));
    }

    @Override
    public void discardManagedRecovery(String tenantId, String sessionId) {
        run(() -> delegate.discardManagedRecovery(tenantId, sessionId));
    }

    @Override
    public RecoveryStatus inspectRecovery(String tenantId, String sessionId, String promptId) {
        return call(() -> delegate.inspectRecovery(tenantId, sessionId, promptId));
    }

    @Override
    public RecoveryStatus inspectUnattachedRecovery(SessionRecord session, String promptId) {
        return call(() -> delegate.inspectUnattachedRecovery(session, promptId));
    }

    @Override
    public Attachment cachedRecoveryAttachment(String tenantId, String sessionId) {
        return call(() -> delegate.cachedRecoveryAttachment(tenantId, sessionId));
    }

    @Override
    public boolean recheckRecoveryCleanup(String tenantId, String sessionId, String promptId) {
        return call(() -> delegate.recheckRecoveryCleanup(tenantId, sessionId, promptId));
    }

    @Override
    public Admission submit(String tenantId, String sessionId, String promptId,
            List<Map<String, Object>> input, String payloadDigest) {
        return call(() -> delegate.submit(tenantId, sessionId, promptId, input, payloadDigest));
    }

    @Override
    public Admission submit(String tenantId, String sessionId, String promptId,
            List<Map<String, Object>> input, String payloadDigest, String ingestTurnId,
            BooleanSupplier dispatchLeased) {
        return call(() -> delegate.submit(tenantId, sessionId, promptId, input, payloadDigest, ingestTurnId,
                dispatchLeased));
    }

    @Override
    public Admission continueManagedRuntime(String tenantId,
            String sessionId, String promptId, String checkpointId,
            String activationId) {
        return call(() -> delegate.continueManagedRuntime(tenantId, sessionId, promptId, checkpointId, activationId));
    }

    @Override
    public Admission cancelManagedRuntime(String tenantId, String sessionId,
            String promptId, String checkpointId, String activationId) {
        return call(() -> delegate.cancelManagedRuntime(tenantId, sessionId, promptId, checkpointId, activationId));
    }

    @Override
    public SourceStream stream(String tenantId, String sessionId, long lastEventId,
            String eventEpoch) {
        return call(() -> streamBoundary(delegate.stream(tenantId, sessionId, lastEventId, eventEpoch)));
    }

    @Override
    public SourceStream observeStream(String tenantId, String sessionId, String bootId,
            long lastEventId, String eventEpoch) {
        return call(() -> streamBoundary(delegate.observeStream(tenantId, sessionId, bootId, lastEventId, eventEpoch)));
    }

    @Override
    public void resolveAction(
            String tenantId,
            String sessionId,
            String actionId,
            JsonNode response) {
        run(() -> delegate.resolveAction(tenantId, sessionId, actionId, response));
    }

    @Override
    public void cancel(String tenantId, String sessionId) {
        run(() -> delegate.cancel(tenantId, sessionId));
    }

    @Override
    public void cancelOriginalTurn(String tenantId, String sessionId, String promptId) {
        run(() -> delegate.cancelOriginalTurn(tenantId, sessionId, promptId));
    }

    @Override
    public Map<String, Object> runAutomationOperation(String tenantId,
            String sessionId, Map<String, Object> body) {
        return call(() -> delegate.runAutomationOperation(tenantId, sessionId, body));
    }

    @Override
    public void runChildOperation(String tenantId, String sessionId,
            Map<String, Object> body) {
        run(() -> delegate.runChildOperation(tenantId, sessionId, body));
    }

    @Override
    public Map<String, Object> runMessageOperation(String tenantId,
            String sessionId, Map<String, Object> body) {
        return call(() -> delegate.runMessageOperation(tenantId, sessionId, body));
    }

    @Override
    public Map<String, Object> runChannelOperation(String tenantId,
            String sessionId, Map<String, Object> body) {
        return call(() -> delegate.runChannelOperation(tenantId, sessionId, body));
    }

    @Override
    public void rename(String tenantId, String sessionId, String title) {
        run(() -> delegate.rename(tenantId, sessionId, title));
    }

    @Override
    public void rename(String tenantId, String sessionId, String title, long revision) {
        run(() -> delegate.rename(tenantId, sessionId, title, revision));
    }

    @Override
    public String closeSession(String tenantId, String sessionId) {
        return call(() -> delegate.closeSession(tenantId, sessionId));
    }

    @Override
    public List<AttachedSession> attachedSessions() {
        return call(delegate::attachedSessions);
    }

    @Override
    public List<String> observationBootIds() {
        return call(delegate::observationBootIds);
    }

    @Override
    public String writerIdentity() {
        return call(delegate::writerIdentity);
    }

    @Override
    public boolean activateForWake(String tenantId, String sessionId) {
        return call(() -> delegate.activateForWake(tenantId, sessionId));
    }

    @Override
    public void close() {
        run(delegate::close);
    }

    private static <T> T call(Supplier<T> operation) {
        try {
            return operation.get();
        } catch (RuntimeException error) {
            throw HarnessSdkValues.runtime(error);
        }
    }

    private static void run(Runnable operation) {
        try {
            operation.run();
        } catch (RuntimeException error) {
            throw HarnessSdkValues.runtime(error);
        }
    }

    private static SourceStream streamBoundary(SourceStream stream) {
        return new SourceStream() {
            @Override
            public String eventEpoch() {
                return call(stream::eventEpoch);
            }

            @Override
            public SourceEvent next() {
                return call(stream::next);
            }

            @Override
            public boolean recoveryBlocked(long afterEventId) {
                return call(() -> stream.recoveryBlocked(afterEventId));
            }

            @Override
            public void close() {
                run(stream::close);
            }
        };
    }
}
