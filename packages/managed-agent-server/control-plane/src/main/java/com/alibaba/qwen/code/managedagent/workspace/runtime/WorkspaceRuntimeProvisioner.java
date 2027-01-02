package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.HarnessOwnership;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;

public final class WorkspaceRuntimeProvisioner implements RuntimeProvisioner {
    private final RuntimeProvisioner delegate;
    private final WorkspaceRuntimeResolver resolver;
    private final WorkspaceExecutionStore executionStore;
    private final RuntimeBindingRepository bindings;

    public WorkspaceRuntimeProvisioner(RuntimeProvisioner delegate, WorkspaceRuntimeResolver resolver,
            WorkspaceExecutionStore executionStore) {
        this(delegate, resolver, executionStore, null);
    }

    public WorkspaceRuntimeProvisioner(RuntimeProvisioner delegate, WorkspaceRuntimeResolver resolver,
            WorkspaceExecutionStore executionStore, RuntimeBindingRepository bindings) {
        this.bindings = bindings;
        this.delegate = delegate;
        this.resolver = resolver;
        this.executionStore = executionStore;
    }

    @Override
    public RuntimeProvisionRequest createRequest(RuntimeScope scope, String isolationKey) {
        return createRequest(scope, isolationKey, isolationKey);
    }

    @Override
    public RuntimeProvisionRequest createRequest(RuntimeScope scope, String isolationKey, String harnessSessionId) {
        if (!WorkspaceExecutionProfile.admitsCapabilityDigest(scope.getCapabilityDigest())) {
            return delegate.createRequest(scope, isolationKey);
        }
        if (harnessSessionId == null && isolationKey == null
                && "workspace".equals(scope.getIsolationClass())
                && (WorkspaceExecutionProfile.CAPABILITY_DIGEST.equals(scope.getCapabilityDigest())
                        || ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST
                                .equals(scope.getCapabilityDigest()))
                && scope.getLifecycleAuthority() == null) {
            if (resolver == null) {
                throw WorkspaceExecutionStore.unavailable();
            }
            resolver.requireExternalWorkspaceCurrent(scope, scope.getWorkspaceId());
            var selected = delegate.createRequest(scope, null);
            if (!WorkspaceExecutionProfile.isExternalWorkspaceRequest(selected)
                    || !scope.equals(selected.getScope())
                    || selected.getIsolationKey() != null
                    || !scope.getWorkspaceId().equals(selected.getStorageId())) {
                throw WorkspaceExecutionStore.unavailable();
            }
            return selected;
        }
        var resolved = resolver.resolve(harnessSessionId, scope.getLifecycleAuthority());
        if (!resolved.scope().equals(scope)) {
            throw WorkspaceExecutionStore.unavailable();
        }
        var selected = delegate.createRequest(scope, isolationKey);
        return new RuntimeProvisionRequest(scope, isolationKey, selected.getProvisionerKind(), resolved.binding().getStorageId());
    }

    @Override
    public String kind() {
        return delegate.kind();
    }

    @Override
    public boolean supportsKind(String kind) {
        return delegate.supportsKind(kind);
    }

    @Override
    public void reserveResource(RuntimeBindingRecord binding) {
        delegate.reserveResource(binding);
    }

    @Override
    public RuntimeProvisioner drainProvisioner(RuntimeBindingRecord binding) {
        // The Broker already holds the drain fence and uses the saved boot identity.
        return delegate.drainProvisioner(binding);
    }

