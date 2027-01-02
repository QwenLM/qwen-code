package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.HarnessOwnership;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.BindingContext;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.SessionContext;

import java.time.Clock;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Executor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Function;

import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.conflict;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.failed;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.isLiveWorkerStopRecoverable;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.requireOpen;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.requireSameSession;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.safeStage;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.unavailable;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.unwrap;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.workerRefusedRelease;

/**
 * The drain/close cascade: harness drain, resident close, storage retirement,
 * and the stop-proof and receipt protocol that retires a binding's Sessions
 * and worker. Routine release never reaches this path.
 */
final class RuntimeDrainCoordinator {
    private final RuntimeBindingRegistry bindingRegistry;
    private final RuntimeBindingRepository bindingRepository;
    private final RuntimeSessionRepository sessionRepository;
    private final ToolExecutionRepository executionRepository;
    private final RuntimeProvisioner provisioner;
    private final RuntimeTransport transport;
    private final RuntimeBindingProvisioning bindingProvisioning;
    private final RuntimeExecutionRecovery executionRecovery;
    private final RuntimeExecutionDispatcher executionDispatcher;
    private final RuntimeSessionRelease sessionRelease;
    private final String brokerOwnerId;
    private final Duration operationLeaseDuration;
    private final Clock clock;
    private final AtomicBoolean closed;
    private final Function<RuntimeBindingRecord, BindingRenewal> renewals;

    RuntimeDrainCoordinator(RuntimeBindingRegistry bindingRegistry, RuntimeBindingRepository bindingRepository,
            RuntimeSessionRepository sessionRepository, ToolExecutionRepository executionRepository,
            RuntimeProvisioner provisioner, RuntimeTransport transport,
            RuntimeBindingProvisioning bindingProvisioning, RuntimeExecutionRecovery executionRecovery,
            RuntimeExecutionDispatcher executionDispatcher, RuntimeSessionRelease sessionRelease,
            String brokerOwnerId, Duration operationLeaseDuration,
            Clock clock, AtomicBoolean closed,
            Function<RuntimeBindingRecord, BindingRenewal> renewals) {
        this.bindingRegistry = bindingRegistry;
        this.bindingRepository = bindingRepository;
        this.sessionRepository = sessionRepository;
        this.executionRepository = executionRepository;
        this.provisioner = provisioner;
        this.transport = transport;
        this.bindingProvisioning = bindingProvisioning;
        this.executionRecovery = executionRecovery;
        this.executionDispatcher = executionDispatcher;
        this.sessionRelease = sessionRelease;
        this.brokerOwnerId = brokerOwnerId;
        this.operationLeaseDuration = operationLeaseDuration;
        this.clock = clock;
        this.closed = closed;
        this.renewals = renewals;
    }

    CompletionStage<Void> drainHarnessSession(String tenantId, String harnessSessionId) {
        requireOpen(closed);
        if (!bindingRepository.isHarnessDraining(tenantId, harnessSessionId)) {
            return failed(conflict("runtime_admission_closed", "A durable drain fence is required"));
        }
        return drainBindings(tenantId, harnessSessionId, null)
                .thenCompose(ignored -> settleHarnessSessions(tenantId, harnessSessionId, null, true, null));
    }

    CompletionStage<List<RuntimeDrainReceipt>> drainHarnessReceipts(String tenantId, String harnessSessionId) {
        requireOpen(closed);
        List<RuntimeDrainReceipt> receipts = new ArrayList<>();
        String cursor = null;
        for (int page = 0; page < 10; page++) {
            var batch = bindingRepository.findByHarnessSession(tenantId, harnessSessionId, cursor, 50);
            for (var binding : batch) {
                if (!tenantId.equals(binding.getRequest().getScope().getTenantId())
                        || !harnessSessionId.equals(binding.getRequest().getIsolationKey())) {
                    return failed(conflict("workspace_close_identity_unverified", "Saved drainage scope differs"));
                }
                if (binding.getState() != RuntimeBindingRecord.State.RELEASED || binding.getDrainReceipt() == null
                        || !binding.getDrainReceipt().matches(binding)) {
                    return failed(conflict("workspace_close_identity_unverified", "Original binding has no matching drain proof"));
                }
                receipts.add(binding.getDrainReceipt());
            }
            if (batch.size() < 50) {
                return CompletableFuture.completedFuture(List.copyOf(receipts));
            }
            cursor = batch.getLast().getBindingId();
        }
        return failed(conflict("workspace_close_identity_unverified", "Drain proof inventory exceeded its read budget"));
    }

    CompletionStage<Void> drainHarnessResources(String tenantId, String harnessSessionId,
            RuntimeLifecycleAuthority authority, boolean stoppedOnly) {
        requireOpen(closed);
        if (!bindingRepository.isHarnessDraining(tenantId, harnessSessionId)) {
            return failed(conflict("runtime_admission_closed", "Resource drain requires DRAINING"));
        }
        // Per-Session evidence never needs a shared worker stopped, so stoppedOnly
        // applies to Session-isolated bindings alone.
        return drainResourceBindings(tenantId, harnessSessionId, authority, stoppedOnly, null)
                .thenCompose(ignored -> settleHarnessSessions(tenantId, harnessSessionId, authority, true, null));
    }

