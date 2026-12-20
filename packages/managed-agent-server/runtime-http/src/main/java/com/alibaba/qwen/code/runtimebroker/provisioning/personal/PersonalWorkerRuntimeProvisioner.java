package com.alibaba.qwen.code.runtimebroker.provisioning.personal;

import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.RelayResponse;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerNode;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.PersonalWorkerHttpAdapter;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.spi.PersonalWorkerRelayPort;
import com.alibaba.qwen.code.runtimebroker.spi.PersonalWorkerRelayPort.PersonalWorkerStorage;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.net.URI;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * {@link RuntimeProvisioner} that places and observes {@code managed-context/1}
 * workers on a user's Personal NAT Worker device through outbound relay calls.
 */
public final class PersonalWorkerRuntimeProvisioner implements RuntimeProvisioner {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final TypeReference<Map<String, Object>> MAP_TYPE = new TypeReference<>() {};
    private static final Duration CONTROL_TIMEOUT = Duration.ofSeconds(30);

    private final PersonalWorkerRelayPort relay;
    private final RuntimeTransport transport;
    private final PersonalWorkerHttpAdapter httpAdapter;
    private final ExecutorService executor = Executors.newVirtualThreadPerTaskExecutor();
    private final java.util.concurrent.ConcurrentHashMap<String, String> incarnations =
            new java.util.concurrent.ConcurrentHashMap<>();

    public PersonalWorkerRuntimeProvisioner(
            PersonalWorkerRelayPort relay,
            RuntimeTransport transport,
            PersonalWorkerHttpAdapter httpAdapter) {
        this.relay = Objects.requireNonNull(relay, "relay");
        this.transport = Objects.requireNonNull(transport, "transport");
        this.httpAdapter = httpAdapter;
    }

    @Override
    public String kind() {
        return RuntimeProviderKinds.PERSONAL_WORKER;
    }

    @Override
    public boolean requiresIdleBeforeLostRecovery() {
        return true;
    }

    @Override
    public boolean replacesInvalidatedBinding() {
        return true;
    }

    @Override
    public boolean canRetryFailedConfirm(RuntimeLease lease) {
        return true;
    }

