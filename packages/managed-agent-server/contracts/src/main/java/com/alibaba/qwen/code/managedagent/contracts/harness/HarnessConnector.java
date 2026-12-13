package com.alibaba.qwen.code.managedagent.contracts.harness;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRuntimeRecovery;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.fasterxml.jackson.databind.JsonNode;

import java.io.IOException;
import java.io.InputStream;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;

public interface HarnessConnector extends AutoCloseable {
    public boolean isAvailable();

    /** Reattaches a SQL-proven unowned Session without trusting the local attachment cache. */
    public default void recoverForWake(String tenantId, String sessionId) {
        throw new UnsupportedOperationException("Hosted wake recovery is unavailable");
    }

    public default boolean supportsPublicChildAgents() { return false; }

    public default boolean supportsExternalPackageChildAgents() { return false; }

    /** The boot ID of the Harness that answered the lifecycle close, or null when no Harness was asked. */
    public default String closeSession(OperationRecord operation) {
        return closeSession(operation.tenantId(), operation.sessionId());
    }

    public default void runLifecycleChildOperation(OperationRecord operation, Map<String, Object> body) {
        runChildOperation(operation.tenantId(), operation.sessionId(), body);
    }

    public default Map<String, Object> releaseOwnership(String tenantId, String sessionId,
            String operationId, long expectedPlacementEpoch) {
        throw new UnsupportedOperationException("Harness ownership release is unavailable");
    }

    public default boolean supportsApprovalSelection() { return false; }

    public default boolean supportsLiveApprovalSelection() { return false; }

    public default boolean supportsAutoApproval() { return false; }

    public default boolean supportsPermissionRules() { return false; }

    public default boolean supportsAgentDefinitionApprovalSelection() { return false; }

    public default boolean supportsModelSelection() { return false; }

    public default boolean supportsPersonalMemory() { return false; }

    public default boolean supportsModelConfiguration() { return false; }

    public default boolean supportsUserMessageQueue() { return false; }

    public default boolean supportsContextCompression() { return false; }

    public default boolean supportsSideQueries() { return false; }

    /** Whether the Harness can push an admitted Turn's events (event-ingest/1). */
    public default boolean supportsEventIngest() { return false; }

    /**
     * Whether a work-pull poller with this instance and boot may claim: a live poller recorded with
     * {@link #recordHolderPoller} whose capabilities satisfy the shared active feature contract.
     */
    public default boolean acceptsWorkPullClaims(String instanceId, String bootId) { return false; }

    /**
     * Records a holder-channel poller and the capabilities document from its poll, which answers the capability
     * negotiation of its channel client, so a claim can be built for it before it holds any Session.
     */
    public default void recordHolderPoller(String instanceId, String bootId, byte[] capabilities) {
    }

    /** Whether the connector still waits for a shared feature contract; readiness stays down until then. */
    public default boolean awaitsContract() { return false; }

    /**
     * Database-time age of this Session's recorded claim demand when no live pull holder covers it,
     * or null when no demand is recorded or a live pull holder holds the Session.
     */
    public default Long unclaimedDemandAgeMillis(String tenantId, String sessionId) {
        return null;
    }

    /** Whether the same poller may retrieve its existing reservations while it is draining or has no free slot. */
    public default boolean acceptsWorkPullReoffers(String instanceId, String bootId) { return false; }

    /**
     * Whether the claimer of this placement has the features that its Session needs or, for the claim of a lifecycle
     * operation, that the operation needs.
     */
    public default boolean servesClaim(HarnessPlacementStore.Placement placement,
            HarnessPlacementStore.LifecycleClaim lifecycle) {
        return true;
    }

    /** Whether the poller negotiated linked package preparation. */
    public default boolean acceptsPackagePreparation(String instanceId, String bootId) {
        return true;
    }

    /** The passive load body a claimer runs for wake recovery, built for the claimed placement without sending it. */
    public default Map<String, Object> claimLoad(String tenantId, String sessionId, HarnessPlacementStore.Placement placement) {
        throw new UnsupportedOperationException("Work-pull claims are unavailable");
    }

    /** Runs after a push path records claim demand on this Java instance. */
    public default void onClaimDemand(Runnable listener) {
    }

    /** Runs after this Java instance queues a holder request for the Harness with this boot. */
    public default void onRequestQueued(Consumer<String> listener) {
    }

    /** Runs after this Java instance records a holder's reply, so a caller waiting for it here proceeds at once. */
    public default void requestAnswered(String tenantId, String requestId) {
    }

