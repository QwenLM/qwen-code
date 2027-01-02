package com.alibaba.qwen.code.runtimebroker.routing;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;

import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;
import java.util.function.BiConsumer;
import java.util.function.Consumer;
import java.util.function.Function;

/** Dispatches saved provider identity without changing placement or lease identity. */
public final class RoutingRuntimeProvisioner implements RuntimeProvisioner {
    private final Map<String, RuntimeProvisioner> delegates;
    private final Function<RuntimeScope, String> kindSelector;
    private final BiConsumer<String, RuntimeLease> leaseRegistrar;
    private final Consumer<RuntimeLease> leaseReleaser;
    private final ConcurrentMap<List<Object>, String> issued = new ConcurrentHashMap<>();

    public RoutingRuntimeProvisioner(Map<String, RuntimeProvisioner> delegates,
            Function<RuntimeScope, String> kindSelector) {
        this(delegates, kindSelector, (kind, lease) -> {});
    }

    public RoutingRuntimeProvisioner(Map<String, RuntimeProvisioner> delegates,
            Function<RuntimeScope, String> kindSelector, BiConsumer<String, RuntimeLease> leaseRegistrar) {
        this(delegates, kindSelector, leaseRegistrar, lease -> {});
    }

    public RoutingRuntimeProvisioner(Map<String, RuntimeProvisioner> delegates,
            Function<RuntimeScope, String> kindSelector, BiConsumer<String, RuntimeLease> leaseRegistrar,
            Consumer<RuntimeLease> leaseReleaser) {
        this.delegates = Map.copyOf(delegates);
        this.kindSelector = Objects.requireNonNull(kindSelector, "kindSelector");
        this.leaseRegistrar = Objects.requireNonNull(leaseRegistrar, "leaseRegistrar");
        this.leaseReleaser = Objects.requireNonNull(leaseReleaser, "leaseReleaser");
        if (delegates.isEmpty() || delegates.entrySet().stream()
                .anyMatch(entry -> !entry.getValue().supportsKind(entry.getKey()))) {
            throw new IllegalArgumentException("Each routed provider must own its exact kind");
        }
    }

    @Override
    public String kind() {
        return "routing";
    }

    @Override
    public boolean supportsKind(String kind) {
        return delegates.containsKey(kind) && delegates.get(kind).supportsKind(kind);
    }

    @Override
    public RuntimeProvisionRequest createRequest(RuntimeScope scope, String isolationKey) {
        String selected = kindSelector.apply(scope);
        RuntimeProvisionRequest request = provider(selected).createRequest(scope, isolationKey);
        if (!selected.equals(request.getProvisionerKind())) {
            throw conflict();
        }
        return request;
    }

    @Override
    public void reserveResource(RuntimeBindingRecord binding) {
        provider(binding.getRequest()).reserveResource(binding);
    }

    @Override
    public RuntimeProvisioner drainProvisioner(RuntimeBindingRecord binding) {
        var request = binding.getRequest();
        return supportsKind(request.getProvisionerKind()) && provider(request).drainProvisioner(binding) != null ? this : null;
    }

