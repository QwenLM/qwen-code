package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.HarnessOwnership;
import com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.BindingContext;

import java.time.Clock;
import java.time.Duration;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Executor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Supplier;

import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.conflict;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.failed;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.requireOpen;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.retirementOwns;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.safeStage;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.unavailable;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.unwrap;

/** Observes saved bindings under the Broker's operation claim. */
final class RuntimeBindingRecovery {
    private final RuntimeBindingProvisioning provisioning;
    private final RuntimeProvisionLostRecovery lostRecovery;
    private final RuntimeBindingRegistry bindingRegistry;
    private final RuntimeBindingRepository bindingRepository;
    private final ToolExecutionRepository executionRepository;
    private final RuntimeProvisioner provisioner;
    private final String brokerOwnerId;
    private final Duration operationLeaseDuration;
    private final Clock clock;
    private final AtomicBoolean closed;

    RuntimeBindingRecovery(RuntimeBindingProvisioning provisioning, RuntimeProvisionLostRecovery lostRecovery,
            RuntimeBindingRegistry bindingRegistry, RuntimeBindingRepository bindingRepository,
            ToolExecutionRepository executionRepository, RuntimeProvisioner provisioner,
            String brokerOwnerId, Duration operationLeaseDuration, Clock clock, AtomicBoolean closed) {
        this.provisioning = provisioning;
        this.lostRecovery = lostRecovery;
        this.bindingRegistry = bindingRegistry;
        this.bindingRepository = bindingRepository;
        this.executionRepository = executionRepository;
        this.provisioner = provisioner;
        this.brokerOwnerId = brokerOwnerId;
        this.operationLeaseDuration = operationLeaseDuration;
        this.clock = clock;
        this.closed = closed;
    }

    CompletionStage<Void> retryForHarnessSession(HarnessSessionResolver resolver, String tenantId, String harnessSessionId) {
        requireOpen(closed);
        String harnessId = BrokerValues.requirePathSafe(
                BrokerValues.requireHarnessSessionId(harnessSessionId, "harnessSessionId"), "harnessSessionId");
        return RuntimeBrokerSupport.resolveScope(resolver, harnessId, true, null).thenComposeAsync(scope -> {
            RuntimeProvisionRequest request = RuntimeBrokerSupport.provisionRequest(provisioner, scope, harnessId);
            if (!scope.getTenantId().equals(tenantId)
                    || !WorkspaceExecutionProfile.isExternalWorkspaceRequest(request)
                    || !HarnessOwnership.sharesRuntimeSessions(request)) {
                return failed(firstLeaseUnavailable());
            }
            bindingRepository.requireHarnessAdmission(request, scope, harnessId, null);
            return retryFirstLease(bindingRepository.findLatestForRequest(request));
        }, provisioning.tracing().tracer().inCurrentContext());
    }

    private CompletionStage<Void> retryFirstLease(RuntimeBindingRecord binding) {
        if (binding == null || binding.isDrainRequested() || binding.getProvisionSeed() == null
                || !provisioner.supportsStartupRecovery(binding.getResourceHandle())) {
            return failed(firstLeaseUnavailable());
        }
        if (firstLeaseReady(binding)) {
            return CompletableFuture.completedFuture(null);
        }
        return recoverBinding(binding.getBindingId(), binding.getGeneration(), true, null, binding)
                .thenApply(ignored -> null);
    }

    private boolean firstLeaseAlreadyPublished(RuntimeBindingRecord current, RuntimeBindingRecord target) {
        if (!samePlacementWithoutDrain(current, target)) {
            throw firstLeaseUnavailable();
        }
        return firstLeaseReady(current);
    }

    private boolean firstLeaseReady(RuntimeBindingRecord binding) {
        boolean ready = binding.getState() == RuntimeBindingRecord.State.READY && binding.getLease() != null
                && binding.getAttestationGeneration() > 0 && binding.getProvisionSeed().matches(binding.getLease());
        if (!ready && !isBlockedBeforeFirstLease(binding)) {
            throw firstLeaseUnavailable();
        }
        if (retirementOwns(bindingRepository, binding)) {
            throw conflict("workspace_migrating", "Storage is under maintenance.");
        }
        return ready;
    }