    /**
     * Runs after this Java instance records the terminal event that the Harness with this boot pushed for the
     * prompt, so this instance's client for that boot no longer treats the prompt as running.
     */
    public default void observeTerminal(String tenantId, String sessionId, String bootId, String promptId) {
    }

    /**
     * The boot of the live work poller that holds the Session, which is reached only through that poller's own
     * poll, or null when none does. A Turn on such a Session never opens a Harness event stream; a lapsed holder
     * is unreachable either way, and its Session waits for a claim.
     */
    public default String pullHolderBoot(String tenantId, String sessionId) {
        return null;
    }

    /** Asks the lease's Harness to push events before the local monotonic deadline. */
    public default void pushEvents(String tenantId, String sessionId, String holderBootId, String turnId,
            String promptId, String eventEpoch, long afterSequence, long deadlineNanos) {
        throw new UnsupportedOperationException("Hosted event push is unavailable");
    }

    /** Selects the process that runs a side query on the Session; only a pool without members places the Session. */
    public default SideQueryTarget prepareSideQuery(String tenantId, String sessionId) {
        throw new UnsupportedOperationException("Side queries are unavailable");
    }

    /** Sends a best-effort cancellation to the exact Harness process currently holding this side-query claim. */
    public default void cancelSideQuery(String tenantId, String sessionId, String queryId,
            String instanceId, String bootId, Map<String, Object> claim) {
    }

    public interface SideQueryTarget extends AutoCloseable {
        public String instanceId();
        public String bootId();
        public Map<String, Object> submit(Map<String, Object> body);
        public Map<String, Object> status(String queryId, Map<String, Object> claim);
        public void cancel(String queryId, Map<String, Object> claim);
        @Override public void close();
    }

    @FunctionalInterface
    public interface ContextCompressionSubmission {
        public Map<String, Object> submit();
    }

    public default ContextCompressionSubmission prepareContextCompression(String tenantId, String sessionId,
            Map<String, Object> body) {
        return () -> runContextCompression(tenantId, sessionId, body);
    }

    public default Map<String, Object> runContextCompression(String tenantId, String sessionId,
            Map<String, Object> body) {
        throw new UnsupportedOperationException("Context compression is unavailable");
    }

    public default Map<String, Object> readContextCompression(String tenantId, String sessionId,
            String operationId) {
        throw new UnsupportedOperationException("Context compression is unavailable");
    }

    public default boolean supportsPlanMode() { return false; }

    public default boolean supportsInputAttachments() { return false; }

    public default boolean supportsSessionSkills() { return false; }

    public default boolean supportsMcpManagement() { return false; }

    public default Map<String, Object> mcpManagement(String tenantId, String sessionId) {
        throw new UnsupportedOperationException("MCP management is unavailable");
    }

    public default Map<String, Object> manageMcp(String tenantId, String sessionId, Map<String, Object> command) {
        throw new UnsupportedOperationException("MCP management is unavailable");
    }

    public default Map<String, Object> mcpManagementOperation(String tenantId, String sessionId, String operationId) {
        throw new UnsupportedOperationException("MCP management is unavailable");
    }

    public default boolean supportsClientFiles() { return false; }

    public default boolean supportsTurnHostActions() { return false; }

    /**
     * Session-aware client-files admission: must answer the same question the
     * register route answers, so the capability is never advertised for a
     * Session whose registration the Harness would refuse (foregroundOnly or
     * no tool profile). Defaults to the parameterless capability.
     */
    public default boolean supportsClientFiles(StoreModels.SessionRecord session) {
        return supportsClientFiles();
    }

    /** Registers or unregisters the Session's client filesystem relay. */
    public default Map<String, Object> clientFilesOperation(String tenantId, String sessionId, Map<String, Object> body) {
        throw new UnsupportedOperationException("Client files registration is unavailable");
    }

    public default boolean supportsSessionExtensions() { return false; }

    public default boolean supportsSkillAllowedTools() { return false; }

    public default boolean supportsMcpTrust() { return false; }

    public default boolean supportsSubagentApprovalMode() { return false; }

    public default boolean supportsPackagePreparation() { return false; }

    public record PreparedPackage(Map<String, Object> descriptor, InputStream archive) implements AutoCloseable {
        @Override public void close() throws IOException { archive.close(); }
    }

    public default PreparedPackage preparePackage(Map<String, Object> metadata, InputStream source) {
        throw new UnsupportedOperationException("Managed package preparation is unavailable");
    }