    @Override
    public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
        return provider(request).provision(request).thenApply(lease -> remember(request, lease));
    }

    @Override
    public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        return provider(request).provision(request, seed).thenApply(lease -> remember(request, lease));
    }

    @Override
    public CompletionStage<ProvisionedRuntime> provisionAttested(
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        return provider(request).provisionAttested(request, seed).thenApply(provisioned ->
                provisioned == null ? null
                        : new ProvisionedRuntime(remember(request, provisioned.lease()),
                                provisioned.attestation()));
    }

    @Override
    public CompletionStage<RuntimeResourceHandle> ensureResource(RuntimeProvisionRequest request,
            RuntimeProvisionSeed seed, RuntimeResourceHandle knownHandle) {
        requireHandleKind(request, knownHandle);
        return provider(request).ensureResource(request, seed, knownHandle).thenApply(handle -> {
            requireHandleKind(request, handle);
            return handle;
        });
    }

    @Override
    public CompletionStage<RuntimeObservation> reconcile(RuntimeProvisionRequest request,
            RuntimeProvisionSeed seed, RuntimeResourceHandle handle, RuntimeLease lastLease) {
        requireHandleKind(request, handle);
        return provider(request).reconcile(request, seed, handle, lastLease).thenApply(observation -> {
            if (observation != null && observation.getOutcome() == RuntimeObservation.Outcome.READY) {
                remember(request, new RuntimeLease(observation.getRuntimeInstanceId(), observation.getEndpoint(),
                        seed.getToken(), observation.getLeaseId(), observation.getEpoch()));
            }
            return observation;
        });
    }

    @Override
    public boolean supportsStartupRecovery(RuntimeResourceHandle handle) {
        return handle != null && supportsKind(handle.getKind())
                && provider(handle.getKind()).supportsStartupRecovery(handle);
    }

    @Override
    public boolean supportsDrainedStop() {
        return delegates.values().stream().allMatch(RuntimeProvisioner::supportsDrainedStop);
    }

    @Override
    public boolean supportsDrainedStopKind(String kind) {
        return kind != null && supportsKind(kind) && provider(kind).supportsDrainedStopKind(kind);
    }

    @Override
    public boolean supportsDrainedStop(RuntimeBindingRecord binding) {
        return binding != null && supportsKind(binding.getRequest().getProvisionerKind())
                && provider(binding.getRequest()).supportsDrainedStop(binding);
    }

    @Override
    public Long registeredLocalPid(String requestId, String handleJson) {
        var local = delegates.get(RuntimeProviderKinds.LOCAL_PROCESS);
        return local == null ? null : local.registeredLocalPid(requestId, handleJson);
    }

    @Override
    public void trimIdleWorker(RuntimeBindingRecord released) {
        provider(released.getRequest()).trimIdleWorker(released);
    }

    @Override
    public CompletionStage<RuntimeDrainReceipt> recoverDrainReceipt(RuntimeBindingRecord binding) {
        return provider(binding.getRequest()).recoverDrainReceipt(binding);
    }

    @Override
    public CompletionStage<RuntimeDrainReceipt> stopDrained(RuntimeBindingRecord binding) {
        return provider(binding.getRequest()).stopDrained(binding).thenApply(receipt -> {
            if (receipt != null && receipt.matches(binding) && binding.getLease() != null) {
                issued.remove(leaseKey(binding.getLease()), binding.getRequest().getProvisionerKind());
                leaseReleaser.accept(binding.getLease());
            }
            return receipt;
        });
    }

    @Override
    public CompletionStage<Boolean> isTerminated(RuntimeBindingRecord binding) {
        return provider(binding.getRequest()).isTerminated(binding);
    }

    @Override
    public CompletionStage<Boolean> isRunning(RuntimeBindingRecord binding) {
        return provider(binding.getRequest()).isRunning(binding);
    }

    @Override
    public CompletionStage<Void> recoverResources(RuntimeBindingRecord binding) {
        return provider(binding.getRequest()).recoverResources(binding);
    }

    @Override
    public CompletionStage<Void> confirm(RuntimeProvisionRequest request, RuntimeLease lease) {
        return provider(request).confirm(request, lease).thenRun(() -> remember(request, lease));
    }

    @Override
    public boolean canRetryFailedConfirm(RuntimeLease lease) {
        String kind = issued.get(leaseKey(lease));
        return kind != null && provider(kind).canRetryFailedConfirm(lease);
    }

    @Override
    public boolean isUsable(RuntimeLease lease) {
        String kind = issued.get(leaseKey(lease));
        return kind != null && provider(kind).isUsable(lease);
    }

    @Override
    public CompletionStage<Void> release(RuntimeProvisionRequest request, RuntimeLease lease) {
        RuntimeProvisioner delegate = provider(request);
        return delegate.release(request, lease).thenRun(() -> {
            if (!delegate.isUsable(lease)) {
                issued.remove(leaseKey(lease), request.getProvisionerKind());
                leaseReleaser.accept(lease);
            }
        });
    }

    @Override
    public void forgetPlacement(RuntimeBindingRecord binding) {
        if (binding == null || binding.isActive()) {
            return;
        }
        String kind = binding.getRequest().getProvisionerKind();
        if (!supportsKind(kind)) {
            return;
        }
        RuntimeProvisioner delegate = provider(kind);
        delegate.forgetPlacement(binding);
        RuntimeLease lease = binding.getLease();
        if (lease != null && !delegate.isUsable(lease)) {
            issued.remove(leaseKey(lease), kind);
            leaseReleaser.accept(lease);
        }
    }

    @Override
    public void configureTracer(ManagedTracer tracer) {
        for (RuntimeProvisioner delegate : new LinkedHashSet<>(delegates.values())) {
            delegate.configureTracer(tracer);
        }
    }

    @Override
    public void close() {
        for (RuntimeProvisioner delegate : new LinkedHashSet<>(delegates.values())) {
            delegate.close();
        }
        issued.clear();
    }

    private RuntimeLease remember(RuntimeProvisionRequest request, RuntimeLease lease) {
        String previous = issued.putIfAbsent(leaseKey(lease), request.getProvisionerKind());
        if (previous != null && !previous.equals(request.getProvisionerKind())) {
            throw conflict();
        }
        leaseRegistrar.accept(request.getProvisionerKind(), lease);
        return lease;
    }

    private RuntimeProvisioner provider(RuntimeProvisionRequest request) {
        return provider(request.getProvisionerKind());
    }

    private RuntimeProvisioner provider(String kind) {
        RuntimeProvisioner delegate = kind == null ? null : delegates.get(kind);
        if (delegate == null || !delegate.supportsKind(kind)) {
            throw conflict();
        }
        return delegate;
    }

    private static void requireHandleKind(RuntimeProvisionRequest request, RuntimeResourceHandle handle) {
        if (handle != null && !request.getProvisionerKind().equals(handle.getKind())) {
            throw conflict();
        }
    }

    private static List<Object> leaseKey(RuntimeLease lease) {
        return List.of(lease.getRuntimeInstanceId(), lease.getEndpoint(), lease.getToken(),
                lease.getLeaseId(), lease.getEpoch());
    }

    private static RuntimeBrokerException conflict() {
        return new RuntimeBrokerException(409, "runtime_broker_resource_conflict",
                "Saved Runtime provider identity is unavailable or conflicts.", false);
    }
}