    CompletionStage<Void> prepareHarnessResources(String tenantId, String harnessSessionId,
            RuntimeLifecycleAuthority authority) {
        requireOpen(closed);
        if (!bindingRepository.isHarnessDraining(tenantId, harnessSessionId)) {
            return failed(conflict("runtime_admission_closed", "Resource drain requires DRAINING"));
        }
        return settleHarnessSessions(tenantId, harnessSessionId, authority, false, null);
    }

    /** Stops ordinary holds before MCP drains; shared workers remain owned by their other Sessions. */
    private CompletionStage<Void> settleHarnessSessions(String tenantId, String harnessSessionId,
            RuntimeLifecycleAuthority authority, boolean release, RuntimeSessionRecord after) {
        var batch = sessionRepository.findActiveByHarnessSession(tenantId, harnessSessionId, after, 100);
        CompletionStage<Void> work = CompletableFuture.completedFuture(null);
        for (var record : batch) {
            if (!tenantId.equals(record.getSession().getScope().getTenantId())
                    || !harnessSessionId.equals(record.getSession().getHarnessSessionId())) {
                return failed(conflict("workspace_close_identity_unverified", "Saved release scope differs"));
            }
            var binding = bindingRepository.findById(record.getBindingId());
            if (binding == null) {
                return failed(conflict("workspace_close_identity_unverified", "Saved release binding is missing"));
            }
            if (release && !HarnessOwnership.sharesRuntimeSessions(binding.getRequest())) {
                continue;
            }
            if (binding.getGeneration() != record.getRuntimeGeneration()
                    || binding.getState() != RuntimeBindingRecord.State.READY
                            && binding.getState() != RuntimeBindingRecord.State.DRAINING) {
                return failed(conflict("workspace_close_execution_unsettled", "Lost Runtime resources require recovery"));
            }
            work = work.thenCompose(ignored -> {
                if (authority != null) {
                    bindingRepository.requireHarnessCleanup(binding.getRequest(), record.getSession().getScope(),
                            harnessSessionId, authority);
                }
                return releaseSavedSession(binding, record, null, release);
            });
        }
        return work.thenCompose(ignored -> batch.size() < 100
                ? release ? requireSharedReleased(tenantId, harnessSessionId) : CompletableFuture.completedFuture(null)
                : settleHarnessSessions(tenantId, harnessSessionId, authority, release, batch.getLast()));
    }

    private CompletionStage<Void> requireSharedReleased(String tenantId, String harnessSessionId) {
        RuntimeSessionRecord after = null;
        List<RuntimeSessionRecord> batch;
        do {
            batch = sessionRepository.findActiveByHarnessSession(tenantId, harnessSessionId, after, 100);
            for (var record : batch) {
                var binding = bindingRepository.findById(record.getBindingId());
                if (binding == null || HarnessOwnership.sharesRuntimeSessions(binding.getRequest())) {
                    return failed(conflict("workspace_close_execution_unsettled", "Shared Runtime Sessions remain active"));
                }
            }
            after = batch.isEmpty() ? null : batch.getLast();
        } while (batch.size() == 100);
        return CompletableFuture.completedFuture(null);
    }

    private CompletionStage<Void> drainResourceBindings(String tenantId, String harnessSessionId,
            RuntimeLifecycleAuthority authority, boolean stoppedOnly, String cursor) {
        Executor inCaller = bindingProvisioning.tracing().tracer().inCurrentContext();
        var batch = bindingRepository.findByHarnessSession(tenantId, harnessSessionId, cursor, 50);
        CompletionStage<Void> work = CompletableFuture.completedFuture(null);
        for (var binding : batch) {
            if (!"session".equals(binding.getRequest().getScope().getIsolationClass())
                    || !tenantId.equals(binding.getRequest().getScope().getTenantId())
                    || !harnessSessionId.equals(binding.getRequest().getIsolationKey())) {
                return failed(conflict("workspace_close_identity_unverified", "Saved resource scope differs"));
            }
            work = work.thenComposeAsync(ignored -> {
                bindingRepository.requireHarnessCleanup(binding.getRequest().getScope(), harnessSessionId, authority);
                if (binding.getState() == RuntimeBindingRecord.State.RELEASED) {
                    bindingRegistry.forgetBinding(binding);
                    boolean recoveredCgroup = RuntimeProviderKinds.isLocalProcessCgroup(binding.getResourceHandle())
                            && binding.hasStoppedWriters();
                    if (!recoveredCgroup && (binding.getDrainReceipt() == null || !binding.getDrainReceipt().matches(binding))) {
                        return failed(conflict("workspace_close_identity_unverified", "Original stop receipt is missing"));
                    }
                    return CompletableFuture.completedFuture(null);
                }
                if ((WorkspaceExecutionProfile.isExternalWorkspaceRequest(binding.getRequest())
                        || RuntimeProviderKinds.isLocalProcessCgroup(binding.getResourceHandle()))
                        && (binding.getDrainReceipt() != null || !stoppedOnly)) {
                    return drainBinding(binding, null, authority, () ->
                            bindingRepository.requireHarnessCleanup(binding.getRequest().getScope(), harnessSessionId, authority));
                }
                if (stoppedOnly) {
                    if (binding.getLease() == null || binding.getProvisionSeed() == null || binding.getResourceHandle() == null) {
                        return failed(conflict("workspace_close_identity_unverified", "Original stop identity is incomplete"));
                    }
                    return provisioner.reconcile(binding.getRequest(), binding.getProvisionSeed(),
                            binding.getResourceHandle(), binding.getLease()).thenComposeAsync(observation -> {
                                if (observation == null || observation.getOutcome() != RuntimeObservation.Outcome.NOT_FOUND
                                        || observation.getLossEvidence() == null || !observation.getLossEvidence().matches(
                                                binding.getProvisionSeed(), binding.getResourceHandle(), binding.getLease())) {
                                    return failed(conflict("workspace_close_identity_unverified", "Original worker stop is not proven"));
                                }
                                bindingRepository.requireHarnessCleanup(binding.getRequest().getScope(), harnessSessionId, authority);
                                return drainBinding(binding, observation.getLossEvidence(), authority, null);
                            }, inCaller);
                }
                return drainResourceSessions(binding, authority, null);
            }, inCaller);
        }
        return work.thenComposeAsync(ignored -> batch.size() < 50 ? CompletableFuture.completedFuture(null)
                : drainResourceBindings(tenantId, harnessSessionId, authority, stoppedOnly, batch.getLast().getBindingId()), inCaller);
    }

