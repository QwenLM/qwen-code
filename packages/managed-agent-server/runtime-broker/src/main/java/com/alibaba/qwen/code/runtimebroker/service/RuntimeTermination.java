package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.HarnessOwnership;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.function.Function;
import java.util.function.Supplier;

import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.failed;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.safeStage;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.unavailable;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.unwrap;

/**
 * Learns that the Worker of a shared external Workspace is gone for good, and gives one answer about its generation.
 * Only the provider can confirm it (docs/design/2026-12-27-managed-external-worker-termination.md).
 */
final class RuntimeTermination {
    private static final Logger LOG = LoggerFactory.getLogger(RuntimeTermination.class);
    private static final String LOST = "runtime_broker_runtime_lost";
    static final Duration ASK_INTERVAL = Duration.ofSeconds(10);
    private static final Duration WARM_ASK_TIMEOUT = Duration.ofSeconds(2);

    private final Set<String> asked = ConcurrentHashMap.newKeySet();
    private final RuntimeBindingRepository bindingRepository;
    private final RuntimeBindingRegistry bindingRegistry;
    private final RuntimeBindingProvisioning bindingProvisioning;
    private final RuntimeProvisioner provisioner;
    private final ScheduledExecutorService scheduler;

    RuntimeTermination(RuntimeBindingRepository bindingRepository, RuntimeBindingRegistry bindingRegistry,
            RuntimeBindingProvisioning bindingProvisioning, RuntimeProvisioner provisioner,
            ScheduledExecutorService scheduler) {
        this.bindingRepository = bindingRepository;
        this.bindingRegistry = bindingRegistry;
        this.bindingProvisioning = bindingProvisioning;
        this.provisioner = provisioner;
        this.scheduler = scheduler;
    }

    static boolean isTerminated(RuntimeBindingRecord binding) {
        return binding.getState() == RuntimeBindingRecord.State.RELEASED && binding.isWorkerTerminated();
    }

    static boolean isLost(Throwable error) {
        return unwrap(error) instanceof RuntimeBrokerException failure && LOST.equals(failure.getCode());
    }

    private static boolean isEvidenceRefusal(Throwable error) {
        return unwrap(error) instanceof RuntimeBrokerException failure
                && "runtime_deployment_evidence_required".equals(failure.getCode());
    }

    static RuntimeBrokerException lost() {
        return unavailable(LOST, "The Worker of this Runtime generation was terminated");
    }

    static RuntimeBrokerException terminatedLost() {
        return new RuntimeBrokerException(503, LOST, lost().getMessage(), true, null, Map.of("terminated", true));
    }

    static boolean isTerminated(RuntimeObservation observation) {
        return observation != null && observation.getStopEvidence() != null && observation.getStopEvidence().endsWorker();
    }

    /** Whether an idle release started the drain of this binding and nobody finished it yet. */
    static boolean isReleasing(RuntimeBindingRecord binding) {
        return binding.getState() == RuntimeBindingRecord.State.DRAINING && binding.isDrainRequested()
                && isReplaceable(binding);
    }

    /** What the drained Worker of an idle release proves: the same as the termination of a container of its own. */
    static RuntimeObservation drained(RuntimeBindingRecord binding, Instant now) {
        return RuntimeObservation.notFound(drained(binding, now, RuntimeRecoveryEvidence.Fact.JOURNAL_LOST),
                drained(binding, now, RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED));
    }

    private static RuntimeRecoveryEvidence drained(RuntimeBindingRecord binding, Instant now,
            RuntimeRecoveryEvidence.Fact fact) {
        var seed = binding.getProvisionSeed();
        return new RuntimeRecoveryEvidence(seed.getProvisionRequestId(), fact, RuntimeRecoveryEvidence.WORKER_DRAINED,
                now, binding.getRequest().getStorageId(), seed.getProvisionRequestId(), seed.getProvisionalRuntimeId(),
                seed.getGatewayIncarnation(), seed.getLeaseId(), seed.getEpoch(), binding.getResourceHandle());
    }

    static void requireNotTerminated(RuntimeObservation observation) {
        if (isTerminated(observation)) {
            throw lost();
        }
    }

    /**
     * A request about a Worker failed: asks its provider, at most once per interval, without delaying the caller.
     * An answer other than a termination changes nothing.
     */
    void workerFailed(String bindingId) {
        safeStage(() -> {
            RuntimeBindingRecord binding = asked.contains(bindingId) ? null : bindingRepository.findById(bindingId);
            if (binding == null || !binding.isActive()
                    || !isReplaceable(binding) || !asked.add(bindingId)) {
                return CompletableFuture.completedFuture(null);
            }
            scheduler.schedule(() -> {
                asked.remove(bindingId);
            }, ASK_INTERVAL.toMillis(), TimeUnit.MILLISECONDS);
            return provisioner.isTerminated(binding)
                    .thenCompose(terminated -> terminated ? record(binding) : CompletableFuture.completedFuture(null));
        }).whenComplete((ignored, error) -> {
            if (error != null) {
                LOG.debug("Runtime binding {} could not be checked for a termination", bindingId, error);
            }
        });
    }

