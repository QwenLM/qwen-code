package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;

/** Ensures one physical Runtime resource for a claimed placement. */
public interface RuntimeProvisioner extends AutoCloseable {
    /** Retries for the same request must converge on one live resource. */
    public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request);

    /**
     * Stable kind identifier persisted next to the resource handle so a
     * restored binding is never reconciled by a different provisioner. The
     * default marks a placement without durable identity.
     */
    public default String kind() {
        return "legacy";
    }

    /** Exact provider identities a routing provisioner may dispatch. */
    public default boolean supportsKind(String provisionerKind) {
        return kind().equals(provisionerKind);
    }

    /** Creates placement identity from trusted embedding configuration. */
    public default RuntimeProvisionRequest createRequest(RuntimeScope scope,
            String isolationKey) {
        return new RuntimeProvisionRequest(scope, isolationKey, kind());
    }

    /**
     * Creates placement identity for a Harness Session: the Session id resolves
     * and authorizes the placement while the isolation key may stay empty on a
     * shared (Workspace-isolated) request. The default keeps the isolation-key
     * contract.
     */
    public default RuntimeProvisionRequest createRequest(RuntimeScope scope,
            String isolationKey, String harnessSessionId) {
        return createRequest(scope, isolationKey);
    }

    /** Short, bounded pre-create admission only; never creates a resource or calls a worker. */
    public default void reserveResource(RuntimeBindingRecord binding) {
    }

    /** Returns the startup provider for replay of the saved seed under the Broker's drain fence and claim. */
    default RuntimeProvisioner drainProvisioner(RuntimeBindingRecord binding) {
        return null;
    }

    /**
     * Provisions with credentials the Broker created and persisted, so a
     * later Broker process can prove the same identity. The default ignores
     * the seed; such a provisioner can never pass reconciliation.
     */
    public default CompletionStage<RuntimeLease> provision(
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        return provision(request);
    }

    /**
     * Provisions with Broker-created credentials and optionally returns the
     * {@link RuntimeAttestation} already fetched during startup verification.
     * The Broker still validates a returned attestation independently before
     * recording the binding ready.
     */
    public default CompletionStage<ProvisionedRuntime> provisionAttested(
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        return provision(request, seed).thenApply(
                lease -> lease == null ? null : new ProvisionedRuntime(lease, null));
    }

    /** Lease returned by provisioning together with any startup attestation already obtained. */
    public record ProvisionedRuntime(RuntimeLease lease, RuntimeAttestation attestation) {
        public ProvisionedRuntime {
            if (lease == null) {
                throw new IllegalArgumentException("lease is required");
            }
        }
    }

    /**
     * Ensures the physical resource for a durable placement and returns its
     * scheduler handle. The default fails: a provisioner that opts into a
     * durable kind must implement the durable provisioning path.
     */
    public default CompletionStage<RuntimeResourceHandle> ensureResource(
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeResourceHandle knownHandle) {
        CompletableFuture<RuntimeResourceHandle> failed =
                new CompletableFuture<>();
        failed.completeExceptionally(new UnsupportedOperationException(
                "Provisioner does not support durable recovery"));
        return failed;
    }

    /**
     * Observes the physical resource behind a restored binding without
     * creating or replacing it. The default proves nothing, so a restored
     * binding waits and never guesses.
     * <p>
     * The broker keeps the recovery claim renewed for the duration of the
     * call, so a slow observation may take as long as the provisioner's own
     * declared waits. A call that never answers at all is backstopped well
     * past those waits and surfaces as a retryable
     * {@code runtime_broker_reconcile_timeout}. Implementations must not
     * block the calling thread: renewal ticks run on the service's own
     * pool, but the caller may be a completion thread shared with other
     * work, so hand long waits to another executor and return a pending
     * stage.
     */
    public default CompletionStage<RuntimeObservation> reconcile(
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeResourceHandle handle, RuntimeLease lastLease) {
        return CompletableFuture.completedFuture(
                RuntimeObservation.unknown(handle));
    }

    /**
     * Whether the provider confirms that the Worker of a saved binding is gone for good. It changes nothing:
     * {@link #reconcile} returns the same fact as evidence.
     */
    default CompletionStage<Boolean> isTerminated(RuntimeBindingRecord binding) {
        return CompletableFuture.completedFuture(false);
    }

    /**
     * Whether the provider says that the Worker of a saved binding still runs. It changes nothing. The default
     * knows nothing, and {@code false} is never a proof that the Worker has stopped.
     */
    default CompletionStage<Boolean> isRunning(RuntimeBindingRecord binding) {
        return CompletableFuture.completedFuture(false);
    }

    /**
     * Clears only physical holders of the saved generation after durable stop proof.
     * The same backstop as {@link #reconcile} applies: the claim stays
     * renewed for the call, and a never-answering call is retried later.
     */
    public default CompletionStage<Void> recoverResources(RuntimeBindingRecord binding) {
        if (binding.getRequest().isManagedContext()) {
            return CompletableFuture.failedFuture(new RuntimeBrokerException(409,
                    "runtime_broker_recovery_blocked", "Workspace recovery cleanup is unavailable.", false));
        }
        return CompletableFuture.completedFuture(null);
    }

    public default boolean supportsDrainedStop() {
        return false;
    }

    /** Implementation eligibility only; a saved original still requires binding proof. */
    default boolean supportsDrainedStopKind(String kind) {
        return kind != null && supportsKind(kind) && supportsDrainedStop();
    }

    /** Stop eligibility belongs to the saved placement, not another routed provider. */
    public default boolean supportsDrainedStop(RuntimeBindingRecord binding) {
        return binding != null && supportsKind(binding.getRequest().getProvisionerKind()) && supportsDrainedStop();
    }

    /** Return a PID only for an exact, verified local registration. */
    public default Long registeredLocalPid(String requestId, String handleJson) {
        return null;
    }

    public default void trimIdleWorker(RuntimeBindingRecord released) { }

    /** Read-only recovery. A null receipt still requires the full acknowledgement and stop sequence. */
    default CompletionStage<RuntimeDrainReceipt> recoverDrainReceipt(RuntimeBindingRecord binding) {
        return CompletableFuture.completedFuture(null);
    }

    public default CompletionStage<RuntimeDrainReceipt> stopDrained(RuntimeBindingRecord binding) {
        return CompletableFuture.failedFuture(new RuntimeBrokerException(409,
                "workspace_close_identity_unverified", "Durable worker stop is unavailable.", false));
    }

    /** Whether saved startup identity can be observed without relaunching it. */
    public default boolean supportsStartupRecovery(RuntimeResourceHandle handle) {
        return false;
    }

    /**
     * Proves a lease this process already treats as ready still answers
     * attestation. The default accepts the in-memory lease.
     */
    public default CompletionStage<Void> confirm(RuntimeProvisionRequest request,
            RuntimeLease lease) {
        return CompletableFuture.completedFuture(null);
    }

    /**
     * Whether a failed confirmation can be retried against the same owned,
     * still-live resource. Unknown implementations keep the binding fenced.
     */
    public default boolean canRetryFailedConfirm(RuntimeLease lease) {
        return false;
    }

    /**
     * Tears down the resource behind a lease the caller has decided to
     * discard, keyed by the complete lease identity so a fenced loser can
     * never kill the winning resource for the same request. The default
     * has nothing to release.
     */
    public default CompletionStage<Void> release(RuntimeProvisionRequest request,
            RuntimeLease lease) {
        return CompletableFuture.completedFuture(null);
    }

    /**
     * Releases process-local placement state for a durably terminal binding;
     * never stops a worker or modifies durable state.
     */
    public default void forgetPlacement(RuntimeBindingRecord binding) {
    }

    /**
     * Cheap local check whether the resource behind a lease is still
     * usable. The default has no resource that can die.
     */
    public default boolean isUsable(RuntimeLease lease) {
        return true;
    }

    /**
     * Configures tracing on provisioner-owned transports and background executors.
     * Implementations with no outbound worker transport or executor ignore it.
     */
    default void configureTracer(ManagedTracer tracer) {
    }

    @Override
    default void close() {
    }
}