    private CompletionStage<Void> drainResourceSessions(RuntimeBindingRecord binding,
            RuntimeLifecycleAuthority authority, String cursor) {
        var batch = sessionRepository.findByBinding(binding.getBindingId(), binding.getGeneration(), cursor, 100);
        CompletionStage<Void> work = CompletableFuture.completedFuture(null);
        for (var record : batch) {
            if (!record.isActive()) {
                continue;
            }
            work = work.thenCompose(ignored -> {
                bindingRepository.requireHarnessCleanup(binding.getRequest().getScope(), record.getSession().getHarnessSessionId(), authority);
                return releaseSavedSession(binding, record, null);
            });
        }
        return work.thenCompose(ignored -> batch.size() < 100 ? CompletableFuture.completedFuture(null)
                : drainResourceSessions(binding, authority, batch.getLast().getRuntimeSessionId()));
    }

    private CompletionStage<Void> drainBindings(String tenantId, String harnessSessionId, String cursor) {
        Executor inCaller = bindingProvisioning.tracing().tracer().inCurrentContext();
        var batch = bindingRepository.findByHarnessSession(tenantId, harnessSessionId, cursor, 50);
        CompletionStage<Void> work = CompletableFuture.completedFuture(null);
        for (var binding : batch) {
            if (!tenantId.equals(binding.getRequest().getScope().getTenantId())
                    || !harnessSessionId.equals(binding.getRequest().getIsolationKey())) {
                return failed(conflict("workspace_close_identity_unverified", "Saved drain scope differs"));
            }
            work = work.thenComposeAsync(ignored -> drainBinding(binding, null, null, () -> {
                if (!bindingRepository.isHarnessDraining(tenantId, harnessSessionId)) {
                    throw conflict("runtime_admission_closed", "A durable drain fence is required");
                }
            }), inCaller);
        }
        return work.thenComposeAsync(ignored -> batch.size() < 50 ? CompletableFuture.completedFuture(null)
                : drainBindings(tenantId, harnessSessionId, batch.getLast().getBindingId()), inCaller);
    }

    CompletionStage<Void> retireStorageBinding(String tenantId, String storageId,
            String operationId, String bindingId, long generation) {
        requireOpen(closed);
        var saved = bindingRepository.findById(bindingId);
        if (!bindingRepository.isStorageFenced(tenantId, storageId, operationId) || saved == null
                || saved.getGeneration() != generation
                || !tenantId.equals(saved.getRequest().getScope().getTenantId())
                || !storageId.equals(saved.getRequest().getStorageId())) {
            return failed(conflict("migration_conflict", "Original storage retirement identity differs"));
        }
        if (saved.getState() == RuntimeBindingRecord.State.RELEASED) {
            bindingRegistry.forgetBinding(saved);
            if (saved.getDrainReceipt() == null && !saved.hasStoppedWriters()) {
                return failed(conflict("workspace_migration_stop_unverified", "Original worker stop is unproven"));
            }
            return CompletableFuture.completedFuture(null);
        }
        return drainBinding(saved, null, null, operationId == null ? null : () -> {
            if (!bindingRepository.isStorageFenced(tenantId, storageId, operationId)) {
                throw conflict("migration_conflict", "Original storage retirement fence changed");
            }
        });
    }

    private CompletionStage<Void> drainBinding(RuntimeBindingRecord saved,
            RuntimeRecoveryEvidence absence, RuntimeLifecycleAuthority authority, Runnable requireDrainFence) {
        return drainBinding(saved, absence, authority, requireDrainFence, false);
    }

