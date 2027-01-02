package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.BindingContext;

import java.time.Clock;
import java.time.Duration;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;

import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.failed;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.unavailable;

/**
 * Gives back the Worker of a shared external Workspace that nobody uses, so that its Sessions go on in the next
 * generation (docs/design/2026-12-31-managed-external-shared-worker.md, step 8).
 */
final class SharedWorkspaceRelease {
    private static final int PAGE = 100;

    private final RuntimeBindingRepository bindingRepository;
    private final RuntimeBindingRegistry bindingRegistry;
    private final RuntimeBindingProvisioning bindingProvisioning;
    private final String brokerOwnerId;
    private final Duration operationLeaseDuration;
    private final Clock clock;

    SharedWorkspaceRelease(RuntimeBindingRepository bindingRepository, RuntimeBindingRegistry bindingRegistry,
            RuntimeBindingProvisioning bindingProvisioning, String brokerOwnerId, Duration operationLeaseDuration,
            Clock clock) {
        this.bindingRepository = bindingRepository;
        this.bindingRegistry = bindingRegistry;
        this.bindingProvisioning = bindingProvisioning;
        this.brokerOwnerId = brokerOwnerId;
        this.operationLeaseDuration = operationLeaseDuration;
        this.clock = clock;
    }

    /** Names one exact provision request, so a repeated call never reaches the generation that followed it. */
    CompletionStage<Void> release(String tenantId, String workspaceId, String provisionRequestId) {
        RuntimeBindingRecord binding = find(BrokerValues.requireId(tenantId, "tenantId"),
                BrokerValues.requireId(workspaceId, "workspaceId"),
                BrokerValues.requireId(provisionRequestId, "provisionRequestId"));
        if (binding == null) {
            return failed(new RuntimeBrokerException(404, "runtime_binding_not_found",
                    "No shared external Runtime has this provision request", false));
        }
        if (!binding.isActive()) {
            return CompletableFuture.completedFuture(null);
        }
        if (binding.getState() == RuntimeBindingRecord.State.READY) {
            startDrain(binding);
        }
        return bindingProvisioning.recoverBinding(binding.getBindingId(), binding.getGeneration(), false)
                .thenAccept(released -> {
                    if (released.isActive()) {
                        throw unavailable("runtime_binding_unavailable", "The Worker has not confirmed its stop yet");
                    }
                });
    }

    private RuntimeBindingRecord find(String tenantId, String workspaceId, String provisionRequestId) {
        String cursor = null;
        while (true) {
            // The storage of an external Workspace carries the ID of the Workspace.
            var page = bindingRepository.findByStorage(tenantId, workspaceId, cursor, PAGE);
            for (RuntimeBindingRecord binding : page) {
                if (RuntimeTermination.isReplaceable(binding) && binding.getProvisionSeed() != null
                        && provisionRequestId.equals(binding.getProvisionSeed().getProvisionRequestId())) {
                    return binding;
                }
            }
            if (page.size() < PAGE) {
                return null;
            }
            cursor = page.getLast().getBindingId();
        }
    }

    private void startDrain(RuntimeBindingRecord binding) {
        String id = binding.getBindingId();
        CompletableFuture<BindingContext> reservation = new CompletableFuture<>();
        if (bindingRegistry.reserveBinding(id, reservation) != null) {
            throw inProgress();
        }
        RuntimeBindingRecord claimed = null;
        try {
            claimed = bindingRepository.claimOperation(id, brokerOwnerId, operationLeaseDuration);
            if (claimed == null) {
                throw inProgress();
            }
            var draining = claimed.withDrainRequested(true, clock.instant())
                    .withState(RuntimeBindingRecord.State.DRAINING, claimed.getLease(), clock.instant());
            if (bindingRepository.beginIdleDrain(claimed, draining) == null) {
                throw new RuntimeBrokerException(409, "workspace_busy", "A Session still uses this Workspace.", true);
            }
        } finally {
            if (claimed != null) {
                bindingRegistry.releaseOperationQuietly(id, claimed.getOperationGeneration());
            }
            bindingRegistry.finishBindingOperation(id, reservation);
            reservation.completeExceptionally(unavailable("runtime_binding_unavailable", "Runtime binding is not available"));
        }
    }

    private static RuntimeBrokerException inProgress() {
        return unavailable("runtime_reconcile_in_progress", "Another operation on this Runtime is in progress");
    }
}