    @Override
    public CompletionStage<Void> confirm(RuntimeProvisionRequest request, RuntimeLease lease) {
        return CompletableFuture.supplyAsync(
                () -> {
                    RuntimeScope scope = request.getScope();
                    PersonalWorkerStorage storage =
                            relay.findStorage(
                                    scope.getTenantId(),
                                    scope.getWorkspaceId(),
                                    request.getStorageId());
                    if (storage == null) {
                        throw new RuntimeBrokerException(
                                409,
                                "managed_runtime_identity_conflict",
                                "Personal worker storage is no longer registered.",
                                false);
                    }
                    WorkerNode node = relay.findNode(scope.getTenantId(), storage.nodeId());
                    if (node == null || !node.active()) {
                        throw new RuntimeBrokerException(
                                409,
                                "managed_runtime_identity_conflict",
                                "Personal worker device is not active.",
                                false);
                    }
                    if (!node.online()) {
                        throw new RuntimeBrokerException(
                                503,
                                "personal_worker_unreachable",
                                "Personal worker device is offline; retry runtime confirmation.",
                                true);
                    }
                    RelayResponse reply;
                    try {
                        reply =
                                relay.send(
                                        scope.getTenantId(),
                                        node.nodeId(),
                                        null,
                                        0L,
                                        PersonalWorkerModels.KIND_OBSERVE,
                                        "POST",
                                        "/observe",
                                        Map.of("content-type", "application/json"),
                                        encodeJson(
                                                Map.of(
                                                        "runtimeInstanceId",
                                                        lease.getRuntimeInstanceId(),
                                                        "runtimeIncarnation",
                                                        incarnations.getOrDefault(
                                                                lease.getRuntimeInstanceId(),
                                                                ""))),
                                        CONTROL_TIMEOUT);
                    } catch (RuntimeException unreachable) {
                        throw new RuntimeBrokerException(
                                503,
                                "personal_worker_unreachable",
                                "Personal worker did not answer runtime confirmation; retry.",
                                true,
                                unreachable);
                    }
                    if (reply == null || !reply.ok()) {
                        throw new RuntimeBrokerException(
                                503,
                                "personal_worker_unreachable",
                                "Personal worker runtime confirmation failed; retry.",
                                true);
                    }
                    Map<String, Object> observed;
                    try {
                        observed = decodeJson(reply.body());
                    } catch (RuntimeBrokerException invalid) {
                        throw new RuntimeBrokerException(
                                503,
                                "personal_worker_unreachable",
                                "Personal worker runtime confirmation was unreadable; retry.",
                                true,
                                invalid);
                    }
                    String state = String.valueOf(observed.getOrDefault("state", "unknown"));
                    boolean sameRuntime =
                            lease.getRuntimeInstanceId().equals(observed.get("runtimeInstanceId"));
                    if ("alive".equals(state) && sameRuntime) {
                        Object incarnation = observed.get("runtimeIncarnation");
                        String expected = incarnations.get(lease.getRuntimeInstanceId());
                        if (expected != null
                                && incarnation instanceof String got
                                && !expected.equals(got)) {
                            throw new RuntimeBrokerException(
                                    409,
                                    "managed_runtime_identity_conflict",
                                    "Personal worker runtime incarnation changed.",
                                    false);
                        }
                        if (expected == null
                                && incarnation instanceof String got
                                && !got.isBlank()) {
                            incarnations.put(lease.getRuntimeInstanceId(), got);
                        }
                        return null;
                    }
                    if ("absent".equals(state) && sameRuntime) {
                        throw new RuntimeBrokerException(
                                409,
                                "managed_runtime_identity_conflict",
                                "Personal worker runtime is no longer present on the device.",
                                false);
                    }
                    throw new RuntimeBrokerException(
                            503,
                            "personal_worker_unreachable",
                            "Personal worker runtime confirmation was inconclusive; retry.",
                            true);
                },
                executor);
    }