    CompletionStage<Void> drainBinding(RuntimeBindingRecord saved, RuntimeRecoveryEvidence absence,
            RuntimeLifecycleAuthority authority, Runnable requireDrainFence, boolean idleOnly) {
        if (saved.getState() == RuntimeBindingRecord.State.RELEASED) {
            bindingRegistry.forgetBinding(saved);
            return saved.getDrainReceipt() != null || saved.hasStoppedWriters()
                    ? CompletableFuture.completedFuture(null)
                    : failed(conflict("workspace_close_identity_unverified", "Released binding has no original stop proof"));
        }
        if (HarnessOwnership.sharesRuntimeSessions(saved.getRequest()) && (absence != null || authority != null
                || saved.getRequest().getStorageId() == null
                || !bindingRepository.isStorageFenced(saved.getRequest().getScope().getTenantId(),
                        saved.getRequest().getStorageId(), null))) {
            return failed(conflict("workspace_close_identity_unverified", "A shared binding retires only with its storage"));
        }
        boolean resume = requireDrainFence != null && canResumeProvision(saved);
        if (!saved.getRequest().isManagedContext() || (!resume && !provisioner.supportsDrainedStop(saved))
                || saved.getState() == RuntimeBindingRecord.State.OPERATOR_RECOVERY
                || saved.getState() == RuntimeBindingRecord.State.FAILED) {
            return failed(conflict("workspace_close_identity_unverified", "Original worker needs recovery"));
        }
        CompletableFuture<BindingContext> reservation = new CompletableFuture<>();
        if (bindingRegistry.reserveBinding(saved.getBindingId(), reservation) != null) {
            return failed(claimRefused(saved, idleOnly, "Original binding is still in use"));
        }
        return bindingProvisioning.tracing().traceLifecycle("managed_agent.runtime.drain", saved,
                () -> claimAndDrainBinding(saved, absence, authority, resume ? requireDrainFence : null, idleOnly))
                .whenComplete((ignored, error) -> {
                    bindingRegistry.finishBindingOperation(saved.getBindingId(), reservation);
                    reservation.completeExceptionally(unavailable("runtime_admission_closed", "Session is draining"));
                });
    }

    // Only a refusal before the idle CAS is a clean skip. Later fence loss must reach the launcher.
    private static RuntimeBrokerException claimRefused(RuntimeBindingRecord saved, boolean idleOnly, String message) {
        return unavailable(idleOnly && WorkspaceExecutionProfile.isSessionFilesRequest(saved.getRequest())
                ? "runtime_idle_drain_refused" : "runtime_close_claim_pending", message);
    }

    private static boolean canResumeProvision(RuntimeBindingRecord binding) {
        return WorkspaceExecutionProfile.isExternalWorkspaceRequest(binding.getRequest())
                && binding.getState() == RuntimeBindingRecord.State.PROVISIONING
                && binding.getProvisionSeed() != null && binding.getLease() == null
                && binding.getAttestationGeneration() == 0 && !binding.isDrainRequested();
    }