    public default PreparedPackage preparePackage(Map<String, Object> metadata, InputStream source, Instant deadline) {
        return preparePackage(metadata, source);
    }

    public default Map<String, Object> inspectPackage(Map<String, Object> metadata, InputStream source) {
        throw new UnsupportedOperationException("Managed package inspection is unavailable");
    }

    public default Map<String, Object> previewPackage(Map<String, Object> metadata, InputStream source) {
        throw new UnsupportedOperationException("Managed package preview is unavailable");
    }

    public default boolean supportsRuntimeSkillImport() { return false; }

    public default Map<String, Object> runtimeSkillCandidates(String tenant, String session) {
        throw new UnsupportedOperationException("Runtime Skill import is unavailable");
    }

    public default Map<String, Object> runtimeSkillSnapshot(String tenant, String session, Map<String, Object> request) {
        throw new UnsupportedOperationException("Runtime Skill import is unavailable");
    }

    public default Map<String, Object> runtimeSkillArchive(String tenant, String session, Map<String, Object> request) {
        throw new UnsupportedOperationException("Runtime Skill import is unavailable");
    }

    public default Map<String, Object> applyExtensions(String tenantId, String sessionId, Map<String, Object> command) {
        throw new UnsupportedOperationException("Extension management is unavailable");
    }

    public default Map<String, Object> continueExtensionOperation(String tenantId, String sessionId, String operationId, boolean recoverPrevious) {
        throw new UnsupportedOperationException("Extension management is unavailable");
    }

    public default boolean isWorkspaceFilesAvailable() {
        return false;
    }

    public default boolean supportsLifecycle() { return false; }

    public default boolean supportsLifecycle(String profile) {
        return WorkspaceToolProfiles.FILES.equals(profile) && supportsLifecycle();
    }

    default boolean supportsSavedLifecycle(String profile) {
        return supportsLifecycle(profile);
    }

    public default void prepareLifecycleResources(StoreModels.OperationRecord operation) {
        throw new UnsupportedOperationException("Hosted resource lifecycle is unavailable");
    }

    public default void settleLifecycleResources(StoreModels.OperationRecord operation) {
        throw new UnsupportedOperationException("Hosted resource lifecycle is unavailable");
    }

    public default boolean supportsFencedTitles() { return false; }

    public default JsonNode settleLifecycle(StoreModels.OperationRecord operation) {
        throw new UnsupportedOperationException("Hosted lifecycle is unavailable");
    }

    public default void detachLifecycle(StoreModels.OperationRecord operation) {
        throw new UnsupportedOperationException("Hosted lifecycle is unavailable");
    }

    public Attachment createOrLoad(String tenantId, String sessionId,
            boolean loadExisting);

    public default Attachment createOrLoad(String tenantId, String sessionId,
            boolean loadExisting, boolean passiveManagedRuntimeRecovery) {
        return createOrLoad(tenantId, sessionId, loadExisting);
    }

    /**
     * Loads a previously attached Session for a Turn takeover, settling or
     * reporting its parked Runtime executions. A plain cold load must stay
     * inert, so only this path may touch the Broker for a parked Turn.
     */
    public default Attachment recoverManagedRuntime(String tenantId, String sessionId,
            boolean cancellation) {
        throw new UnsupportedOperationException(
                "Managed Runtime recovery is unavailable");
    }

    public default Attachment recoverManagedRuntime(String tenantId, String sessionId,
            boolean cancellation, String promptId) {
        throw new UnsupportedOperationException("Targeted Runtime recovery is unavailable");
    }

    /**
     * Sends the cancellation takeover load even when this Harness already
     * serves the Session: a plain cancel the daemon refused with
     * {@code hosted_turn_recovery_required} is payable only by that load,
     * while the healthy-attachment shortcut would answer from cache and
     * never tell the daemon (R9-P1-2).
     */
    public default Attachment recoverManagedCancellation(String tenantId,
            String sessionId) {
        throw new UnsupportedOperationException(
                "Managed Runtime recovery is unavailable");
    }

    public default Attachment recoverManagedCancellation(String tenantId,
            String sessionId, String promptId) {
        throw new UnsupportedOperationException("Targeted Runtime recovery is unavailable");
    }

    public default Attachment recoverManagedFailureCancellation(String tenantId,
            String sessionId, String turnId, String dispatchOwner) {
        throw new UnsupportedOperationException(
                "Managed Runtime recovery is unavailable");
    }