    @Override
    public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
        requireReady(request);
        return delegate.provision(request);
    }

    @Override
    public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        requireReady(request);
        return delegate.provision(request, seed);
    }

    @Override
    public CompletionStage<ProvisionedRuntime> provisionAttested(
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        requireReady(request);
        return delegate.provisionAttested(request, seed);
    }

    @Override
    public CompletionStage<RuntimeResourceHandle> ensureResource(RuntimeProvisionRequest request,
            RuntimeProvisionSeed seed, RuntimeResourceHandle knownHandle) {
        requireReady(request);
        return delegate.ensureResource(request, seed, knownHandle);
    }

    private void requireReady(RuntimeProvisionRequest request) {
        if (!request.isManagedContext() || !executionStore.verifiedRecoveryEnabled()) {
            return;
        }
        if (WorkspaceExecutionProfile.isExternalWorkspaceRequest(request)
                && HarnessOwnership.sharesRuntimeSessions(request)) {
            resolver.requireExternalWorkspaceCurrent(
                    request.getScope(), request.getStorageId());
            return;
        }
        if (request.getIsolationKey() != null) {
            var resolved = resolver.resolve(request.getIsolationKey(), request.getScope().getLifecycleAuthority());
            if (!WorkspaceRuntimeResolver.matchesRecordedScope(resolved.scope(), request.getScope())
                    || !resolved.binding().getStorageId().equals(request.getStorageId())) {
                throw WorkspaceExecutionStore.unavailable();
            }
            return;
        }
        // A shared (Workspace-isolated) request has no owning Session: the
        // workspace/storage mount mapping itself must still be current.
        resolver.requireMountCurrent(request.getScope(), request.getStorageId());
    }

    @Override
    public CompletionStage<RuntimeObservation> reconcile(RuntimeProvisionRequest request,
            RuntimeProvisionSeed seed, RuntimeResourceHandle handle, RuntimeLease lastLease) {
        return delegate.reconcile(request, seed, handle, lastLease);
    }

    @Override
    public boolean supportsDrainedStop() {
        return delegate.supportsDrainedStop();
    }

    @Override
    public boolean supportsDrainedStopKind(String kind) {
        return delegate.supportsDrainedStopKind(kind);
    }

    @Override
    public boolean supportsDrainedStop(RuntimeBindingRecord binding) {
        return delegate.supportsDrainedStop(binding);
    }

    @Override
    public Long registeredLocalPid(String requestId, String handleJson) {
        return delegate.registeredLocalPid(requestId, handleJson);
    }

    @Override
    public void trimIdleWorker(RuntimeBindingRecord released) {
        delegate.trimIdleWorker(released);
    }

    @Override
    public CompletionStage<RuntimeDrainReceipt> recoverDrainReceipt(RuntimeBindingRecord binding) {
        if (bindings == null || !WorkspaceExecutionProfile.isSessionFilesRequest(binding.getRequest())
                || !executionStore.canStopExternalDrained(binding, bindings)) {
            return CompletableFuture.failedFuture(new RuntimeBrokerException(
                    409, "workspace_close_execution_unsettled", "Original Workspace holder remains.", false));
        }
        return delegate.recoverDrainReceipt(binding);
    }

    @Override
    public CompletionStage<RuntimeDrainReceipt> stopDrained(RuntimeBindingRecord binding) {
        boolean external = WorkspaceExecutionProfile
                .isExternalWorkspaceRequest(binding.getRequest());
        if (external ? bindings == null || !executionStore.canStopExternalDrained(binding, bindings)
                : binding.getRequest().isManagedContext() ? !executionStore.canStopDrained(binding)
                        : executionStore.hasHolder(binding)) {
            return CompletableFuture.failedFuture(new RuntimeBrokerException(
                    409, "workspace_close_execution_unsettled", "Original Workspace holder remains.", false));
        }
        return delegate.stopDrained(binding);
    }

    @Override
    public boolean supportsStartupRecovery(RuntimeResourceHandle handle) {
        return delegate.supportsStartupRecovery(handle);
    }

    @Override
    public CompletionStage<Boolean> isTerminated(RuntimeBindingRecord binding) {
        return delegate.isTerminated(binding);
    }

    @Override
    public CompletionStage<Boolean> isRunning(RuntimeBindingRecord binding) {
        return delegate.isRunning(binding);
    }

    @Override
    public CompletionStage<Void> recoverResources(RuntimeBindingRecord binding) {
        if (!binding.getRequest().isManagedContext()) {
            return delegate.recoverResources(binding);
        }
        executionStore.releaseLost(binding);
        return CompletableFuture.completedFuture(null);
    }

    @Override
    public CompletionStage<Void> confirm(RuntimeProvisionRequest request, RuntimeLease lease) {
        return delegate.confirm(request, lease);
    }

    @Override
    public boolean canRetryFailedConfirm(RuntimeLease lease) {
        return delegate.canRetryFailedConfirm(lease);
    }

    @Override
    public CompletionStage<Void> release(RuntimeProvisionRequest request, RuntimeLease lease) {
        return delegate.release(request, lease);
    }

    @Override
    public void forgetPlacement(RuntimeBindingRecord binding) {
        delegate.forgetPlacement(binding);
    }

    @Override
    public boolean isUsable(RuntimeLease lease) {
        return delegate.isUsable(lease);
    }

    @Override
    public void configureTracer(ManagedTracer tracer) {
        delegate.configureTracer(tracer);
    }

    @Override
    public void close() {
        delegate.close();
    }
}