    private CompletionStage<Void> claimAndDrainBinding(RuntimeBindingRecord saved, RuntimeRecoveryEvidence absence,
            RuntimeLifecycleAuthority authority, Runnable requireDrainFence, boolean idleOnly) {
        Executor inDrain = bindingProvisioning.tracing().tracer().inCurrentContext();
        var claimed = bindingRepository.claimOperation(saved.getBindingId(), brokerOwnerId, operationLeaseDuration);
        if (claimed == null) {
            return failed(claimRefused(saved, idleOnly, "Original binding is still claimed"));
        }
        try {
            if (!claimed.sameIdentity(saved) || claimed.getState() == RuntimeBindingRecord.State.OPERATOR_RECOVERY) {
                throw conflict("workspace_close_identity_unverified", "Original worker needs recovery");
            }
            if (requireDrainFence != null) {
                requireDrainFence.run();
                if (canResumeProvision(claimed)) {
                    return resumeProvisionForDrain(claimed, requireDrainFence)
                            .thenComposeAsync(attested -> claimAndDrainBinding(
                                    attested.record(), absence, authority, requireDrainFence, idleOnly), inDrain);
                }
            }
            if (!provisioner.supportsDrainedStop(claimed)) {
                throw conflict("workspace_close_identity_unverified", "Original worker needs recovery");
            }
        } catch (RuntimeException failure) {
            bindingRegistry.releaseOperationQuietly(claimed.getBindingId(), claimed.getOperationGeneration());
            return failed(failure);
        }
        boolean lost = claimed.getState() == RuntimeBindingRecord.State.LOST;
        boolean contained = RuntimeProviderKinds.isLocalProcessCgroup(claimed.getResourceHandle());
        if (lost && contained) {
            bindingRegistry.releaseOperationQuietly(claimed.getBindingId(), claimed.getOperationGeneration());
            return failed(conflict("workspace_close_execution_unsettled", "Lost Runtime resources require recovery"));
        }
        if (absence != null && !absence.matches(claimed.getProvisionSeed(), claimed.getResourceHandle(), claimed.getLease())) {
            bindingRegistry.releaseOperationQuietly(claimed.getBindingId(), claimed.getOperationGeneration());
            return failed(conflict("workspace_close_identity_unverified", "Original worker stop identity changed"));
        }
        boolean activeExecutions = executionRepository.hasActiveByBinding(
                claimed.getBindingId(), claimed.getGeneration());
        if (RuntimeBrokerSupport.requiresExternalShellDrainProof(claimed)
                && claimed.getDrainReceipt() == null
                && (activeExecutions || lost || absence != null)) {
            // A Shell in flight, a lost worker and a proven absence are all
            // short of the one proof this lane accepts: the original worker's
            // own drained stop. Keep the storage holder and ask for recovery.
            bindingRegistry.releaseOperationQuietly(claimed.getBindingId(), claimed.getOperationGeneration());
            return failed(activeExecutions
                    ? conflict("workspace_close_execution_unsettled", "Original Shell resources are unsettled")
                    : conflict("workspace_close_identity_unverified", "Original Shell worker needs recovery"));
        }
        if ((lost || absence != null)
                && !isLiveWorkerStopRecoverable(claimed, lost, absence, activeExecutions)
                && (activeExecutions || absence == null && sessionRepository.countActiveByBinding(
                        claimed.getBindingId(), claimed.getGeneration()) != 0)) {
            bindingRegistry.releaseOperationQuietly(claimed.getBindingId(), claimed.getOperationGeneration());
            return failed(conflict("workspace_close_execution_unsettled", "Lost Runtime resources require recovery"));
        }
        var intent = claimed.withDrainRequested(true, clock.instant()).withState(
                lost ? RuntimeBindingRecord.State.LOST : RuntimeBindingRecord.State.DRAINING, claimed.getLease(), clock.instant());
        RuntimeBindingRecord draining;
        try {
            draining = idleOnly ? bindingRepository.beginIdleDrain(claimed, intent) : bindingRepository.compareAndSet(claimed, intent);
        } catch (RuntimeException failure) {
            bindingRegistry.releaseOperationQuietly(claimed.getBindingId(), claimed.getOperationGeneration());
            return failed(failure);
        }
        if (draining == null) {
            bindingRegistry.releaseOperationQuietly(claimed.getBindingId(), claimed.getOperationGeneration());
            return failed(claimRefused(saved, idleOnly, "Drain claim changed"));
        }
        var renewal = renewals.apply(draining);
        renewal.start();
        CompletionStage<Void> result = safeStage(() -> {
            CompletionStage<Void> stopped = CompletableFuture.completedFuture(null);
            // A LOST binding has no stop proof yet: stop the worker and commit
            // its receipt before releasing any row, so the release below runs
            // on proven retirement instead of a runtime the broker lost track of.
            if (draining.getDrainReceipt() != null || absence != null || authority != null || lost || contained) {
                if (authority != null) {
                    bindingRepository.requireHarnessCleanup(draining.getRequest().getScope(), draining.getRequest().getIsolationKey(), authority);
                }
                if (executionRepository.hasActiveByBinding(draining.getBindingId(), draining.getGeneration())) {
                    throw conflict("workspace_close_execution_unsettled", "Original resources are unsettled");
                }
                var receipt = draining.getDrainReceipt();
                stopped = (receipt == null ? stopAcknowledgedRuntime(draining, renewal, authority) : CompletableFuture.completedFuture(receipt))
                        .thenAccept(proof -> {
                            if (authority != null) {
                                bindingRepository.requireHarnessCleanup(draining.getRequest().getScope(), draining.getRequest().getIsolationKey(), authority);
                            }
                            renewal.persistDrainReceipt(proof, authority);
                        });
            }
            return stopped.thenComposeAsync(ignored ->
                // The sessions release — and their sweep of provably ended
                // background exits — run BEFORE the unsettled gate: a row the
                // sweep can prove never blocks the close on a stale active.
                releaseDrainedSessions(draining, renewal, authority), inDrain).thenComposeAsync(ignored -> {
                    if (sessionRepository.countActiveByBinding(draining.getBindingId(), draining.getGeneration()) != 0
                            || executionRepository.hasActiveByBinding(draining.getBindingId(), draining.getGeneration())) {
                        throw conflict("workspace_close_execution_unsettled", "Original resources are unsettled");
                    }
                    var current = renewal.requireDrainClaim();
                    var receipt = current.getDrainReceipt();
                    if (receipt == null && idleOnly && claimed.getState() == RuntimeBindingRecord.State.DRAINING
                            && WorkspaceExecutionProfile.isSessionFilesRequest(current.getRequest())) {
                        return provisioner.recoverDrainReceipt(current).thenComposeAsync(proof -> proof == null
                                ? stopAcknowledgedRuntime(renewal.requireDrainClaim(), renewal, authority)
                                : CompletableFuture.completedFuture(proof), inDrain);
                    }
                    return receipt == null ? stopAcknowledgedRuntime(current, renewal, authority)
                            : CompletableFuture.completedFuture(receipt);
                }, inDrain).thenAccept(receipt -> renewal.persistDrainReceipt(receipt, authority))
                        .thenComposeAsync(ignored -> releaseRetiredHolders(draining, renewal, authority), inDrain).thenRun(() -> {
                            if (authority != null) {
                                bindingRepository.requireHarnessCleanup(draining.getRequest().getScope(), draining.getRequest().getIsolationKey(), authority);
                            }
                            var current = renewal.stopAndGet();
                            if (current != null && authority != null) {
                                current = current.withLifecycleAuthority(authority);
                            }
                            if (current == null || current.getDrainReceipt() == null
                                    || !current.getDrainReceipt().matches(current)
                                    || current.getOperationLeaseUntil() == null
                                    || !current.getOperationLeaseUntil().isAfter(clock.instant())) {
                                throw unavailable("runtime_close_claim_pending", "Drain completion was fenced");
                            }
                            var released = bindingRepository.compareAndSet(current,
                                    current.withState(RuntimeBindingRecord.State.RELEASED, current.getLease(), clock.instant()));
                            if (released == null) {
                                throw unavailable("runtime_close_claim_pending", "Drain completion was fenced");
                            }
                            bindingRegistry.forgetBinding(released);
                            if (idleOnly) {
                                provisioner.trimIdleWorker(released);
                            }
                        });
        });
        return result.toCompletableFuture().orTimeout(bindingProvisioning.operationDeadlineMillis(), TimeUnit.MILLISECONDS)
                .whenComplete((ignored, error) -> {
                    renewal.close();
                    bindingRegistry.releaseOperationQuietly(draining.getBindingId(), draining.getOperationGeneration());
                }).exceptionally(error -> {
                    throw bindingProvisioning.mapStepTimeout(error);
                });
    }

