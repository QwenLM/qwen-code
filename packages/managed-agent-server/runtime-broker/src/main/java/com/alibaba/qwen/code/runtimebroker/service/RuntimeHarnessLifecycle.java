package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;

import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BiFunction;
import java.util.function.Function;

import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.conflict;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.requireOpen;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.safeStage;

final class RuntimeHarnessLifecycle {
    private final RuntimeProvisioner provisioner;
    private final RuntimeBindingRepository bindingRepository;
    private final RuntimeDrainCoordinator drainCoordinator;
    private final SharedWorkspaceRelease sharedRelease;
    private final AtomicBoolean closed;
    private final Function<String, CompletionStage<RuntimeScope>> scopeResolver;
    private final BiFunction<RuntimeScope, String, RuntimeProvisionRequest> provisionRequest;

    RuntimeHarnessLifecycle(RuntimeProvisioner provisioner, RuntimeBindingRepository bindingRepository,
            RuntimeDrainCoordinator drainCoordinator, SharedWorkspaceRelease sharedRelease, AtomicBoolean closed,
            Function<String, CompletionStage<RuntimeScope>> scopeResolver,
            BiFunction<RuntimeScope, String, RuntimeProvisionRequest> provisionRequest) {
        this.provisioner = provisioner;
        this.bindingRepository = bindingRepository;
        this.drainCoordinator = drainCoordinator;
        this.sharedRelease = sharedRelease;
        this.closed = closed;
        this.scopeResolver = scopeResolver;
        this.provisionRequest = provisionRequest;
    }

    public CompletionStage<RuntimeBindingRecord> findBindingForHarnessSession(
            String tenantId, String harnessSessionId) {
        requireOpen(closed);
        String harnessId = BrokerValues.requireId(harnessSessionId, "harnessSessionId");
        return scopeResolver.apply(harnessId).thenApply(scope -> {
            if (!scope.getTenantId().equals(tenantId)) {
                throw conflict("runtime_session_conflict",
                        "Harness Session belongs to another tenant");
            }
            return bindingRepository.findLatestForRequest(provisionRequest.apply(scope, harnessId));
        });
    }

    CompletionStage<Void> releaseIdleWorkspace(String tenantId, String workspaceId, String provisionRequestId) {
        requireOpen(closed);
        return safeStage(() -> sharedRelease.release(tenantId, workspaceId, provisionRequestId));
    }

    RuntimeBindingRecord idleBinding(String tenantId, String bindingId, long generation) {
        requireOpen(closed);
        var binding = bindingRepository.findById(bindingId);
        boolean external = binding != null && WorkspaceExecutionProfile.supportsIndividualExternalRelease(binding.getRequest());
        boolean resume = external && binding.getState() == RuntimeBindingRecord.State.DRAINING
                && binding.isDrainRequested();
        if (binding == null || binding.getGeneration() != generation || !binding.getBindingId().equals(bindingId)
                || !resume && (binding.getState() != RuntimeBindingRecord.State.READY || binding.isDrainRequested())
                || !external && binding.getOperationOwner() != null || binding.getLease() == null
                || !binding.getRequest().getScope().getTenantId().equals(tenantId)
                || !"session".equals(binding.getRequest().getScope().getIsolationClass())
                || !external && !RuntimeProviderKinds.LOCAL_PROCESS.equals(binding.getRequest().getProvisionerKind())
                || !provisioner.supportsDrainedStop(binding)
                || !bindingRepository.isIdleBinding(binding)
                || !external && provisioner.registeredLocalPid(binding.getProvisionSeed().getProvisionRequestId(),
                        binding.getResourceHandle().toJson()) == null) {
            return null;
        }
        return binding;
    }

    CompletionStage<Boolean> releaseIdleBinding(String tenantId, String bindingId, long generation) {
        boolean external = bindingId.startsWith("external/");
        String id = external ? bindingId.substring("external/".length()) : bindingId;
        var binding = idleBinding(tenantId, id, generation);
        return binding == null || external != WorkspaceExecutionProfile.isExternalWorkspaceRequest(binding.getRequest())
                ? CompletableFuture.completedFuture(false)
                : drainCoordinator.drainBinding(binding, null, null, null, true).thenApply(ignored -> true);
    }

    CompletionStage<Boolean> drainPersonalFiles(String tenant, String storage, String lease, String runtime) {
        requireOpen(closed);
        var binding = bindingRepository.findActiveByLeaseId(tenant, storage, lease).orElse(null);
        if (binding == null || binding.getLease() == null || binding.getState() != RuntimeBindingRecord.State.READY
                || binding.isDrainRequested() || binding.getOperationOwner() != null
                || !tenant.equals(binding.getRequest().getScope().getTenantId()) || !storage.equals(binding.getRequest().getStorageId())
                || !lease.equals(binding.getLease().getLeaseId()) || !runtime.equals(binding.getLease().getRuntimeInstanceId())
                || !WorkspaceExecutionProfile.isSessionFilesRequest(binding.getRequest())) {
            return CompletableFuture.completedFuture(false);
        }
        return drainCoordinator.drainBinding(binding, null, null, null, true).thenApply(ignored -> true)
                .exceptionallyCompose(error -> RuntimeBrokerSupport.unwrap(error) instanceof RuntimeBrokerException failure
                        && "runtime_idle_drain_refused".equals(failure.getCode())
                                ? CompletableFuture.completedFuture(false) : CompletableFuture.failedFuture(error));
    }

    public boolean supportsDrainedStop() {
        return provisioner.supportsDrainedStop();
    }

    public boolean supportsDrainedStopKind(String kind) {
        return provisioner.supportsDrainedStopKind(kind);
    }

    public boolean supportsDrainedStop(RuntimeBindingRecord binding) {
        return provisioner.supportsDrainedStop(binding);
    }

    public void requestHarnessDrain(String tenantId, String harnessSessionId) {
        requireOpen(closed);
        bindingRepository.requestHarnessDrain(tenantId, harnessSessionId);
    }

    public CompletionStage<Void> drainHarnessSession(String tenantId, String harnessSessionId) {
        return drainCoordinator.drainHarnessSession(tenantId, harnessSessionId);
    }

    public CompletionStage<List<RuntimeDrainReceipt>> drainHarnessReceipts(String tenantId,
            String harnessSessionId) {
        return drainCoordinator.drainHarnessReceipts(tenantId, harnessSessionId);
    }

    public CompletionStage<Void> drainHarnessResources(String tenantId, String harnessSessionId,
            RuntimeLifecycleAuthority authority, boolean stoppedOnly) {
        return drainCoordinator.drainHarnessResources(tenantId, harnessSessionId, authority, stoppedOnly);
    }

    public CompletionStage<Void> prepareHarnessResources(String tenantId, String harnessSessionId,
            RuntimeLifecycleAuthority authority) {
        return drainCoordinator.prepareHarnessResources(tenantId, harnessSessionId, authority);
    }

    public CompletionStage<Void> retireStorageBinding(String tenantId, String storageId,
            String operationId, String bindingId, long generation) {
        return drainCoordinator.retireStorageBinding(tenantId, storageId, operationId, bindingId, generation);
    }
}
