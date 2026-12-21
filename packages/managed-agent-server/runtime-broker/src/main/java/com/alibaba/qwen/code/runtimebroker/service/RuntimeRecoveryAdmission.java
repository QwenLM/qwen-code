package com.alibaba.qwen.code.runtimebroker.service;

import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.conflict;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.safeStage;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.unavailable;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.unwrap;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import java.time.Clock;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Executor;
import java.util.function.Function;

final class RuntimeRecoveryAdmission {
    // Only a failure that is evidence about identity may block the recovery of
    // a restored binding. Other non-retryable transport codes say nothing
    // about who is behind the endpoint - a throttle or an incompatible route
    // answers 429, 408 or 404, which the transport reports as a
    // non-retryable incompatibility - and blocking on those would wedge the
    // binding behind an operator until the transient condition is forgotten.
    static final Set<String> IDENTITY_FAILURES = Set.of(
            "managed_runtime_identity_conflict",
            "managed_runtime_unauthorized");
    private static final String BLOCKED_CODE = "runtime_broker_recovery_blocked";
    private static final String BLOCKED_MESSAGE =
            "Pending tool execution requires confirmation before lost recovery.";

    private RuntimeRecoveryAdmission() {}

    /**
     * Closes tool admission before checking for active executions. The CAS
     * update conflicts with the admission transaction's shared binding lock,
     * so every execution admitted against READY commits before this returns
     * and any later admission is refused.
     */
    static RuntimeBindingRecord fenceBeforeLostEvidence(
            RuntimeProvisioner provisioner,
            RuntimeBindingRepository bindingRepository,
            RuntimeBindingRecord current,
            Clock clock) {
        if (!provisioner.requiresIdleBeforeLostRecovery(current.getRequest())
                || current.getState() != RuntimeBindingRecord.State.READY) {
            return current;
        }
        RuntimeBindingRecord fenced = bindingRepository.compareAndSet(
                current,
                current.withState(
                        RuntimeBindingRecord.State.RECOVERY_BLOCKED,
                        current.getLease(),
                        clock.instant()));
        if (fenced == null) {
            throw unavailable("runtime_provision_fenced", "Runtime recovery claim expired");
        }
        return fenced;
    }

    static boolean requiresConfirmation(
            RuntimeProvisioner provisioner,
            ToolExecutionRepository executionRepository,
            RuntimeBindingRecord binding) {
        return provisioner.requiresIdleBeforeLostRecovery(binding.getRequest())
                && executionRepository.hasActiveByBinding(
                        binding.getBindingId(), binding.getGeneration());
    }

    static RuntimeBrokerException recoveryBlocked() {
        return conflict(BLOCKED_CODE, BLOCKED_MESSAGE);
    }

    static void completeConfirmFailure(
            RuntimeProvisioner provisioner,
            ToolExecutionRepository executionRepository,
            RuntimeBindingRegistry bindingRegistry,
            RuntimeBindingRecord record,
            RuntimeProvisionRequest request,
            RuntimeLease lease,
            Throwable cause,
            CompletableFuture<RuntimeBindingRegistry.BindingContext> confirmed,
            Function<RuntimeProvisionRequest, CompletionStage<RuntimeBindingRegistry.BindingContext>>
                    retry,
            Executor executor) {
        boolean invalidate = cause instanceof RuntimeBrokerException failure
                && IDENTITY_FAILURES.contains(failure.getCode());
        if (!invalidate) {
            try {
                invalidate = !provisioner.canRetryFailedConfirm(lease);
            } catch (RuntimeException checkFailure) {
                cause.addSuppressed(checkFailure);
                invalidate = true;
            }
        }
        RuntimeBindingRegistry.InvalidationOutcome outcome =
                RuntimeBindingRegistry.InvalidationOutcome.FAILED;
        if (invalidate) {
            try {
                boolean requireIdle =
                        provisioner.requiresIdleBeforeLostRecovery(record.getRequest());
                outcome = bindingRegistry.invalidateBindingGuarded(
                        record, requireIdle, executionRepository);
            } catch (RuntimeException invalidationFailure) {
                cause.addSuppressed(invalidationFailure);
                confirmed.completeExceptionally(cause);
                return;
            }
        }
        if (outcome == RuntimeBindingRegistry.InvalidationOutcome.RECOVERY_BLOCKED) {
            confirmed.completeExceptionally(recoveryBlocked());
        } else if (outcome == RuntimeBindingRegistry.InvalidationOutcome.INVALIDATED
                && provisioner.replacesInvalidatedBinding(record.getRequest())
                && cause instanceof RuntimeBrokerException failure
                && IDENTITY_FAILURES.contains(failure.getCode())) {
            safeStage(() -> retry.apply(request)).whenCompleteAsync((retried, retryError) -> {
                if (retryError == null) {
                    confirmed.complete(retried);
                } else {
                    confirmed.completeExceptionally(unwrap(retryError));
                }
            }, executor);
        } else {
            confirmed.completeExceptionally(cause);
        }
    }
}