    private CompletionStage<BindingContext> resumeProvisionForDrain(RuntimeBindingRecord claimed, Runnable requireDrainFence) {
        RuntimeProvisioner startup;
        try {
            startup = provisioner.drainProvisioner(claimed);
            if (startup == null) {
                throw conflict("workspace_close_identity_unverified", "Original worker needs recovery");
            }
        } catch (RuntimeException failure) {
            bindingRegistry.releaseOperationQuietly(claimed.getBindingId(), claimed.getOperationGeneration());
            return failed(failure);
        }
        return bindingProvisioning.provisionDurableBinding(claimed, startup, requireDrainFence)
                .exceptionally(error -> {
                    Throwable cause = unwrap(error);
                    if (cause instanceof RuntimeBrokerException failure && failure.isRetryable()) {
                        throw failure;
                    }
                    throw conflict("workspace_close_identity_unverified", "Original worker needs recovery", cause);
                });
    }

    /**
     * Releases the drained Sessions, and escalates a worker that refuses to
     * release to the durable stop this drain arm already owns. Only the close
     * cascade reaches this path: a routine release never stops a worker.
     */
    private CompletionStage<Void> releaseDrainedSessions(RuntimeBindingRecord binding,
            BindingRenewal renewal, RuntimeLifecycleAuthority authority) {
        Executor inDrain = bindingProvisioning.tracing().tracer().inCurrentContext();
        return drainSessions(binding, renewal, authority, null).exceptionallyComposeAsync(error -> {
            if (!workerRefusedRelease(error) || !provisioner.supportsDrainedStop(binding)) {
                return CompletableFuture.<Void>failedFuture(error);
            }
            return safeStage(() -> {
                var current = renewal.requireDrainClaim();
                return current.getDrainReceipt() == null ? stopAcknowledgedRuntime(current, renewal, authority)
                        : CompletableFuture.completedFuture(current.getDrainReceipt());
            }).thenAccept(receipt -> renewal.persistDrainReceipt(receipt, authority))
                    .thenComposeAsync(ignored -> drainSessions(binding, renewal, authority, null), inDrain);
        }, inDrain);
    }

    /**
     * Clears durable Workspace ownership for Sessions this drain has retired.
     * Their worker is stopped and their rows are released, so no writer can
     * still hold the storage. Runs before the binding is marked RELEASED, so a
     * crash retries it; the exact-match clear cannot touch a newer holder.
     */
    private CompletionStage<Void> releaseRetiredHolders(RuntimeBindingRecord binding, BindingRenewal renewal,
            RuntimeLifecycleAuthority authority) {
        var current = renewal.requireDrainClaim();
        // Physical retirement is authorized only by the committed native receipt.
        if (!binding.getRequest().isManagedContext() || binding.getLease() == null || current.getDrainReceipt() == null) {
            return CompletableFuture.completedFuture(null);
        }
        return releaseRetiredHolders(current, renewal, authority, null);
    }

    private CompletionStage<Void> releaseRetiredHolders(RuntimeBindingRecord binding, BindingRenewal renewal,
            RuntimeLifecycleAuthority authority, String cursor) {
        Executor inDrain = bindingProvisioning.tracing().tracer().inCurrentContext();
        var batch = sessionRepository.findByBinding(binding.getBindingId(), binding.getGeneration(), cursor, 100);
        CompletionStage<Void> work = CompletableFuture.completedFuture(null);
        for (var record : batch) {
            if (record.isActive()) {
                continue;
            }
            work = work.thenComposeAsync(ignored -> safeStage(() -> {
                var current = renewal.requireDrainClaim();
                if (current.getDrainReceipt() == null || !current.getDrainReceipt().matches(current)) {
                    throw conflict("workspace_close_identity_unverified", "Original stop receipt differs");
                }
                var session = record.getSession();
                if (authority != null) {
                    session = new RuntimeSession(session.getHarnessSessionId(), session.getRuntimeSessionId(),
                            session.getTurnKind(), session.getScope().withLifecycleAuthority(authority));
                }
                return transport.releaseRetired(current.getLease(), session);
            }), inDrain)
                    .thenAccept(retired -> {
                        if (!Boolean.TRUE.equals(retired)) {
                            throw unavailable("runtime_session_release_failed",
                                    "Retired Session still owns Workspace storage");
                        }
                    });
        }
        return work.thenComposeAsync(ignored -> batch.size() < 100
                ? CompletableFuture.completedFuture(null)
                : releaseRetiredHolders(binding, renewal, authority, batch.getLast().getRuntimeSessionId()), inDrain);
    }

    private CompletionStage<Void> drainSessions(RuntimeBindingRecord binding, BindingRenewal renewal,
            RuntimeLifecycleAuthority authority, String cursor) {
        Executor inDrain = bindingProvisioning.tracing().tracer().inCurrentContext();
        var batch = sessionRepository.findByBinding(binding.getBindingId(), binding.getGeneration(), cursor, 100);
        CompletionStage<Void> work = CompletableFuture.completedFuture(null);
        for (var record : batch) {
            if (!record.isActive()) {
                continue;
            }
            work = work.thenComposeAsync(ignored -> {
                if (authority != null) {
                    if (!renewal.releaseStoppedSession(record, authority)) {
                        return failed(conflict("workspace_close_identity_unverified", "Original stop receipt is missing"));
                    }
                    return CompletableFuture.completedFuture(null);
                }
                return releaseSavedSession(binding, record, renewal);
            }, inDrain);
        }
        return work.thenComposeAsync(ignored -> batch.size() < 100 ? CompletableFuture.completedFuture(null)
                : drainSessions(binding, renewal, authority, batch.getLast().getRuntimeSessionId()), inDrain);
    }