    public default Attachment recoverManagedFailureCancellation(String tenantId,
            String sessionId, String turnId, String dispatchOwner, String promptId) {
        throw new UnsupportedOperationException("Targeted Runtime recovery is unavailable");
    }

    /**
     * Discards the takeover snapshot cached for a Session so the next
     * recovery load re-reads the parked Runtime state instead of answering
     * from a report already known to be stale.
     */
    public default void discardManagedRecovery(String tenantId, String sessionId) {
    }

    public record RecoveryStatus(String state, String reasonCode, String promptId,
            boolean inputSettled, boolean continuationReady, boolean nextTurnAllowed) {}

    /** Inspects an existing attachment without loading or acquiring anything. */
    public default RecoveryStatus inspectRecovery(String tenantId, String sessionId, String promptId) {
        return null;
    }

    /**
     * Reads resident evidence for a Session view without supplying replay identity.
     * Returns null when the connector has no resident evidence. A failed read throws.
     */
    public default RecoveryStatus inspectUnattachedRecovery(StoreModels.SessionRecord session, String promptId) {
        return null;
    }

    /** Returns only cached replay identity, without loading or acquiring anything. */
    public default Attachment cachedRecoveryAttachment(String tenantId, String sessionId) {
        return null;
    }

    /** Returns false when the original terminal cleanup cannot safely be retried. */
    public default boolean recheckRecoveryCleanup(String tenantId, String sessionId, String promptId) {
        return false;
    }

    public Admission submit(String tenantId, String sessionId, String promptId,
            List<Map<String, Object>> input, String payloadDigest);

    /**
     * Submits and asks the Harness to push the Turn's events; see {@link #supportsEventIngest()}. A prompt queued
     * for the Harness's poll keeps waiting there for as long as {@code dispatchLeased} reports the Turn's dispatch
     * lease held.
     */
    public default Admission submit(String tenantId, String sessionId, String promptId,
            List<Map<String, Object>> input, String payloadDigest, String ingestTurnId,
            BooleanSupplier dispatchLeased) {
        throw new UnsupportedOperationException("Hosted event ingest is unavailable");
    }

    public default Admission continueManagedRuntime(String tenantId,
            String sessionId, String promptId, String checkpointId,
            String activationId) {
        throw new UnsupportedOperationException(
                "Managed Runtime continuation is unavailable");
    }

    public default Admission cancelManagedRuntime(String tenantId, String sessionId,
            String promptId, String checkpointId, String activationId) {
        throw new UnsupportedOperationException(
                "Managed Runtime cancellation is unavailable");
    }

    public SourceStream stream(String tenantId, String sessionId, long lastEventId,
            String eventEpoch);

    /** A cold observation may passively load the original boot, but must never drive continuation. */
    public default SourceStream observeStream(String tenantId, String sessionId, String bootId,
            long lastEventId, String eventEpoch) {
        throw new UnsupportedOperationException("Read-only Harness observation is unavailable");
    }

    public default void resolveAction(
            String tenantId,
            String sessionId,
            String actionId,
            JsonNode response) {
        throw new UnsupportedOperationException("Hosted Actions are unavailable");
    }

    public void cancel(String tenantId, String sessionId);

    public default void cancelOriginalTurn(String tenantId, String sessionId, String promptId) {
        throw new UnsupportedOperationException("Targeted cancellation is unavailable");
    }

    /**
     * H6b/H6c: one automation operation onto the Session's journal, from the
     * control plane's automation service and scanner (define_schedule,
     * retire_schedule, fire_run, reconcile_run, cancel_run). The answer
     * carries the committed operation result; a cancel_run may still be
     * awaiting its Turn's physical settlement.
     */
    public default Map<String, Object> runAutomationOperation(String tenantId,
            String sessionId, Map<String, Object> body) {
        throw new UnsupportedOperationException(
                "Automation operations are unavailable");
    }

    /**
     * H4b: one child operation onto the Session's journal, from the
     * control plane's relay (dispatch/attach/result/accept/cancel/
     * close-scope). The Hosted side settles it before answering.
     */
    public default void runChildOperation(String tenantId, String sessionId,
            Map<String, Object> body) {
        throw new UnsupportedOperationException(
                "Child operations are unavailable");
    }

