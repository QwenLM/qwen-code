package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;

/**
 * Executes protocol operations against one attested Runtime lease.
 *
 * <p>Acquire and release must be idempotent by Runtime Session identifier.
 * Execute results must contain a string {@code executionStatus}. Cancel
 * results must contain {@code state} with one of {@code prepared},
 * {@code executing}, {@code cancel_requested}, {@code settled}, or
 * {@code unknown}; a settled response must also contain a valid execution
 * result. Status results use the same states. Release acknowledges
 * completion only with {@code true}.
 */
public interface RuntimeTransport {
    public default CompletionStage<Map<String, Object>> executeV4(
            RuntimeLease lease,
            RuntimeSession session,
            Map<String, Object> reference,
            Map<String, Object> payload,
            Map<String, Object> capture) {
        return CompletableFuture.failedFuture(
                new RuntimeBrokerException(
                        501,
                        "runtime_tool_v4_unsupported",
                        "Runtime measurements are unavailable.",
                        false));
    }

    public default CompletionStage<Map<String, Object>> statusV4(
            RuntimeLease lease,
            RuntimeSession session,
            Map<String, Object> reference,
            long afterSequence) {
        return CompletableFuture.failedFuture(
                new RuntimeBrokerException(
                        501,
                        "runtime_tool_v4_unsupported",
                        "Runtime measurements are unavailable.",
                        false));
    }

    public default CompletionStage<Map<String, Object>> cancelV4(
            RuntimeLease lease, RuntimeSession session, Map<String, Object> reference) {
        return CompletableFuture.failedFuture(
                new RuntimeBrokerException(
                        501,
                        "runtime_tool_v4_unsupported",
                        "Runtime measurements are unavailable.",
                        false));
    }

    public default CompletionStage<Void> acknowledgeV4(
            RuntimeLease lease,
            RuntimeSession session,
            Map<String, Object> reference,
            Map<String, Object> result,
            Map<String, Object> receipt) {
        return CompletableFuture.failedFuture(
                new RuntimeBrokerException(
                        501,
                        "runtime_tool_v4_unsupported",
                        "Runtime measurements are unavailable.",
                        false));
    }