    private CompletionStage<Void> acknowledgeDrainedTools(RuntimeBindingRecord binding, String cursor,
            BindingRenewal renewal, RuntimeLifecycleAuthority authority) {
        if ((!RuntimeProviderKinds.SSH_PROCESS.equals(binding.getRequest().getProvisionerKind())
                && !WorkspaceExecutionProfile.isExternalWorkspaceRequest(binding.getRequest()))
                || binding.getLease() == null) {
            return CompletableFuture.completedFuture(null);
        }
        Executor inDrain = bindingProvisioning.tracing().tracer().inCurrentContext();
        var batch = executionRepository.findByBinding(binding.getBindingId(), binding.getGeneration(), cursor, 100);
        CompletionStage<Void> work = CompletableFuture.completedFuture(null);
        for (var execution : batch) {
            work = work.thenComposeAsync(ignored -> executionDispatcher.acknowledgePersistedTools(
                    renewal == null ? binding : drainClaimForIo(renewal, authority), execution), inDrain);
        }
        return work.thenComposeAsync(ignored -> batch.size() < 100 ? CompletableFuture.completedFuture(null)
                : acknowledgeDrainedTools(binding, batch.getLast().getExecutionCallId(), renewal, authority), inDrain);
    }

    private RuntimeBindingRecord drainClaimForIo(BindingRenewal renewal, RuntimeLifecycleAuthority authority) {
        var current = renewal.requireDrainClaim(authority != null);
        if (authority != null) {
            bindingRepository.requireHarnessCleanup(current.getRequest().getScope(), current.getRequest().getIsolationKey(), authority);
            current = current.withLifecycleAuthority(authority);
        }
        return current;
    }

    CompletionStage<RuntimeDrainReceipt> stopAcknowledgedRuntime(RuntimeBindingRecord binding,
            BindingRenewal renewal, RuntimeLifecycleAuthority authority) {
        if (RuntimeProviderKinds.isLocalProcessCgroup(binding.getResourceHandle())) {
            return provisioner.stopDrained(drainClaimForIo(renewal, authority));
        }
        if (!WorkspaceExecutionProfile.isExternalWorkspaceRequest(binding.getRequest())) {
            return stopAcknowledgedRuntime(binding);
        }
        var current = drainClaimForIo(renewal, authority);
        if (executionRepository.hasActiveByBinding(current.getBindingId(), current.getGeneration())) {
            return failed(conflict("workspace_close_execution_unsettled", "Original resources are unsettled"));
        }
        Executor inDrain = bindingProvisioning.tracing().tracer().inCurrentContext();
        return acknowledgeDrainedTools(current, null, renewal, authority)
                .thenComposeAsync(ignored -> provisioner.stopDrained(drainClaimForIo(renewal, authority)), inDrain);
    }

    private CompletionStage<RuntimeDrainReceipt> stopAcknowledgedRuntime(RuntimeBindingRecord binding) {
        if (RuntimeProviderKinds.EXTERNAL_WORKSPACE.equals(binding.getRequest().getProvisionerKind())
                && (!WorkspaceExecutionProfile.isExternalWorkspaceRequest(binding.getRequest())
                        || executionRepository.hasActiveByBinding(binding.getBindingId(), binding.getGeneration()))) {
            return failed(conflict("workspace_close_identity_unverified", "External file drain is not verified"));
        }
        Executor inDrain = bindingProvisioning.tracing().tracer().inCurrentContext();
        if (!RuntimeProviderKinds.SSH_PROCESS.equals(binding.getRequest().getProvisionerKind()) || binding.getLease() == null) {
            return acknowledgeDrainedTools(binding, null, null, null)
                    .thenComposeAsync(ignored -> provisioner.stopDrained(binding), inDrain);
        }
        return safeStage(() -> provisioner.reconcile(binding.getRequest(), binding.getProvisionSeed(),
                binding.getResourceHandle(), binding.getLease())).handleAsync((observation, error) -> {
                    if (error != null) {
                        Throwable cause = unwrap(error);
                        if (cause instanceof RuntimeBrokerException failure && failure.getCode().contains("conflict")) {
                            return RuntimeBrokerSupport.<RuntimeDrainReceipt>failed(failure);
                        }
                        return safeStage(() -> provisioner.stopDrained(binding));
                    }
                    if (observation == null || observation.getOutcome() != RuntimeObservation.Outcome.READY) {
                        return safeStage(() -> provisioner.stopDrained(binding));
                    }
                    if (!observation.matchesRuntime(binding.getResourceHandle(), binding.getLease())) {
                        return RuntimeBrokerSupport.<RuntimeDrainReceipt>failed(conflict("workspace_close_identity_unverified",
                                "Original SSH worker identity changed"));
                    }
                    return acknowledgeDrainedTools(binding, null, null, null)
                            .thenComposeAsync(ignored -> provisioner.stopDrained(binding), inDrain);
                }, inDrain).thenCompose(stage -> stage);
    }

    CompletionStage<Void> releaseSavedSession(RuntimeBindingRecord binding, RuntimeSessionRecord record,
            BindingRenewal renewal) {
        return releaseSavedSession(binding, record, renewal, true);
    }