    @Override
    public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
        return CompletableFuture.failedFuture(
                new UnsupportedOperationException("Personal worker provisioning requires a persisted seed"));
    }

    @Override
    public CompletionStage<RuntimeLease> provision(
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        return ensureResource(request, seed, null)
                .thenCompose(
                        handle ->
                                CompletableFuture.supplyAsync(
                                        () -> launchOnPersonalWorker(request, seed, handle),
                                        executor));
    }

    @Override
    public CompletionStage<RuntimeResourceHandle> ensureResource(
            RuntimeProvisionRequest request,
            RuntimeProvisionSeed seed,
            RuntimeResourceHandle knownHandle) {
        if (knownHandle != null) {
            if (!kind().equals(knownHandle.getKind())) {
                return CompletableFuture.failedFuture(
                        new RuntimeBrokerException(
                                409,
                                "runtime_broker_resource_conflict",
                                "Personal worker handle kind mismatch.",
                                false));
            }
            return CompletableFuture.completedFuture(knownHandle);
        }
        RuntimeScope scope = request.getScope();
        PersonalWorkerStorage storage =
                relay.findStorage(scope.getTenantId(), scope.getWorkspaceId(), request.getStorageId());
        if (storage == null) {
            return CompletableFuture.failedFuture(
                    new RuntimeBrokerException(
                            404,
                            "personal_worker_storage_not_found",
                            "Personal worker Workspace storage was not found.",
                            false));
        }
        Map<String, Object> metadata = new LinkedHashMap<>();
        metadata.put("tenantId", storage.tenantId());
        metadata.put("nodeId", storage.nodeId());
        metadata.put("actorId", storage.actorId());
        metadata.put("canonicalRoot", storage.canonicalRoot());
        metadata.put("runtimeInstanceId", seed.getProvisionalRuntimeId());
        return CompletableFuture.completedFuture(new RuntimeResourceHandle(kind(), 1, metadata));
    }

    @Override
    public boolean supportsStartupRecovery(RuntimeResourceHandle handle) {
        return handle != null && kind().equals(handle.getKind());
    }

    @Override
    public CompletionStage<RuntimeObservation> reconcile(
            RuntimeProvisionRequest request,
            RuntimeProvisionSeed seed,
            RuntimeResourceHandle handle,
            RuntimeLease lastLease) {
        return CompletableFuture.supplyAsync(
                () -> {
                    String nodeId = handleString(handle, "nodeId");
                    String tenantId = request.getScope().getTenantId();
                    if (nodeId == null) {
                        return RuntimeObservation.unknown(handle);
                    }
                    WorkerNode node = relay.findNode(tenantId, nodeId);
                    if (node == null || !node.active() || !node.online()) {
                        return RuntimeObservation.unknown(handle);
                    }
                    URI origin = PersonalWorkerHttpAdapter.syntheticOrigin(seed.getProvisionalRuntimeId());
                    Map<String, Object> payload =
                            Map.of(
                                    "runtimeInstanceId", seed.getProvisionalRuntimeId(),
                                    "runtimeIncarnation", seed.getGatewayIncarnation());
                    RelayResponse reply;
                    try {
                        reply =
                                relay.send(
                                        tenantId,
                                        nodeId,
                                        null,
                                        0L,
                                        PersonalWorkerModels.KIND_OBSERVE,
                                        "POST",
                                        "/observe",
                                        Map.of("content-type", "application/json"),
                                        encodeJson(payload),
                                        CONTROL_TIMEOUT);
                    } catch (RuntimeException unreachable) {
                        return RuntimeObservation.unknown(handle);
                    }
                    if (reply == null || !reply.ok()) {
                        return RuntimeObservation.unknown(handle);
                    }
                    Map<String, Object> observed;
                    try {
                        observed = decodeJson(reply.body());
                    } catch (RuntimeBrokerException invalid) {
                        return RuntimeObservation.unknown(handle);
                    }
                    if (!seed.getProvisionalRuntimeId().equals(observed.get("runtimeInstanceId"))) {
                        return RuntimeObservation.unknown(handle);
                    }
                    String status = String.valueOf(observed.getOrDefault("state", "unknown"));
                    if ("absent".equals(status)) {
                        unregisterRoute(origin);
                        incarnations.remove(seed.getProvisionalRuntimeId());
                        Instant observedAt = Instant.now();
                        String rawDomain = "personal-worker:" + tenantId + ":" + nodeId;
                        String hostDomain =
                                rawDomain.length() > 128 ? rawDomain.substring(0, 128) : rawDomain;
                        String source = "personal_worker_observe_absent";
                        RuntimeRecoveryEvidence lossEvidence =
                                new RuntimeRecoveryEvidence(
                                        "pw-obs-loss-" + java.util.UUID.randomUUID(),
                                        RuntimeRecoveryEvidence.Fact.JOURNAL_LOST,
                                        source,
                                        observedAt,
                                        hostDomain,
                                        seed.getProvisionRequestId(),
                                        seed.getProvisionalRuntimeId(),
                                        seed.getGatewayIncarnation(),
                                        seed.getLeaseId(),
                                        seed.getEpoch(),
                                        handle);
                        RuntimeRecoveryEvidence stopEvidence =
                                new RuntimeRecoveryEvidence(
                                        "pw-obs-stop-" + java.util.UUID.randomUUID(),
                                        RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED,
                                        source,
                                        observedAt,
                                        hostDomain,
                                        seed.getProvisionRequestId(),
                                        seed.getProvisionalRuntimeId(),
                                        seed.getGatewayIncarnation(),
                                        seed.getLeaseId(),
                                        seed.getEpoch(),
                                        handle);
                        return RuntimeObservation.notFound(lossEvidence, stopEvidence);
                    }
                    if (!"alive".equals(status)) {
                        return RuntimeObservation.unknown(handle);
                    }
                    Object observedIncarnation = observed.get("runtimeIncarnation");
                    if (observedIncarnation instanceof String observedValue
                            && !observedValue.isBlank()
                            && !seed.getGatewayIncarnation().equals(observedValue)) {
                        return RuntimeObservation.unknown(handle);
                    }
                    registerRoute(tenantId, nodeId, null, 0L, seed.getProvisionalRuntimeId(), origin);
                    incarnations.put(seed.getProvisionalRuntimeId(), seed.getGatewayIncarnation());
                    RuntimeLease lease =
                            new RuntimeLease(
                                    seed.getProvisionalRuntimeId(),
                                    origin,
                                    seed.getToken(),
                                    seed.getLeaseId(),
                                    seed.getEpoch());
                    try {
                        RuntimeAttestation attested =
                                transport
                                        .attest(lease, request, seed)
                                        .toCompletableFuture()
                                        .join();
                        return RuntimeObservation.ready(
                                handle,
                                lease.getEndpoint(),
                                attested.getRuntimeInstanceId(),
                                attested.getLeaseId(),
                                attested.getEpoch());
                    } catch (RuntimeException error) {
                        return RuntimeObservation.unknown(handle);
                    }
                },
                executor);
    }

    @Override
    public CompletionStage<Void> recoverResources(RuntimeBindingRecord binding) {
        if (binding != null && binding.getProvisionSeed() != null) {
            incarnations.remove(binding.getProvisionSeed().getProvisionalRuntimeId());
        }
        if (binding != null && binding.getLease() != null) {
            unregisterRoute(binding.getLease().getEndpoint());
        }
        return CompletableFuture.completedFuture(null);
    }

    @Override
    public boolean supportsDrainedStop() {
        return true;
    }

    @Override
    public CompletionStage<RuntimeDrainReceipt> stopDrained(RuntimeBindingRecord binding) {
        return CompletableFuture.supplyAsync(
                () -> {
                    RuntimeResourceHandle handle = binding.getResourceHandle();
                    String nodeId = handleString(handle, "nodeId");
                    String tenantId = binding.getRequest().getScope().getTenantId();
                    if (nodeId == null) {
                        throw new RuntimeBrokerException(
                                409,
                                "workspace_close_identity_unverified",
                                "Personal worker handle lacks node identity.",
                                false);
                    }
                    String runtimeInstanceId = binding.getProvisionSeed().getProvisionalRuntimeId();
                    Map<String, Object> payload =
                            Map.of(
                                    "runtimeInstanceId", runtimeInstanceId,
                                    "runtimeIncarnation",
                                            binding.getProvisionSeed().getGatewayIncarnation());
                    RelayResponse reply =
                            relay.send(
                                    tenantId,
                                    nodeId,
                                    binding.getBindingId(),
                                    binding.getGeneration(),
                                    PersonalWorkerModels.KIND_OBSERVE,
                                    "POST",
                                    "/stop",
                                    Map.of("content-type", "application/json"),
                                    encodeJson(payload),
                                    CONTROL_TIMEOUT);
                    if (!reply.ok()) {
                        throw new RuntimeBrokerException(
                                503,
                                "personal_worker_stop_failed",
                                "Personal worker did not confirm clean stop.",
                                true);
                    }
                    unregisterRoute(PersonalWorkerHttpAdapter.syntheticOrigin(runtimeInstanceId));
                    return new RuntimeDrainReceipt(
                            binding.getBindingId(),
                            binding.getGeneration(),
                            binding.getProvisionSeed().getProvisionRequestId(),
                            handle,
                            Instant.now());
                },
                executor);
    }

    @Override
    public CompletionStage<Void> release(RuntimeProvisionRequest request, RuntimeLease lease) {
        if (lease != null) {
            incarnations.remove(lease.getRuntimeInstanceId());
            unregisterRoute(lease.getEndpoint());
        }
        return CompletableFuture.completedFuture(null);
    }

    @Override
    public void close() {
        executor.shutdownNow();
    }

    private RuntimeLease launchOnPersonalWorker(
            RuntimeProvisionRequest request,
            RuntimeProvisionSeed seed,
            RuntimeResourceHandle handle) {
        String tenantId = request.getScope().getTenantId();
        String nodeId = handleString(handle, "nodeId");
        String canonicalRoot = handleString(handle, "canonicalRoot");
        if (nodeId == null || canonicalRoot == null) {
            throw new RuntimeBrokerException(
                    409,
                    "personal_worker_handle_invalid",
                    "Personal worker handle is missing node or root metadata.",
                    false);
        }
        ManagedContextProtocol.Boot boot = ManagedContextProtocol.boot(request, seed, null, null);
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("canonicalRoot", canonicalRoot);
        payload.put("boot", boot.toWire());
        RelayResponse reply =
                relay.send(
                        tenantId,
                        nodeId,
                        null,
                        0L,
                        PersonalWorkerModels.KIND_PROVISION,
                        "POST",
                        "/provision",
                        Map.of("content-type", "application/json"),
                        encodeJson(payload),
                        CONTROL_TIMEOUT);
        if (!reply.ok()) {
            throw new RuntimeBrokerException(
                    reply.status() >= 400 ? reply.status() : 503,
                    reply.errorCode() != null ? reply.errorCode() : "personal_worker_provision_failed",
                    "Personal worker failed to start local runtime worker.",
                    reply.status() >= 500);
        }
        Map<String, Object> ready = decodeJson(reply.body());
        if (!seed.getProvisionalRuntimeId().equals(ready.get("runtimeInstanceId"))
                || !seed.getGatewayIncarnation().equals(ready.get("runtimeIncarnation"))
                || !seed.getLeaseId().equals(ready.get("leaseId"))) {
            throw new RuntimeBrokerException(
                    502,
                    "personal_worker_attestation_mismatch",
                    "Personal worker ready envelope did not match the provisioned seed.",
                    false);
        }
        URI origin = PersonalWorkerHttpAdapter.syntheticOrigin(seed.getProvisionalRuntimeId());
        registerRoute(tenantId, nodeId, null, 0L, seed.getProvisionalRuntimeId(), origin);
        incarnations.put(seed.getProvisionalRuntimeId(), seed.getGatewayIncarnation());
        return new RuntimeLease(
                seed.getProvisionalRuntimeId(),
                origin,
                seed.getToken(),
                seed.getLeaseId(),
                seed.getEpoch());
    }

    private void registerRoute(
            String tenantId,
            String nodeId,
            String bindingId,
            long generation,
            String runtimeInstanceId,
            URI origin) {
        if (httpAdapter != null) {
            httpAdapter.registerRoute(
                    origin,
                    new PersonalWorkerHttpAdapter.Route(
                            tenantId, nodeId, bindingId, generation, runtimeInstanceId));
        }
    }

    private void unregisterRoute(URI origin) {
        if (httpAdapter != null) {
            httpAdapter.unregisterRoute(origin);
        }
    }

    private static String handleString(RuntimeResourceHandle handle, String key) {
        if (handle == null || handle.getValue() == null) {
            return null;
        }
        Object raw = handle.getValue().get(key);
        return raw instanceof String s && !s.isBlank() ? s : null;
    }

    private static String encodeJson(Map<String, Object> value) {
        try {
            return JSON.writeValueAsString(value);
        } catch (Exception error) {
            throw new IllegalStateException("Failed to serialize personal worker control payload", error);
        }
    }

    private static Map<String, Object> decodeJson(String raw) {
        if (raw == null || raw.isBlank()) {
            return Map.of();
        }
        try {
            return JSON.readValue(raw, MAP_TYPE);
        } catch (Exception error) {
            throw new RuntimeBrokerException(
                    502,
                    "personal_worker_invalid_response",
                    "Personal worker returned invalid JSON.",
                    false);
        }
    }
}