    public default CompletionStage<Map<String, Object>> extensionControl(RuntimeBindingRecord runtime,
            String harnessSessionId, Map<String, Object> operation) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "managed_extension_unavailable", "Extension metadata controls are unavailable.", false));
    }

    /** Closes a parked owner's idle MCP connections; refused while it has pending work. */
    public default CompletionStage<Void> reclaimMcp(RuntimeLease lease, RuntimeSession session) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "managed_mcp_management_unavailable", "Runtime MCP reclamation is unavailable.", false));
    }

    public default CompletionStage<List<Map<String, Object>>> mcpDefinitions(RuntimeBindingRecord runtime) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "managed_mcp_management_unavailable", "Runtime MCP definitions are unavailable.", false));
    }

    /**
     * Re-proves the identity behind a restored lease. The default fails
     * closed: a transport that cannot attest can never adopt a binding.
     */
    public default CompletionStage<RuntimeAttestation> attest(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        CompletableFuture<RuntimeAttestation> failed =
                new CompletableFuture<>();
        failed.completeExceptionally(new RuntimeBrokerException(503,
                "runtime_broker_attestation_unavailable",
                "Runtime transport does not support attestation.", false));
        return failed;
    }

    /**
     * Installs directory context only; does not activate a Session. The
     * Session record must be ACQUIRING or READY and name this binding at its
     * current generation. The binding must be READY with no drain requested
     * and hold the Session's placement: its scope and, under session
     * isolation, its Harness Session.
     */
    public default CompletionStage<Map<String, Object>> installContext(
            RuntimeBindingRecord runtime, RuntimeSessionRecord session,
            String operationId, ContextBinding binding) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "managed_runtime_incompatible",
                "Runtime transport does not support context installation.", false));
    }

    public CompletionStage<Void> acquire(RuntimeLease lease,
            RuntimeSession session);

    public default CompletionStage<Map<String, Object>> installPublisher(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> publisher, Long writerGeneration) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "managed_tool_publisher_unavailable",
                "Runtime transport does not support output publication.", false));
    }

    public default CompletionStage<Map<String, Object>> acknowledge(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference,
            Map<String, Object> receipt) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "managed_tool_result_acknowledge_unsupported",
                "Runtime transport does not support result acknowledgement.", false));
    }

    public CompletionStage<Object> control(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> operation);

    public CompletionStage<Map<String, Object>> execute(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference);

    /** Releases the worker journal payload only after the original v2 result is durable. */
    public default CompletionStage<Void> acknowledgeV2(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference) {
        return CompletableFuture.completedFuture(null);
    }

    public default CompletionStage<Void> detachPublisher(
            RuntimeLease lease, RuntimeSession session, Long writerGeneration) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "runtime_publisher_detach_unsupported",
                "Runtime transport does not support Shell publisher detach.", false));
    }

    public default CompletionStage<Map<String, Object>> pullObservations(
            RuntimeLease lease, String executionCallId, long afterSeq,
            long ackThrough, int waitMs, int maxEntries) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "runtime_observation_pull_unsupported",
                "Runtime transport does not support observation pull.", false));
    }

    public default CompletionStage<Void> installPublication(RuntimeLease lease,
            RuntimeSession session, RuntimePublicationGrant grant) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "runtime_publication_unsupported",
                "Runtime transport does not support publication grants.", false));
    }

    public default CompletionStage<Map<String, Object>> executeV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference,
            Map<String, Object> payload, Map<String, Object> capture) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "runtime_tool_v3_unsupported",
                "Runtime transport does not support Tool v3.", false));
    }

    public default CompletionStage<Map<String, Object>> statusV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference,
            long afterSequence) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "runtime_tool_v3_unsupported", "Runtime transport does not support Tool v3 status.", false));
    }

    public default CompletionStage<Map<String, Object>> cancelV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "runtime_tool_v3_unsupported", "Runtime transport does not support Tool v3 cancel.", false));
    }

    public default CompletionStage<Map<String, Object>> acknowledgeV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference,
            Map<String, Object> receipt) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "runtime_tool_v3_unsupported", "Runtime transport does not support Tool v3 ACK.", false));
    }

    public default CompletionStage<Map<String, Object>> execute(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference,
            Map<String, Object> payload) {
        Map<String, Object> request = new LinkedHashMap<>(reference);
        request.remove("dispatchMode");
        request.putAll(payload);
        return execute(lease, session, Map.copyOf(request));
    }

    public CompletionStage<Map<String, Object>> cancel(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference);

    /**
     * Looks up the original invocation by its {@code reference} without
     * preparing, attaching, or executing anything. {@code afterSequence} is
     * the last result sequence the Broker recorded; this contract version
     * returns no events after it. The result contains only {@code state},
     * plus {@code result} when the state is {@code settled}. {@code unknown}
     * means this Runtime holds no record of the reference; it is never
     * evidence that the call did not run. A settled result is the Runtime's
     * own terminal answer, {@code not_started} included. The call must not
     * block, and its stage must complete in bounded time; the service also
     * abandons it after the operation lease duration. Settling runs
     * repository work on the thread that completes the stage, so a
     * transport should not complete it on an I/O thread. The default fails
     * closed, so a transport without the lookup can never settle an
     * execution.
     *
     * <p>An HTTP adapter must validate the wire envelope and project it to
     * this shape, stripping {@code protocolVersion} and {@code lastSequence}.
     * The Broker does not consume the Runtime's response cursor yet.
     */
    public default CompletionStage<Map<String, Object>> status(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference,
            long afterSequence) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "runtime_execution_status_unsupported",
                "Runtime transport does not support execution lookup.",
                false));
    }

    /**
     * Asks the Runtime to give up an invocation that it does not know because its process was replaced. Completes with
     * the identity of the evidence once everything of the previous process is gone and the Runtime refuses the
     * invocation for good, or with null when it cannot prove that.
     */
    public default CompletionStage<String> fence(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference) {
        return CompletableFuture.completedFuture(null);
    }

    /** Whether this Worker declared that it can run and supervise work that outlives its call. */
    public default boolean supportsBackgroundWork(RuntimeLease lease) {
        return false;
    }

    public CompletionStage<Boolean> release(RuntimeLease lease,
            RuntimeSession session);

    /** Opens the original external worker's capture channel for one foreground Shell execution. */
    public default CompletionStage<String> externalPublicationBegin(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, long registrationRevision,
            Map<String, Object> reference, Map<String, Object> capture, long expiresAt, String captureId) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "runtime_external_publication_unsupported",
                "Runtime transport does not support external Shell publication.", false));
    }

    /** Renews an external capture channel to the granted execution horizon. */
    public default CompletionStage<Void> externalPublicationRenew(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, long registrationRevision,
            String channelId, long expiresAt) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "runtime_external_publication_unsupported",
                "Runtime transport does not support external Shell publication.", false));
    }

    /** Retires an external capture channel whose execution never started. */
    public default CompletionStage<Void> externalPublicationDiscard(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, long registrationRevision,
            String executionCallId) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "runtime_external_publication_unsupported",
                "Runtime transport does not support external Shell publication.", false));
    }

    /** Reads one bounded capture block and acknowledges sequences through the supplied cursor. */
    public default CompletionStage<Map<String, Object>> externalPublicationRead(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, long registrationRevision,
            String channelId, String streamId, long sequence, long acknowledgedSequence) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "runtime_external_publication_unsupported",
                "Runtime transport does not support external Shell publication.", false));
    }

    /**
     * Acknowledges the delivered final sequences of both streams in one exchange
     * without re-reading payload bytes.
     */
    public default CompletionStage<Void> externalPublicationAck(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, long registrationRevision,
            String channelId, long stdoutSequence, long stderrSequence) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "runtime_external_publication_unsupported",
                "Runtime transport does not support external Shell publication.", false));
    }

    /** Checks the external publication lane for the original lease and registered storage revision. */
    public default CompletionStage<Boolean> externalPublicationReady(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, long registrationRevision) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(503,
                "runtime_broker_attestation_unavailable",
                "Runtime transport does not support external publication attestation.", false));
    }

    /** Returns true only for a verified, previously confirmed file drain. Never sends a stop. */
    default CompletionStage<Boolean> recoverExternalFileDrain(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, long registrationRevision) {
        return CompletableFuture.completedFuture(false);
    }

    /** Stops only the attested original external Workspace, after the Broker has admitted its drain. */
    public default CompletionStage<Void> stopExternalWorkspaceDrained(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, long registrationRevision) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "runtime_external_drain_unsupported",
                "Runtime transport does not support external Workspace drain.", false));
    }

    public default void requireExecutionAdmission(RuntimeLease lease, RuntimeSession session) { }

    /**
     * Frees only the Workspace execution mount the Session holds, leaving
     * the Session itself — its READY identity, its renewals and every later
     * full {@link #release} — untouched. The recovery-blocked turn of a
     * managed Workspace Session parks alive forever by contract; its mount
     * lease is what must not park with it, or every later tool turn on the
     * same storage wedges behind it (#13800). Only a Workspace-owning
     * transport vouches for that distinction, so the default fails closed.
     */
    public default CompletionStage<Boolean> releaseMount(RuntimeLease lease,
            RuntimeSession session) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(501,
                "workspace_mount_release_unsupported",
                "Runtime transport does not support Workspace mount release.",
                false));
    }

    /**
     * Finishes durable ownership for a Session the Broker has already retired.
     * The caller must hold durable proof that the Runtime stopped holding the
     * Session — a persisted drain receipt matching the binding and no active
     * executions — and must never call this on a mere transport failure. A
     * transport without durable ownership has nothing to clear.
     */
    public default CompletionStage<Boolean> releaseRetired(RuntimeLease lease,
            RuntimeSession session) {
        return CompletableFuture.completedFuture(true);
    }

    /**
     * Claims the Workspace execution mount again for an acquired Session
     * whose mount was handed back by {@link #releaseMount}; a mount the
     * Session still holds is left as it is. A transport without Workspace
     * ownership has no mount to claim.
     */
    public default CompletionStage<Void> reclaimMount(RuntimeLease lease,
            RuntimeSession session) {
        return CompletableFuture.completedFuture(null);
    }

    /** Claims the recorded mount when the Broker recovers an existing Session. */
    public default CompletionStage<Void> reclaimRecoveryMount(RuntimeLease lease, RuntimeSession session) {
        return reclaimMount(lease, session);
    }
}