    /**
     * Whether a Turn may skip the confirmation of its binding. A container can be deleted right after it was confirmed,
     * so its provider is still asked for that. As above, an answer other than a termination changes nothing.
     */
    boolean isWarm(RuntimeBindingRecord binding) {
        if (!bindingRegistry.isBindingWarm(binding)) {
            return false;
        }
        boolean terminated = isReplaceable(binding) && safeStage(() -> provisioner.isTerminated(binding))
                .toCompletableFuture().completeOnTimeout(false, WARM_ASK_TIMEOUT.toMillis(), TimeUnit.MILLISECONDS)
                .exceptionally(error -> false).join();
        if (terminated) {
            bindingRegistry.forgetConfirmation(binding.getBindingId());
        }
        return !terminated;
    }

    static boolean isReplaceable(RuntimeBindingRecord binding) {
        return WorkspaceExecutionProfile.isExternalWorkspaceRequest(binding.getRequest())
                && HarnessOwnership.sharesRuntimeSessions(binding.getRequest());
    }

    /**
     * A terminated generation refuses new work with one retryable code. The same code without {@code terminated} is a
     * loss that nobody confirmed: the old Worker may still run.
     */
    <T> CompletionStage<T> orLost(CompletionStage<T> request, Supplier<CompletionStage<RuntimeBindingRecord>> original) {
        return settle(request, original, ignored -> failed(terminatedLost()));
    }

    /** Nothing is left to stop or hand back on a terminated generation. */
    CompletionStage<Boolean> orReleased(CompletionStage<Boolean> request, String harnessSessionId, String runtimeSessionId) {
        return settle(request, () -> bindingOf(harnessSessionId, runtimeSessionId), binding -> {
            bindingRegistry.removeSession(runtimeSessionId, binding);
            return CompletableFuture.completedFuture(true);
        });
    }

    CompletionStage<RuntimeBindingRecord> extensionBinding(Supplier<CompletionStage<RuntimeScope>> scopeStage,
            String harnessId, String bindingId, Long generation, boolean recovery) {
        if (bindingId == null) {
            return CompletableFuture.completedFuture(null);
        }
        return scopeStage.get().thenApply(scope -> {
            if (!ManagedExtensionExecutionProfile.admits(scope.getCapabilityDigest())) {
                return null;
            }
            RuntimeBindingRecord found = bindingRepository.findById(bindingId);
            if (!RuntimeBrokerSupport.ownsExtensionRuntime(found, generation, scope, harnessId)) {
                return null;
            }
            if (recovery) {
                bindingRepository.requireHarnessRecovery(found.getRequest(), scope, harnessId, null);
            } else {
                bindingRepository.requireHarnessAdmission(found.getRequest(), scope, harnessId, null);
            }
            return found;
        });
    }

    CompletionStage<RuntimeBindingRecord> bindingOf(String harnessSessionId, String runtimeSessionId) {
        return bindingRegistry.persistedSession(harnessSessionId, runtimeSessionId)
                .thenApply(RuntimeSessionRecord::getBindingId).thenApply(bindingRepository::findById);
    }

    private <T> CompletionStage<T> settle(CompletionStage<T> request,
            Supplier<CompletionStage<RuntimeBindingRecord>> original,
            Function<RuntimeBindingRecord, CompletionStage<T>> terminated) {
        return request.exceptionallyCompose(error -> safeStage(original).handle((binding, missing) -> binding)
                .thenCompose(binding -> {
                    if (binding == null) {
                        return failed(unwrap(error));
                    }
                    if (isTerminated(binding)) {
                        return terminated.apply(binding);
                    }
                    if (!isLost(error) && !isReleasing(binding)) {
                        if (!isEvidenceRefusal(error)) {
                            workerFailed(binding.getBindingId());
                        }
                        return failed(unwrap(error));
                    }
                    return record(binding).handle((recorded, failure) -> recorded)
                            .thenCompose(recorded -> recorded != null && isTerminated(recorded)
                                    ? terminated.apply(recorded) : failed(unwrap(error)));
                }));
    }

    private CompletionStage<RuntimeBindingRecord> record(RuntimeBindingRecord binding) {
        return bindingProvisioning.recoverBinding(binding.getBindingId(), binding.getGeneration(), false);
    }
}
