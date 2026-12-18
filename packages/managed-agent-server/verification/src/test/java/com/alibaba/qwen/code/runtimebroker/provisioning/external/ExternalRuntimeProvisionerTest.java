package com.alibaba.qwen.code.runtimebroker.provisioning.external;

import com.alibaba.qwen.code.managedagent.config.SpanRecorder;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.routing.RoutingRuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalRuntimeClient;
import com.sun.net.httpserver.HttpServer;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;

import java.net.InetSocketAddress;
import java.net.URI;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class ExternalRuntimeProvisionerTest {
    @Test
    void restoresOriginalHandleWithoutProvisioningOrStoppingWorker() {
        var api = new Provider();
        var seed = RuntimeProvisionSeed.create("binding", 1);
        RuntimeResourceHandle handle;
        RuntimeProvisionRequest request;
        RuntimeLease lease;
        try (var first = provisioner(api)) {
            request = request(first);
            handle = join(first.ensureResource(request, seed, null));
            assertEquals(Map.of("requestId", seed.getProvisionRequestId()), handle.getValue().get("provider"));
            assertEquals(0, api.provisions);
            assertEquals(0, api.observations);
            lease = join(first.provision(request, seed));
            assertEquals(seed.getToken(), lease.getToken());
            assertFalse(handle.toJson().contains(seed.getToken()));
            var boot = (Map<?, ?>) api.provisionRequest.get("boot");
            assertEquals(seed.getToken(), boot.get("token"));
            assertEquals(seed.getLeaseId(), boot.get("leaseId"));
            assertEquals(seed.getGatewayIncarnation(), boot.get("runtimeIncarnation"));
            assertEquals("/workspace", boot.get("workspaceCwd"));
            var scope = (Map<?, ?>) api.provisionRequest.get("scope");
            assertEquals("tenant", scope.get("tenantId"));
            assertEquals("workspace", scope.get("workspaceId"));
            assertEquals("1", scope.get("workspaceGeneration"));
            assertEquals("/workspace", scope.get("workspaceCwd"));
            assertEquals("session", scope.get("isolationClass"));
            assertEquals("harness", scope.get("isolationKey"));
            assertTrue(ExternalRuntimeProvisioner.WORKER_VERSION.matches("\\d+\\.\\d+\\.\\d+(-[0-9A-Za-z.-]+)?"));
            assertEquals(ExternalRuntimeProvisioner.WORKER_VERSION, api.provisionRequest.get("workerVersion"));
        }
        try (var restored = provisioner(api)) {
            var observed = join(restored.reconcile(request, seed, handle, lease));
            assertEquals(RuntimeObservation.Outcome.READY, observed.getOutcome());
            assertEquals(handle, observed.getHandle());
            assertEquals(lease.getEndpoint(), observed.getEndpoint());
            join(restored.release(request, lease));
            assertTrue(restored.isUsable(lease));
        }
        assertEquals(1, api.provisions);
        assertEquals(seed.getProvisionRequestId(), api.observeRequest.get("provisionRequestId"));
        assertEquals(api.provisionRequest.get("identity"), api.observeRequest.get("identity"));
        assertEquals(api.provisionRequest.get("handle"), api.observeRequest.get("handle"));
    }

    @Test
    void refusesReplacementHandleAndScopeDrift() {
        var api = new Provider();
        var seed = RuntimeProvisionSeed.create("binding", 1);
        try (var provider = provisioner(api)) {
            var request = request(provider);
            var handle = join(provider.ensureResource(request, seed, null));
            api.handle = Map.of("requestId", "replacement");
            assertEquals(handle, join(provider.ensureResource(request, seed, handle)));
            var mismatch = (RuntimeBrokerException) assertThrows(CompletionException.class,
                    () -> join(provider.provision(request, seed))).getCause();
            assertEquals(409, mismatch.getStatusCode());
            assertEquals("runtime_broker_resource_conflict", mismatch.getCode());
            assertFalse(mismatch.isRetryable());
            api.handle = null;
            var forgotten = (RuntimeBrokerException) assertThrows(CompletionException.class,
                    () -> join(provider.provision(request, seed))).getCause();
            assertEquals(409, forgotten.getStatusCode());
            assertEquals("runtime_broker_resource_conflict", forgotten.getCode());
            assertFalse(forgotten.isRetryable());
            assertEquals(1, api.provisions);
            var otherScope = provider.createRequest(new RuntimeScope("other-tenant", "workspace", "1", "/workspace",
                    "sha256:" + "a".repeat(64), "session"), "harness");
            assertEquals(RuntimeObservation.Outcome.CONFLICT,
                    join(provider.reconcile(otherScope, seed, handle, null)).getOutcome());
            assertEquals(0, api.observations);
        }
    }

    @Test
    void timeoutIsUnknownAndGoneCannotCreateAReplacement() {
        var api = new Provider();
        var seed = RuntimeProvisionSeed.create("binding", 1);
        try (var provider = provisioner(api)) {
            var request = request(provider);
            var handle = join(provider.ensureResource(request, seed, null));
            var lease = join(provider.provision(request, seed));
            api.failure = new RuntimeBrokerException(503, "offline", "offline", true);
            assertEquals(RuntimeObservation.Outcome.UNKNOWN,
                    join(provider.reconcile(request, seed, handle, lease)).getOutcome());
            assertTrue(provider.isUsable(lease));
            assertTrue(provider.canRetryFailedConfirm(lease));
            api.failure = null;
            assertEquals(RuntimeObservation.Outcome.READY,
                    join(provider.reconcile(request, seed, handle, lease)).getOutcome());
            api.state = "GONE";
            assertEquals(RuntimeObservation.Outcome.CONFLICT,
                    join(provider.reconcile(request, seed, handle, lease)).getOutcome());
            assertFalse(provider.isUsable(lease));
            assertFalse(provider.canRetryFailedConfirm(lease));
            assertEquals(1, api.provisions);
        }
    }

    @Test
    void missingOperationObservationDoesNotAllocate() {
        var api = new Provider();
        api.state = "UNKNOWN";
        var seed = RuntimeProvisionSeed.create("binding", 1);
        try (var provider = provisioner(api)) {
            var request = request(provider);
            var handle = join(provider.ensureResource(request, seed, null));
            var observed = join(provider.reconcile(request, seed, handle, null));
            assertEquals(RuntimeObservation.Outcome.UNKNOWN, observed.getOutcome());
            assertNull(observed.getEndpoint());
            assertEquals(0, api.provisions);
            assertEquals(1, api.observations);
        }
    }

    @Test
    void disagreeingLeaseEndpointConflictsBeforeAnyProviderReattach() {
        var api = new Provider();
        var seed = RuntimeProvisionSeed.create("binding", 1);
        try (var provider = new ExternalRuntimeProvisioner(api, "provider-a", Duration.ofSeconds(1)) {
            @Override
            protected boolean supportsReattach(RuntimeProvisionRequest request) {
                return true;
            }
        }) {
            var request = request(provider);
            var handle = join(provider.ensureResource(request, seed, null));
            var lease = join(provider.provision(request, seed));
            // Same identity, different endpoint: the evidence guard must
            // refuse before reattach mutates the provider at the endpoint
            // the client just declared invalid.
            var forged = new RuntimeLease(lease.getRuntimeInstanceId(), URI.create("https://other.example/"),
                    lease.getToken(), lease.getLeaseId(), lease.getEpoch());
            api.state = "UNKNOWN";
            var observed = join(provider.reconcile(request, seed, handle, forged));
            assertEquals(RuntimeObservation.Outcome.CONFLICT, observed.getOutcome());
            assertEquals(0, api.reattaches);
            assertEquals(1, api.provisions);
        }
    }

    @Test
    void shutdownDuringReconcileAnswersUnknownInsteadOfConflict() {
        var api = new Provider();
        var provider = provisioner(api);
        var seed = RuntimeProvisionSeed.create("binding", 1);
        var request = request(provider);
        var handle = join(provider.ensureResource(request, seed, null));
        api.closing = provider::close;
        assertEquals(RuntimeObservation.Outcome.UNKNOWN,
                join(provider.reconcile(request, seed, handle, null)).getOutcome());
    }

    @Test
    void shutdownDuringProvisionPollFailsRetryable() {
        var api = new Provider();
        var provider = provisioner(api);
        var seed = RuntimeProvisionSeed.create("binding", 1);
        var request = request(provider);
        join(provider.ensureResource(request, seed, null));
        api.closing = provider::close;
        var failure = (RuntimeBrokerException) assertThrows(CompletionException.class,
                () -> join(provider.provision(request, seed))).getCause();
        assertEquals("runtime_external_unavailable", failure.getCode());
        assertTrue(failure.isRetryable());
    }

    @Test
    void shutdownMakesTerminalOriginalValidationRetryableInsteadOfPermanent() {
        var api = new Provider();
        var provider = provisioner(api);
        var seed = RuntimeProvisionSeed.create("binding", 1);
        var request = request(provider);
        var binding = new RuntimeBindingRecord("binding", request, seed, 1,
                RuntimeBindingRecord.State.LOST, null, null, 0, false, null,
                null, 0, 1, null, null, Instant.now());
        provider.close();
        var failure = assertThrows(RuntimeBrokerException.class,
                () -> provider.validateTerminalOriginal(binding));
        assertEquals("runtime_external_unavailable", failure.getCode());
        assertTrue(failure.isRetryable());
    }

    @Test
    void permanentProvisionFailureFreesThePlacement() {
        var api = new Provider();
        api.provisionFailure = new RuntimeBrokerException(404, "runtime_external_provider_failed",
                "Provider path is missing.", false);
        var seed = RuntimeProvisionSeed.create("binding", 1);
        try (var provider = provisioner(api)) {
            var request = request(provider);
            join(provider.ensureResource(request, seed, null));
            assertThrows(CompletionException.class, () -> join(provider.provision(request, seed)));
            assertThrows(CompletionException.class, () -> join(provider.provision(request, seed)));
            assertEquals(1, api.provisions);
        }
    }

    @Test
    void providerFailureSurfacesWithItsOwnCodeStatusAndRetryableFlag() {
        var api = new Provider();
        api.failure = new RuntimeBrokerException(404, "runtime_external_provider_failed",
                "Provider path is missing.", false);
        var seed = RuntimeProvisionSeed.create("binding", 1);
        try (var provider = provisioner(api)) {
            var request = request(provider);
            join(provider.ensureResource(request, seed, null));
            var failure = (RuntimeBrokerException) assertThrows(CompletionException.class,
                    () -> join(provider.provision(request, seed))).getCause();
            assertEquals(404, failure.getStatusCode());
            assertEquals("runtime_external_provider_failed", failure.getCode());
            assertFalse(failure.isRetryable());
        }
    }

    @Test
    void abandonedPreCreateAdmissionsDoNotConsumePlacementCapacity() {
        var api = new Provider();
        try (var provider = provisioner(api)) {
            var request = request(provider);
            var bindings = new JdbcRuntimeBindingRepository(source(), new AesGcmSecretProtector("test", new byte[32]));
            for (int n = 0; n <= ExternalRuntimeProvisioner.MAX_PLACEMENTS; n++) {
                // The durable repository dedupes by request, so each abandoned admission
                // gets its own harness key instead of its own repository.
                var abandoned = provider.createRequest(new RuntimeScope("tenant", "workspace", "1", "/workspace",
                        "sha256:" + "a".repeat(64), "session"), "harness-" + n);
                var binding = bindings.claimOperation(bindings.findOrCreate(abandoned).getBindingId(),
                        "broker", Duration.ofMinutes(1));
                provider.reserveResource(binding);
            }
            var seed = RuntimeProvisionSeed.create("binding", 1);
            join(provider.ensureResource(request, seed, null));
            assertEquals(0, api.provisions);
            assertEquals(0, api.observations);
        }
    }

    @Test
    void placementCapacityRejectsFreshSeedsButReadmitsAdmittedOnes() {
        var api = new Provider();
        var seed = RuntimeProvisionSeed.create("binding", 1);
        try (var provider = provisioner(api)) {
            var request = request(provider);
            var admittedHandle = join(provider.ensureResource(request, seed, null));
            for (int n = 0; n < ExternalRuntimeProvisioner.MAX_PLACEMENTS - 1; n++) {
                join(provider.ensureResource(request, RuntimeProvisionSeed.create("binding-" + n, 1), null));
            }
            assertEquals(0, api.provisions);
            assertEquals(0, api.observations);
            // An admitted seed re-admits without rechecking the bound.
            assertEquals(admittedHandle, join(provider.ensureResource(request, seed, admittedHandle)));
            var bindings = new JdbcRuntimeBindingRepository(source(), new AesGcmSecretProtector("test", new byte[32]));
            var fresh = bindings.claimOperation(bindings.findOrCreate(request).getBindingId(),
                    "broker", Duration.ofMinutes(1));
            var failure = assertThrows(RuntimeBrokerException.class, () -> provider.reserveResource(fresh));
            assertEquals(503, failure.getStatusCode());
            assertEquals("runtime_external_capacity", failure.getCode());
            assertTrue(failure.isRetryable());
            var lateFailure = (RuntimeBrokerException) assertThrows(CompletionException.class,
                    () -> join(provider.ensureResource(request, fresh.getProvisionSeed(), null))).getCause();
            assertEquals("runtime_external_capacity", lateFailure.getCode());
            assertTrue(lateFailure.isRetryable());
            assertEquals(admittedHandle, join(provider.ensureResource(request, seed, admittedHandle)));
        }
    }

    @Test
    void forgetPlacementFreesTerminalBindingsAndIgnoresActiveStates() {
        var api = new Provider();
        var seed0 = RuntimeProvisionSeed.create("binding-0", 1);
        var seed1 = RuntimeProvisionSeed.create("binding-1", 1);
        try (var provider = provisioner(api)) {
            var request = request(provider);
            var handle0 = join(provider.ensureResource(request, seed0, null));
            var lease0 = join(provider.provision(request, seed0));
            var handle1 = join(provider.ensureResource(request, seed1, null));
            for (int n = 2; n < ExternalRuntimeProvisioner.MAX_PLACEMENTS; n++) {
                join(provider.ensureResource(request, RuntimeProvisionSeed.create("binding-" + n, 1), null));
            }
            assertTrue(provider.isUsable(lease0));

            for (RuntimeBindingRecord.State activeState : List.of(
                    RuntimeBindingRecord.State.PROVISIONING,
                    RuntimeBindingRecord.State.READY,
                    RuntimeBindingRecord.State.DRAINING,
                    RuntimeBindingRecord.State.LOST,
                    RuntimeBindingRecord.State.RECOVERY_BLOCKED,
                    RuntimeBindingRecord.State.OPERATOR_RECOVERY)) {
                Instant now = Instant.now();
                provider.forgetPlacement(new RuntimeBindingRecord("binding-0", request, seed0, 1, activeState,
                        lease0, handle0, 1, false, null, null, 0, 1, now, now, now));
                assertTrue(provider.isUsable(lease0), "active state " + activeState + " must keep placement");
            }
            // CAS-loser release still preserves usability.
            join(provider.release(request, lease0));
            assertTrue(provider.isUsable(lease0));
            var overflow = RuntimeProvisionSeed.create("overflow", 1);
            var capacity = (RuntimeBrokerException) assertThrows(CompletionException.class,
                    () -> join(provider.ensureResource(request, overflow, null))).getCause();
            assertEquals("runtime_external_capacity", capacity.getCode());

            // RELEASED frees slot 0 and marks its lease unusable locally.
            Instant now = Instant.now();
            provider.forgetPlacement(new RuntimeBindingRecord("binding-0", request, seed0, 1,
                    RuntimeBindingRecord.State.RELEASED, lease0, handle0, 1, true, null, null, 0, 2,
                    now, now, now));
            assertFalse(provider.isUsable(lease0));
            assertEquals(1, api.provisions, "forgetPlacement must never call provider");
            join(provider.ensureResource(request, overflow, null));

            // FAILED also frees slot 1.
            provider.forgetPlacement(new RuntimeBindingRecord("binding-1", request, seed1, 1,
                    RuntimeBindingRecord.State.FAILED, null, handle1, 0, false, null, null, 0, 2,
                    null, null, now));
            var secondOverflow = RuntimeProvisionSeed.create("overflow-2", 1);
            join(provider.ensureResource(request, secondOverflow, null));
        }
    }

    @Test
    void reclaimsCrossReplicaRetiredAndPurgedBindingsAtCapacity() throws Exception {
        var api = new Provider();
        var source = source();
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        try (var replicaA = new ExternalRuntimeProvisioner(api, "provider-a", Duration.ofSeconds(1), bindings)) {
            List<RuntimeBindingRecord> records = new ArrayList<>(ExternalRuntimeProvisioner.MAX_PLACEMENTS);
            RuntimeLease liveLease = null;
            for (int n = 0; n < ExternalRuntimeProvisioner.MAX_PLACEMENTS; n++) {
                String tenant = n == 1 ? "tenant-failed" : "tenant";
                var req = replicaA.createRequest(new RuntimeScope(tenant, "workspace", "1", "/workspace",
                        "sha256:" + "a".repeat(64), "session"), "harness-" + n);
                var record = bindings.findOrCreate(req);
                records.add(record);
                join(replicaA.ensureResource(req, record.getProvisionSeed(), null));
                if (n == 3) {
                    liveLease = join(replicaA.provision(req, record.getProvisionSeed()));
                }
            }
            assertTrue(replicaA.isUsable(liveLease));

            // All 1024 bindings are active in SQL, so a 1025th binding is rejected on both reserve and ensure.
            var extra1Req = replicaA.createRequest(new RuntimeScope("tenant", "workspace", "1", "/workspace",
                    "sha256:" + "a".repeat(64), "session"), "harness-extra-1");
            var extra1 = bindings.claimOperation(bindings.findOrCreate(extra1Req).getBindingId(),
                    "broker-a", Duration.ofMinutes(1));
            assertEquals("runtime_external_capacity",
                    assertThrows(RuntimeBrokerException.class, () -> replicaA.reserveResource(extra1)).getCode());
            var ensureFail = (RuntimeBrokerException) assertThrows(CompletionException.class,
                    () -> join(replicaA.ensureResource(extra1Req, extra1.getProvisionSeed(), null))).getCause();
            assertEquals("runtime_external_capacity", ensureFail.getCode());

            // Simulate another replica retiring binding[0] -> RELEASED, binding[1] -> FAILED,
            // and retention purging binding[2] directly in SQL without notifying replicaA.
            transitionBinding(bindings, records.get(0).getBindingId(), RuntimeBindingRecord.State.RELEASED);
            transitionBinding(bindings, records.get(1).getBindingId(), RuntimeBindingRecord.State.FAILED);
            try (var connection = source.getConnection();
                    var clearSlot = connection.prepareStatement(
                            "UPDATE ma_runtime_slot SET active_binding_id = NULL WHERE active_binding_id = ?");
                    var deleteRow = connection.prepareStatement(
                            "DELETE FROM ma_runtime_binding WHERE binding_id = ?")) {
                clearSlot.setString(1, records.get(2).getBindingId());
                clearSlot.executeUpdate();
                deleteRow.setString(1, records.get(2).getBindingId());
                assertEquals(1, deleteRow.executeUpdate());
            }

            // Keep binding[3] READY in SQL and verify it is never evicted during reclamation.
            var claimed3 = bindings.claimOperation(records.get(3).getBindingId(), "broker-b", Duration.ofMinutes(1));
            var handle3 = join(replicaA.ensureResource(records.get(3).getRequest(),
                    records.get(3).getProvisionSeed(), null));
            bindings.compareAndSet(claimed3, claimed3.withAttestation(liveLease, handle3, Instant.now(), Instant.now()));
            bindings.releaseOperation(claimed3.getBindingId(), "broker-b", claimed3.getOperationGeneration());

            // Replica A now reclaims all 3 retired/purged slots across reserveResource, ensureResource, and reconcile.
            replicaA.reserveResource(extra1);
            join(replicaA.ensureResource(extra1Req, extra1.getProvisionSeed(), null));

            var extra2Req = replicaA.createRequest(new RuntimeScope("tenant", "workspace", "1", "/workspace",
                    "sha256:" + "a".repeat(64), "session"), "harness-extra-2");
            var extra2 = bindings.findOrCreate(extra2Req);
            join(replicaA.ensureResource(extra2Req, extra2.getProvisionSeed(), null));

            var extra3Req = replicaA.createRequest(new RuntimeScope("tenant", "workspace", "1", "/workspace",
                    "sha256:" + "a".repeat(64), "session"), "harness-extra-3");
            var extra3 = bindings.findOrCreate(extra3Req);
            RuntimeResourceHandle extra3Handle;
            try (var replicaB = new ExternalRuntimeProvisioner(api, "provider-a", Duration.ofSeconds(1), bindings)) {
                extra3Handle = join(replicaB.ensureResource(extra3Req, extra3.getProvisionSeed(), null));
                join(replicaB.provision(extra3Req, extra3.getProvisionSeed()));
            }
            assertEquals(RuntimeObservation.Outcome.READY,
                    join(replicaA.reconcile(extra3Req, extra3.getProvisionSeed(), extra3Handle, null)).getOutcome());

            // The active binding[3] must remain intact and usable.
            assertTrue(replicaA.isUsable(liveLease));

            // All 1024 slots are now occupied by active bindings again -> 1028th fails with capacity.
            var extra4Req = replicaA.createRequest(new RuntimeScope("tenant", "workspace", "1", "/workspace",
                    "sha256:" + "a".repeat(64), "session"), "harness-extra-4");
            var extra4 = bindings.findOrCreate(extra4Req);
            var exhausted = (RuntimeBrokerException) assertThrows(CompletionException.class,
                    () -> join(replicaA.ensureResource(extra4Req, extra4.getProvisionSeed(), null))).getCause();
            assertEquals("runtime_external_capacity", exhausted.getCode());
        }
    }

    @Test
    void reclaimFailsClosedOnRepositoryErrorWithoutEvictingLivePlacements() {
        var api = new Provider();
        var source = source();
        var realBindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        var failQuery = new AtomicBoolean(true);
        RuntimeBindingRepository flaky = (RuntimeBindingRepository) java.lang.reflect.Proxy.newProxyInstance(
                RuntimeBindingRepository.class.getClassLoader(),
                new Class<?>[] {RuntimeBindingRepository.class},
                (proxy, method, args) -> {
                    if ("findActiveProvisionRequests".equals(method.getName()) && failQuery.get()) {
                        throw new IllegalStateException("database unavailable");
                    }
                    return method.invoke(realBindings, args);
                });
        try (var provider = new ExternalRuntimeProvisioner(api, "provider-a", Duration.ofSeconds(1), flaky)) {
            RuntimeBindingRecord first = null;
            RuntimeLease firstLease = null;
            for (int n = 0; n < ExternalRuntimeProvisioner.MAX_PLACEMENTS; n++) {
                var req = provider.createRequest(new RuntimeScope("tenant", "workspace", "1", "/workspace",
                        "sha256:" + "a".repeat(64), "session"), "harness-flaky-" + n);
                var record = realBindings.findOrCreate(req);
                join(provider.ensureResource(req, record.getProvisionSeed(), null));
                if (n == 0) {
                    first = record;
                    firstLease = join(provider.provision(req, record.getProvisionSeed()));
                }
            }
            var extraReq = provider.createRequest(new RuntimeScope("tenant", "workspace", "1", "/workspace",
                    "sha256:" + "a".repeat(64), "session"), "harness-flaky-extra");
            var extra = realBindings.findOrCreate(extraReq);

            // Catalog read error must fail closed with 503 and keep every live placement usable.
            var duringOutage = (RuntimeBrokerException) assertThrows(CompletionException.class,
                    () -> join(provider.ensureResource(extraReq, extra.getProvisionSeed(), null))).getCause();
            assertEquals("runtime_external_capacity", duringOutage.getCode());
            assertTrue(provider.isUsable(firstLease));

            // Once catalog recovers and first binding is RELEASED, the next admission succeeds immediately.
            transitionBinding(realBindings, first.getBindingId(), RuntimeBindingRecord.State.RELEASED);
            failQuery.set(false);
            join(provider.ensureResource(extraReq, extra.getProvisionSeed(), null));
            assertFalse(provider.isUsable(firstLease));
        }
    }

    private static void transitionBinding(JdbcRuntimeBindingRepository bindings, String bindingId,
            RuntimeBindingRecord.State targetState) {
        var claimed = bindings.claimOperation(bindingId, "peer-broker", Duration.ofMinutes(1));
        bindings.compareAndSet(claimed, claimed.withState(targetState, claimed.getLease(), Instant.now()));
        bindings.releaseOperation(bindingId, "peer-broker", claimed.getOperationGeneration());
    }

    @Test
    void startingPollsUntilRunning() {
        var api = new Provider();
        api.startingLeft = 2;
        var seed = RuntimeProvisionSeed.create("binding", 1);
        try (var provider = provisioner(api)) {
            var request = request(provider);
            join(provider.ensureResource(request, seed, null));
            var lease = join(provider.provision(request, seed));
            assertEquals(seed.getToken(), lease.getToken());
            assertEquals(3, api.observations);
        }
    }

    @Test
    void alwaysStartingExhaustsTheStartupTimeoutRetryably() {
        var api = new Provider();
        api.state = "STARTING";
        var seed = RuntimeProvisionSeed.create("binding", 1);
        try (var provider = provisioner(api)) {
            var request = request(provider);
            join(provider.ensureResource(request, seed, null));
            var failure = (RuntimeBrokerException) assertThrows(CompletionException.class,
                    () -> join(provider.provision(request, seed))).getCause();
            assertEquals("runtime_external_unavailable", failure.getCode());
            assertTrue(failure.isRetryable());
            assertTrue(api.observations > 1, "poll loop must not collapse to one observation");
        }
    }

    @Test
    void brokerPersistsLogicalHandleBeforeLostProvisionReplyAndRetriesSameOperation() throws Exception {
        var api = new Provider();
        var source = source();
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        var worker = worker(api);
        try (var provider = provisioner(api);
                var broker = broker(provider, bindings, source)) {
            api.provisionFailure = new RuntimeBrokerException(503, "timeout", "reply lost", true);
            var lost = (RuntimeBrokerException) assertThrows(CompletionException.class,
                    () -> join(broker.warm("harness"))).getCause();
            assertEquals(503, lost.getStatusCode());
            assertEquals("timeout", lost.getCode());
            assertTrue(lost.isRetryable());
            var retained = bindings.findOrCreate(request(provider));
            assertEquals(RuntimeBindingRecord.State.PROVISIONING, retained.getState());
            var handle = retained.getResourceHandle();
            assertTrue(provider.supportsStartupRecovery(handle));
            assertEquals(Map.of("requestId", retained.getProvisionSeed().getProvisionRequestId()),
                    handle.getValue().get("provider"));
            var originalPost = api.provisionRequest;
            assertEquals(handle.getValue().get("provider"), originalPost.get("handle"));
            assertEquals(0, api.observations);
            api.provisionFailure = null;
            var ready = join(broker.warm("harness"));
            assertEquals(RuntimeBindingRecord.State.READY, ready.getState());
            assertEquals(retained.getBindingId(), ready.getBindingId());
            assertEquals(retained.getGeneration(), ready.getGeneration());
            assertEquals(retained.getProvisionSeed(), ready.getProvisionSeed());
            assertEquals(handle, ready.getResourceHandle());
            assertEquals(originalPost, api.provisionRequest);
            assertEquals(2, api.provisions);
        } finally {
            worker.stop(0);
        }
    }

    @Test
    void brokerShutdownDuringConfirmationDoesNotInvalidateTheReadyBinding() throws Exception {
        var api = new Provider();
        var source = source();
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        var worker = worker(api);
        try (var provider = provisioner(api);
                var broker = broker(provider, bindings, source)) {
            var ready = join(broker.warm("harness"));
            api.closing = broker::close;
            var failure = (RuntimeBrokerException) assertThrows(CompletionException.class,
                    () -> join(broker.warm("harness"))).getCause();
            assertEquals("runtime_external_unavailable", failure.getCode());
            assertTrue(failure.isRetryable());
            assertEquals(RuntimeBindingRecord.State.READY, bindings.findById(ready.getBindingId()).getState());
            assertFalse(provider.isUsable(ready.getLease()));
            assertTrue(provider.canRetryFailedConfirm(ready.getLease()));
            assertEquals(1, api.provisions);
        } finally {
            worker.stop(0);
        }
    }

    @Test
    void brokerRetriesUncertainConfirmationOnOriginalLeaseAndRejectsEndpointDrift() throws Exception {
        var api = new Provider();
        var source = source();
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        var worker = worker(api);
        try (var provider = provisioner(api);
                var broker = broker(provider, bindings, source)) {
            var ready = join(broker.warm("harness"));
            var lease = ready.getLease();
            api.failure = new RuntimeBrokerException(503, "timeout", "timeout", true);
            assertThrows(CompletionException.class, () -> join(broker.warm("harness")));
            assertEquals(RuntimeBindingRecord.State.READY, bindings.findById(ready.getBindingId()).getState());
            assertTrue(provider.isUsable(lease));
            assertTrue(provider.canRetryFailedConfirm(lease));
            var forged = new RuntimeLease(lease.getRuntimeInstanceId(), URI.create("https://other.example/"),
                    lease.getToken(), lease.getLeaseId(), lease.getEpoch());
            assertFalse(provider.isUsable(forged));
            assertFalse(provider.canRetryFailedConfirm(forged));
            api.failure = null;
            assertSameLease(lease, join(broker.warm("harness")).getLease());
            for (String state : new String[] {"UNKNOWN", "STARTING"}) {
                api.state = state;
                var failure = (RuntimeBrokerException) assertThrows(CompletionException.class,
                        () -> join(broker.warm("harness"))).getCause();
                assertEquals("runtime_external_unavailable", failure.getCode());
                assertTrue(failure.isRetryable());
                assertEquals(RuntimeBindingRecord.State.READY, bindings.findById(ready.getBindingId()).getState());
                assertTrue(provider.isUsable(lease));
                assertTrue(provider.canRetryFailedConfirm(lease));
                api.state = "RUNNING";
                assertSameLease(lease, join(broker.warm("harness")).getLease());
            }
            api.endpoint = "https://replacement.example/";
            assertThrows(CompletionException.class, () -> join(broker.warm("harness")));
            assertEquals(RuntimeBindingRecord.State.LOST, bindings.findById(ready.getBindingId()).getState());
            assertFalse(provider.isUsable(lease));
            assertFalse(provider.canRetryFailedConfirm(lease));
            assertEquals(1, api.provisions);
        } finally {
            worker.stop(0);
        }
    }

    @Test
    void brokerTracerWiringPropagatesContextThroughExternalProvisionerConfirmAttestAndExecutor() throws Exception {
        var api = new Provider();
        var source = source();
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        List<String> attestTraceparents = new CopyOnWriteArrayList<>();
        List<String> attestTracestates = new CopyOnWriteArrayList<>();
        var worker = worker(api, attestTraceparents, attestTracestates);
        var spans = new SpanRecorder();
        var observedProvisionContext = new AtomicReference<TraceContext>();
        api.onObserve = () -> spans.tracer.currentContext().ifPresent(observedProvisionContext::set);

        var brokerTransport = new HttpRuntimeTransport().withTracer(spans.tracer);
        var provider = provisioner(api);
        try (var provisioner = new WorkspaceRuntimeProvisioner(
                        new RoutingRuntimeProvisioner(Map.of(provider.kind(), provider), ignored -> provider.kind()),
                        null, null);
                var broker = new RuntimeBrokerService(
                        ignored -> CompletableFuture.completedFuture(request(provider).getScope()),
                        provisioner, brokerTransport, bindings, new JdbcRuntimeSessionRepository(source),
                        new JdbcToolExecutionRepository(source), "broker", Duration.ofMinutes(1), Duration.ofMinutes(1))) {
            broker.configureTracer(spans.tracer);
            TraceContext provisionParent = TraceContext.parse(
                    "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-1111111111111111-01", "vendor=prov");
            spans.tracer.spanBuilder("caller-provision").parent(provisionParent).call(ignored -> {
                join(broker.warm("harness"));
                return null;
            });
            assertEquals(provisionParent.traceId(), observedProvisionContext.get().traceId());

            TraceContext confirmParent = TraceContext.parse(
                    "00-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-2222222222222222-01", "vendor=confirm");
            String confirmCallerSpanId = spans.tracer.spanBuilder("caller-confirm").parent(confirmParent).call(span -> {
                join(broker.warm("harness"));
                return span.traceContext().orElseThrow().spanId();
            });

            assertEquals(2, attestTraceparents.size());
            var attestSpan = spans.spans("managed_agent.runtime.attest").stream().findFirst().orElseThrow();
            assertEquals("00-" + provisionParent.traceId() + "-" + attestSpan.getSpanId() + "-01",
                    attestTraceparents.get(0));
            assertEquals("vendor=prov", attestTracestates.get(0));
            assertEquals("00-" + confirmParent.traceId() + "-" + confirmCallerSpanId + "-01",
                    attestTraceparents.get(1));
            assertEquals("vendor=confirm", attestTracestates.get(1));
        } finally {
            worker.stop(0);
        }
    }

    @Test
    void configuredTracerReachesTheHttpProviderClient() throws Exception {
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/provider/provision", exchange -> {
            try (exchange) {
                exchange.sendResponseHeaders(404, -1);
            }
        });
        server.start();
        var spans = new SpanRecorder();
        try (var provider = new ExternalRuntimeProvisioner(new ExternalHttpRuntimeClient(
                URI.create("http://127.0.0.1:" + server.getAddress().getPort() + "/provider"),
                "provider-test-token", Duration.ofSeconds(1)), "provider-a", Duration.ofSeconds(1))) {
            provider.configureTracer(spans.tracer);
            var request = request(provider);
            var seed = RuntimeProvisionSeed.create("binding", 1);
            assertThrows(CompletionException.class, () -> {
                join(provider.ensureResource(request, seed, null));
                join(provider.provision(request, seed));
            });
            var routes = spans.spans("managed_agent.runtime.provider_call").stream()
                    .map(span -> SpanRecorder.attribute(span, "http.route")).toList();
            assertFalse(routes.isEmpty());
            assertTrue(routes.stream().allMatch("provision"::equals), routes.toString());
        } finally {
            server.stop(0);
        }
    }

    private static void assertSameLease(RuntimeLease expected, RuntimeLease actual) {
        assertEquals(expected.getRuntimeInstanceId(), actual.getRuntimeInstanceId());
        assertEquals(expected.getLeaseId(), actual.getLeaseId());
        assertEquals(expected.getEpoch(), actual.getEpoch());
        assertEquals(expected.getToken(), actual.getToken());
        assertEquals(expected.getEndpoint(), actual.getEndpoint());
    }

    private static RuntimeBrokerService broker(ExternalRuntimeProvisioner provider,
            JdbcRuntimeBindingRepository bindings, DataSource source) {
        return new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(request(provider).getScope()),
                provider, new HttpRuntimeTransport(), bindings, new JdbcRuntimeSessionRepository(source),
                new JdbcToolExecutionRepository(source), "broker", Duration.ofMinutes(1), Duration.ofMinutes(1));
    }

    private static JdbcDataSource source() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:external-" + UUID.randomUUID() + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        return source;
    }

    private static HttpServer worker(Provider api) throws Exception {
        return worker(api, null, null);
    }

    private static HttpServer worker(Provider api, List<String> traceparents, List<String> tracestates)
            throws Exception {
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/internal/managed-runtime/v2/attest", exchange -> {
            if (traceparents != null) {
                traceparents.add(exchange.getRequestHeaders().getFirst(TraceContext.TRACEPARENT));
            }
            if (tracestates != null) {
                tracestates.add(exchange.getRequestHeaders().getFirst(TraceContext.TRACESTATE));
            }
            exchange.getRequestBody().readAllBytes();
            var boot = (Map<?, ?>) api.provisionRequest.get("boot");
            var response = new LinkedHashMap<String, Object>();
            boot.forEach((key, value) -> response.put((String) key, value));
            response.remove("type");
            response.remove("version");
            response.remove("token");
            response.put("protocolVersion", 2);
            byte[] bytes = JsonCodec.encode(response);
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, bytes.length);
            exchange.getResponseBody().write(bytes);
            exchange.close();
        });
        server.start();
        api.endpoint = "http://127.0.0.1:" + server.getAddress().getPort();
        return server;
    }

    private static ExternalRuntimeProvisioner provisioner(Provider api) {
        return new ExternalRuntimeProvisioner(api, "provider-a", Duration.ofSeconds(1));
    }

    private static RuntimeProvisionRequest request(ExternalRuntimeProvisioner provider) {
        return provider.createRequest(new RuntimeScope("tenant", "workspace", "1", "/workspace",
                "sha256:" + "a".repeat(64), "session"), "harness");
    }

    private static <T> T join(CompletionStage<T> stage) {
        return stage.toCompletableFuture().join();
    }

    private static final class Provider implements ExternalRuntimeClient {
        private Map<String, Object> handle;
        private volatile Map<String, Object> provisionRequest;
        private volatile Map<String, Object> observeRequest;
        private RuntimeBrokerException failure;
        private RuntimeBrokerException provisionFailure;
        private Runnable closing;
        private Runnable onObserve;
        private String endpoint = "https://worker.example/";
        private String state = "RUNNING";
        private int startingLeft;
        private int provisions;
        private int observations;
        private int reattaches;

        @Override
        public CompletionStage<Map<String, Object>> provision(Map<String, Object> request) {
            provisions++;
            provisionRequest = request;
            if (provisionFailure != null) {
                return CompletableFuture.failedFuture(provisionFailure);
            }
            return CompletableFuture.completedFuture(Map.of("protocolVersion", 1,
                    "handle", handle == null ? request.get("handle") : handle));
        }

        @Override
        public CompletionStage<Map<String, Object>> reattach(Map<String, Object> request) {
            reattaches++;
            return observe(request);
        }

        @Override
        public CompletionStage<Map<String, Object>> observe(Map<String, Object> request) {
            observations++;
            observeRequest = request;
            if (onObserve != null) {
                onObserve.run();
            }
            if (closing != null) {
                closing.run();
            }
            if (failure != null) {
                return CompletableFuture.failedFuture(failure);
            }
            String observed = state;
            if (startingLeft > 0) {
                startingLeft--;
                observed = "STARTING";
            }
            return CompletableFuture.completedFuture(Map.of("protocolVersion", 1, "state", observed,
                    "endpoint", endpoint));
        }
    }
}