    static boolean matchesFirstLeaseTarget(RuntimeBindingRecord current, RuntimeBindingRecord target) {
        return samePlacementWithoutDrain(current, target) && isBlockedBeforeFirstLease(current);
    }

    private static boolean samePlacementWithoutDrain(RuntimeBindingRecord current, RuntimeBindingRecord target) {
        return current.sameIdentity(target) && !current.isDrainRequested()
                && target.getResourceHandle().equals(current.getResourceHandle());
    }

    private static boolean isBlockedBeforeFirstLease(RuntimeBindingRecord binding) {
        return binding.getState() == RuntimeBindingRecord.State.RECOVERY_BLOCKED && !binding.isDrainRequested()
                && binding.getLease() == null && binding.getAttestationGeneration() == 0;
    }

    static RuntimeBrokerException firstLeaseUnavailable() {
        return conflict("runtime_broker_recovery_blocked", "The original Workspace Worker is not ready to retry");
    }

    private boolean externalRecoveryEligible(RuntimeBindingRecord binding) {
        return binding != null
                && WorkspaceExecutionProfile.isExternalWorkspaceRequest(binding.getRequest())
                && "workspace".equals(
                        binding.getRequest().getScope().getIsolationClass())
                && (binding.getState() == RuntimeBindingRecord.State.READY
                        || binding.getState()
                                == RuntimeBindingRecord.State.RECOVERY_BLOCKED)
                && !binding.isDrainRequested() && binding.getLease() != null
                && binding.getProvisionSeed() != null
                && binding.getProvisionSeed().matches(binding.getLease())
                && !retirementOwns(bindingRepository, binding)
                && !executionRepository.hasActiveByBinding(
                        binding.getBindingId(), binding.getGeneration());
    }

    /** An idle release stops its Worker. Only the provider can answer for a Worker that does not prove the stop. */
    private CompletionStage<RuntimeObservation> observe(RuntimeBindingRecord claimed) {
        Supplier<CompletionStage<RuntimeObservation>> reconciled = () -> provisioner.reconcile(claimed.getRequest(),
                claimed.getProvisionSeed(), claimed.getResourceHandle(), claimed.getLease());
        if (!RuntimeTermination.isReleasing(claimed) || retirementOwns(bindingRepository, claimed)) {
            return reconciled.get();
        }
        return safeStage(() -> provisioner.stopDrained(claimed))
                .thenApply(receipt -> RuntimeTermination.drained(claimed, clock.instant()))
                .exceptionallyCompose(error -> reconciled.get());
    }

    /** A lookup needs the original Worker, so it records a termination and still fails. */
    private CompletionStage<RuntimeBindingRecord> cleanupLost(RuntimeBindingRecord lost, boolean lookupOnly) {
        CompletionStage<RuntimeBindingRecord> cleaned = lostRecovery.cleanupLost(lost);
        return !lookupOnly ? cleaned : cleaned.thenCompose(recovered -> {
            bindingRegistry.forgetBinding(recovered);
            return failed(RuntimeTermination.isTerminated(recovered)
                    ? RuntimeTermination.terminatedLost() : RuntimeTermination.lost());
        });
    }

    CompletionStage<RuntimeBindingRecord> recoverBinding(String bindingId, long expectedGeneration, boolean lookupOnly,
            Long expectedVersion) {
        return recoverBinding(bindingId, expectedGeneration, lookupOnly, expectedVersion, null);
    }