    private CompletionStage<Void> releaseSavedSession(RuntimeBindingRecord binding, RuntimeSessionRecord record,
            BindingRenewal renewal, boolean release) {
        if (binding.getLease() == null || binding.getProvisionSeed() == null || binding.getResourceHandle() == null
                || !(HarnessOwnership.sharesRuntimeSessions(binding.getRequest())
                        || record.getSession().getHarnessSessionId().equals(binding.getRequest().getIsolationKey()))
                || !binding.getRequest().getScope().equals(record.getSession().getScope())) {
            return failed(conflict("workspace_close_identity_unverified", "Saved release identity is incomplete"));
        }
        if (renewal != null && renewal.releaseStoppedSession(record)) {
            return CompletableFuture.completedFuture(null);
        }
        CompletionStage<SessionContext> context = bindingRegistry.session(record.getRuntimeSessionId());
        CompletableFuture<Void> drainClosed = renewal == null ? null : renewal.whenClosed();
        CompletionStage<Void> result;
        if (context == null) {
            Executor inDrain = bindingProvisioning.tracing().tracer().inCurrentContext();
            result = provisioner.reconcile(binding.getRequest(), binding.getProvisionSeed(),
                    binding.getResourceHandle(), binding.getLease()).thenComposeAsync(observation -> {
                        if (observation != null
                                && observation.getOutcome() == RuntimeObservation.Outcome.NOT_FOUND
                                && observation.getLossEvidence() != null
                                && observation.getLossEvidence().matches(binding.getProvisionSeed(),
                                        binding.getResourceHandle(), binding.getLease())) {
                            if (!release) {
                                return failed(conflict("workspace_close_identity_unverified", "Original worker cannot prepare its resources"));
                            }
                            // A lost shared worker settles through the loss path; one
                            // Session's close never retires the binding.
                            if (renewal == null && HarnessOwnership.sharesRuntimeSessions(binding.getRequest())) {
                                return failed(conflict("workspace_close_identity_unverified", "Original shared worker is unavailable"));
                            }
                            if (renewal == null) {
                                return drainBinding(binding, null, null, null);
                            }
                            if (executionRepository.hasActiveByBinding(binding.getBindingId(), binding.getGeneration())) {
                                throw conflict("workspace_close_execution_unsettled", "Original resources are unsettled");
                            }
                            // Absence cannot confirm a Session release. Persist the
                            // original worker's stop receipt before releasing its rows.
                            return stopAcknowledgedRuntime(renewal.requireDrainClaim(), renewal, null)
                                    .thenAccept(receipt -> {
                                        renewal.persistDrainReceipt(receipt);
                                        renewal.releaseStoppedSession(record);
                                    });
                        }
                        if (observation == null || observation.getOutcome() != RuntimeObservation.Outcome.READY
                                || !observation.matchesRuntime(binding.getResourceHandle(), binding.getLease())) {
                            throw conflict("workspace_close_identity_unverified", "Original worker cannot be observed");
                        }
                        var adopted = CompletableFuture.completedFuture(
                                new SessionContext(record.getSession(), binding, binding.getLease()));
                        var existing = bindingRegistry.registerSession(record.getRuntimeSessionId(), adopted);
                        return releaseOriginalSession(binding, record, existing == null ? adopted : existing, release, drainClosed)
                                .whenComplete((ignored, error) -> {
                                    if (existing == null && error != null) {
                                        bindingRegistry.removeSession(record.getRuntimeSessionId(), adopted);
                                    }
                                });
                    }, inDrain);
        } else {
            result = releaseOriginalSession(binding, record, context, release, drainClosed);
        }
        return result.exceptionallyCompose(error -> {
            Throwable cause = unwrap(error);
            if (cause instanceof RuntimeBrokerException failure && !failure.isRetryable()) {
                return failed(conflict("workspace_close_identity_unverified", "Original Session release cannot be confirmed", cause));
            }
            return failed(cause);
        });
    }

    private CompletionStage<Void> releaseOriginalSession(RuntimeBindingRecord binding, RuntimeSessionRecord record,
            CompletionStage<SessionContext> context, boolean release, CompletableFuture<Void> drainClosed) {
        return context.thenCompose(original -> {
            requireSameSession(original.session(), record.getSession());
            if (!original.binding().getBindingId().equals(binding.getBindingId())
                    || original.binding().getGeneration() != binding.getGeneration()) {
                throw conflict("workspace_close_identity_unverified", "Release generation differs");
            }
            if (!release) {
                return executionRecovery.settleUnprovenBackgroundRows(original, true).thenRun(() -> {
                    original.lock();
                    try {
                        if (original.hasActiveControl() || executionRepository.hasActiveByRuntimeSession(
                                binding.getBindingId(), binding.getGeneration(), record.getRuntimeSessionId())) {
                            throw conflict("workspace_close_execution_unsettled", "Original background work is unsettled");
                        }
                    } finally {
                        original.unlock();
                    }
                });
            }
            // The close cascade's release is the drain arm: a live hold row
            // gets its stop here, where the caller's fence can wait for the
            // proof, never on a turn's routine release.
            return sessionRelease.releaseSession(original, true, drainClosed).thenAccept(released -> {
                if (!Boolean.TRUE.equals(released)) {
                    throw unavailable("runtime_session_release_failed", "Original Session has not released");
                }
            });
        });
    }
}