    /**
     * H4d-b: one session message operation onto the Session's journal,
     * from the control plane's message relay (handover, receive, accepted,
     * consumed, cancelled, rejected, unknown, consume), and the child
     * result relay's stop of a stopped run's message turns (stop). The
     * Hosted side settles it before answering. A receive or consume starts
     * work in the Session, so it takes the same Workspace admission as a
     * submit. H4e-b3's command operations ride the same route when the body
     * names a command id, and a settled {@code execute} answers with the
     * reply the relay copies back.
     */
    public default Map<String, Object> runMessageOperation(String tenantId,
            String sessionId, Map<String, Object> body) {
        throw new UnsupportedOperationException(
                "Message operations are unavailable");
    }

    /**
     * H5b/H5c: one channel operation onto the Session's journal, from the
     * control plane's channel service (submit_input, claim_delivery,
     * segment_receipt, settle_delivery, cancel_delivery, resend_delivery).
     * The Hosted side settles it before answering, and the answer carries
     * the operation's result.
     */
    public default Map<String, Object> runChannelOperation(String tenantId,
            String sessionId, Map<String, Object> body) {
        throw new UnsupportedOperationException(
                "Channel operations are unavailable");
    }

    public void rename(String tenantId, String sessionId, String title);

    public default void rename(String tenantId, String sessionId, String title, long revision) {
        throw new UnsupportedOperationException("Fenced Session titles are unavailable");
    }

    /**
     * Closes the Session and returns the boot ID of the Harness that
     * answered. A Harness that does not hold the Session answers too.
     */
    public String closeSession(String tenantId, String sessionId);

    /**
     * The Sessions this control-plane node holds an attachment for. An
     * attachment is a cache entry, not ownership: it outlives a lapsed lease
     * or a takeover by another node, so the EventTransport owner-side
     * subscription (design 2026-10-04-managed-agent-event-transport, §11)
     * narrows it by SQL to the Sessions whose journal this node's Harness
     * writes. A connector without attachments holds nothing.
     */
    public default List<AttachedSession> attachedSessions() {
        return List.of();
    }

    /** Boot identities this connector can observe without taking over a placement. */
    public default List<String> observationBootIds() {
        return List.of();
    }

    /**
     * The writer id this node's Harness acquires Session journals under, or
     * null while there is none (no client yet, or the connector is closed).
     */
    public default String writerIdentity() {
        return null;
    }

    /**
     * Loads a Session whose committed wake nobody holds, so its wake pump runs
     * the waiting input (EventTransport wake consumer, phase MQ2c). A wake
     * drives new work, so this takes the new-work admission the relay verbs
     * take. The caller must have observed no live writer under the SQL wake
     * fence: under that fence a cached attachment is stale (a suspended
     * Session's sealed writer leaves one behind), so this removes exactly the
     * observed reference and its recovery marker before the recovery load.
     * The MCP management cache holds its own references (a management-only
     * load never publishes into the attachment map), so its observed
     * reference is evicted under the same per-key identity rule.
     * A concurrent load that published a newer attachment keeps it, and this
     * returns false, loading nothing, when the Session is already held.
     */
    public default boolean activateForWake(String tenantId, String sessionId) {
        throw new UnsupportedOperationException(
                "Hosted wake activation is unavailable");
    }

    @Override
    default void close() {
    }

    public record AttachedSession(String tenantId, String sessionId, String writerIdentity, long placementEpoch) {
        public AttachedSession(String tenantId, String sessionId) {
            this(tenantId, sessionId, null, 0);
        }
    }

    public record Attachment(String bootId, HarnessRuntimeRecovery runtimeRecovery,
            Long lastEventId, String eventEpoch) {
        public Attachment(String bootId) {
            this(bootId, null, null, null);
        }

        public Attachment(String bootId,
                HarnessRuntimeRecovery runtimeRecovery) {
            this(bootId, runtimeRecovery, null, null);
        }
    }

    public record Admission(long lastEventId, String eventEpoch) {
    }

    public record SourceEvent(Long id, long deltaSeq, String messageId,
            String type, Object data, String promptId,
            Map<String, Object> metadata) {
        public SourceEvent(Long id, String type, Object data, String promptId,
                Map<String, Object> metadata) {
            this(id, 0L, null, type, data, promptId, metadata);
        }

        public boolean ephemeralDelta() {
            return deltaSeq > 0;
        }
    }

    public interface SourceStream extends AutoCloseable {
        public String eventEpoch();

        public SourceEvent next();

        public default boolean recoveryBlocked(long afterEventId) {
            return false;
        }

        @Override
        public void close();
    }
}