    private CompletionStage<RuntimeBindingRecord> recoverBinding(String bindingId, long expectedGeneration,
            boolean lookupOnly, Long expectedVersion, RuntimeBindingRecord firstLeaseTarget) {
        requireOpen(closed);
        RuntimeBindingRecord record = bindingRepository.findById(bindingId);
        if (record == null || record.getGeneration() != expectedGeneration
                || !provisioner.supportsKind(record.getRequest().getProvisionerKind())) {
            return failed(conflict("runtime_broker_recovery_blocked", "Saved Runtime recovery is unavailable"));
        }
        if (firstLeaseTarget != null && firstLeaseAlreadyPublished(record, firstLeaseTarget)) {
            return CompletableFuture.completedFuture(record);
        }
        if (expectedVersion != null
                && (expectedVersion < 0 || record.getVersion() != expectedVersion
                        || !externalRecoveryEligible(record))) {
            return failed(conflict("runtime_broker_recovery_blocked",
                    expectedVersion < 0 ? "Invalid recovery snapshot" : "Recovery snapshot is stale or unsettled"));
        }
        if (!lookupOnly && record.getState() != RuntimeBindingRecord.State.LOST && retirementOwns(bindingRepository, record)) {
            return CompletableFuture.completedFuture(record);
        }
        if (!provisioner.supportsStartupRecovery(record.getResourceHandle())) {
            return failed(conflict("runtime_broker_recovery_blocked", "Saved Runtime recovery is unavailable"));
        }
        if (!record.isActive()) {
            return CompletableFuture.completedFuture(record);
        }
        CompletableFuture<BindingContext> reservation = new CompletableFuture<>();
        AtomicReference<BindingContext> adopted = new AtomicReference<>();
        if (bindingRegistry.reserveBinding(bindingId, reservation) != null) {
            return failed(unavailable("runtime_reconcile_in_progress", "Runtime recovery is already in progress"));
        }
        RuntimeBindingRecord claimed;
        try {
            claimed = bindingRepository.claimOperation(bindingId, brokerOwnerId, operationLeaseDuration);
        } catch (RuntimeException error) {
            bindingRegistry.finishBindingOperation(bindingId, reservation);
            reservation.completeExceptionally(error);
            return failed(error);
        }
        CompletionStage<RuntimeBindingRecord> operation = safeStage(() -> {
            if (claimed == null || claimed.getGeneration() != expectedGeneration) {
                return failed(unavailable("runtime_reconcile_in_progress", "Another Broker owns Runtime recovery"));
            }
            if (lookupOnly) {
                bindingRegistry.trackObservationClaim(claimed);
            }
            // claimOperation 的原子版本递增必须紧接快照；恢复期间若有变更，
            // 不能把这个绑定重新放回 READY。
            if (firstLeaseTarget != null && firstLeaseAlreadyPublished(claimed, firstLeaseTarget)) {
                return CompletableFuture.completedFuture(claimed);
            }
            if (expectedVersion != null
                    && (claimed.getVersion() != expectedVersion + 1
                            || !externalRecoveryEligible(claimed))) {
                return failed(conflict("runtime_broker_recovery_blocked",
                        "Recovery snapshot was fenced"));
            }
            if (expectedVersion != null || firstLeaseTarget != null) {
                lostRecovery.requireRecoveryAdmission(claimed);
            }
            if (!lookupOnly && claimed.getState() != RuntimeBindingRecord.State.LOST
                    && retirementOwns(bindingRepository, claimed)) {
                return CompletableFuture.completedFuture(lostRecovery.restoreFence(claimed));
            }
            if (claimed.getState() == RuntimeBindingRecord.State.LOST) {
                if (lookupOnly && !claimed.isWorkerTerminated()) {
                    return failed(conflict("workspace_close_identity_unverified", "Original Hook Runtime is lost"));
                }
                return cleanupLost(claimed, lookupOnly);
            }
            if (!provisioning.canReconcile(claimed) && claimed.getState() != RuntimeBindingRecord.State.DRAINING) {
                return failed(conflict("runtime_broker_recovery_blocked", "Saved Runtime cannot be observed"));
            }
            Executor inParent = provisioning.tracing().tracer().inCurrentContext();
            return provisioning.renewingStep(claimed, () -> observe(claimed))
                    .handle((observed, error) -> {
                        if (error != null) {
                            // 一次失败的重新取证不构成身份结论：它是"没有证据",
                            // 因此本次围栏不能留下来把健康的 binding 卡住。
                            lostRecovery.restoreFence(claimed);
                            throw error instanceof CompletionException
                                    ? (CompletionException) error
                                    : new CompletionException(unwrap(error));
                        }
                        return observed;
                    })
                    .thenComposeAsync(observed -> {
                        RuntimeBindingRecord current = lostRecovery.renewRecoveryClaim(claimed);
                        if (firstLeaseTarget != null) {
                            if (observed == null || observed.getOutcome() == RuntimeObservation.Outcome.UNKNOWN
                                    || observed.getOutcome() == RuntimeObservation.Outcome.STARTING) {
                                return failed(unavailable("runtime_broker_reconciliation_required",
                                        "The original Workspace Worker has no readiness evidence yet"));
                            }
                            if (observed.getOutcome() != RuntimeObservation.Outcome.READY) {
                                return failed(firstLeaseUnavailable());
                            }
                        }
                        if (observed == null) {
                            return CompletableFuture.completedFuture(lostRecovery.restoreFence(claimed));
                        }
                        if (lookupOnly && observed.getOutcome() != RuntimeObservation.Outcome.READY
                                && !RuntimeTermination.isTerminated(observed)) {
                            lostRecovery.restoreFence(claimed);
                            return failed(conflict("workspace_close_identity_unverified", "Original Hook Runtime is unverified"));
                        }
                        if (observed.getOutcome() == RuntimeObservation.Outcome.NOT_FOUND
                                && observed.getLossEvidence() != null) {
                            RuntimeBindingRecord lost = bindingRepository.compareAndSet(current,
                                    current.withRecoveryEvidence(observed.getLossEvidence(),
                                            observed.getStopEvidence(), clock.instant()));
                            return lost == null
                                    ? failed(unavailable("runtime_provision_fenced", "Runtime recovery claim expired"))
                                    : cleanupLost(lost, lookupOnly);
                        }
                        if (observed.getOutcome() == RuntimeObservation.Outcome.READY
                                && current.getState() != RuntimeBindingRecord.State.DRAINING) {
                            return provisioning.adoptObservation(bindingId, claimed.getOperationGeneration(), observed,
                                    provisioning.cleanupStepTimeoutMillis(), null, firstLeaseTarget)
                                    .thenApply(context -> {
                                        adopted.set(context);
                                        return context.record();
                                    });
                        }
                        if (firstLeaseTarget != null) {
                            return failed(firstLeaseUnavailable());
                        }
                        // A Worker that was told to stop must never serve again, so its release stays open.
                        if (observed.getOutcome() == RuntimeObservation.Outcome.CONFLICT
                                && !RuntimeTermination.isReleasing(current)) {
                            provisioning.blockRecovery(current);
                            return CompletableFuture.completedFuture(bindingRepository.findById(bindingId));
                        }
                        // 取证没有结论时恢复本次加围栏前的 READY。
                        return CompletableFuture.completedFuture(lostRecovery.restoreFence(claimed));
                    }, inParent);
        });
        // The inner steps are each bounded and the claim is renewed between
        // them, so the chain can legitimately span more than one lease; the
        // outer backstop uses the same 4x deadline as reconciliation instead
        // of cutting a healthy chain at exactly one lease.
        return operation.toCompletableFuture().orTimeout(provisioning.operationDeadlineMillis(), TimeUnit.MILLISECONDS)
                .whenComplete((recovered, error) -> {
                    if (claimed != null) {
                        bindingRegistry.releaseOperationQuietly(bindingId, claimed.getOperationGeneration());
                    }
                    if (recovered != null && recovered.getState() == RuntimeBindingRecord.State.RELEASED) {
                        bindingRegistry.forgetBinding(recovered);
                    }
                    bindingRegistry.finishBindingOperation(bindingId, reservation);
                    BindingContext healthy = error == null ? adopted.get() : null;
                    if (healthy != null) {
                        reservation.complete(healthy);
                    } else {
                        reservation.completeExceptionally(unavailable("runtime_reconciliation_required",
                                "Maintenance observation completed; retry using current authorization"));
                    }
                });
    }
}
