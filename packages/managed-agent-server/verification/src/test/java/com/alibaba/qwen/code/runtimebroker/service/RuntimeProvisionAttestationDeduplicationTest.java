package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.managedagent.config.SpanRecorder;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeProvisioner;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeResolver;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.provisioning.local.LocalProcessRuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.routing.RoutingRuntimeProvisioner;
import io.opentelemetry.sdk.trace.data.SpanData;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assumptions.assumeTrue;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class RuntimeProvisionAttestationDeduplicationTest {
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private static final RuntimeScope SCOPE = new RuntimeScope(
            "tenant-a", "workspace-a", "1", "/runtime/workspace", DIGEST, "workspace");

    @TempDir
    Path tempDir;

    @Test
    void provisionAndAttestSkipsDuplicateTransportCallAndPreservesAttestSpan() throws Exception {
        SpanRecorder spans = new SpanRecorder();
        AtomicInteger transportAttests = new AtomicInteger();
        AtomicInteger provisionAttests = new AtomicInteger();
        StubProvisioner provisioner = new StubProvisioner((request, seed) -> {
            provisionAttests.incrementAndGet();
            RuntimeLease lease = leaseFor(seed);
            return new RuntimeProvisioner.ProvisionedRuntime(lease, validAttestationFor(lease, request, seed));
        });
        WorkspaceExecutionStore executionStore = mock(WorkspaceExecutionStore.class);
        when(executionStore.verifiedRecoveryEnabled()).thenReturn(false);
        WorkspaceRuntimeProvisioner wrapped = new WorkspaceRuntimeProvisioner(
                provisioner, mock(WorkspaceRuntimeResolver.class), executionStore);
        RoutingRuntimeProvisioner routed = new RoutingRuntimeProvisioner(
                Map.of(wrapped.kind(), wrapped), ignored -> wrapped.kind());
        RuntimeTransport transport = countingTransport(transportAttests, false);

        try (RuntimeBrokerService service = broker(routed, transport, spans)) {
            RuntimeBindingRecord ready = service.warm("harness-1")
                    .toCompletableFuture().get(10, TimeUnit.SECONDS);
            assertEquals(RuntimeBindingRecord.State.READY, ready.getState());
            assertNotNull(ready.getLease());
            assertEquals(1, provisionAttests.get());
            assertEquals(0, transportAttests.get(),
                    "Broker must not issue a second transport.attest when provisioner already attested startup");
            List<SpanData> attestSpans = spans.spans("managed_agent.runtime.attest");
            assertEquals(1, attestSpans.size());
        }
    }

    @Test
    void provisionAndAttestRejectsTamperedPreAttestationAndReleasesLease() throws Exception {
        AtomicInteger transportAttests = new AtomicInteger();
        AtomicInteger releases = new AtomicInteger();
        AtomicReference<RuntimeLease> releasedLease = new AtomicReference<>();
        StubProvisioner provisioner = new StubProvisioner((request, seed) -> {
            RuntimeLease lease = leaseFor(seed);
            RuntimeAttestation tampered = new RuntimeAttestation(
                    "tampered-runtime-id", seed.getGatewayIncarnation(),
                    lease.getLeaseId(), lease.getEpoch(), request.getScope(),
                    seed.getProvisionRequestId(), request.getStorageId());
            return new RuntimeProvisioner.ProvisionedRuntime(lease, tampered);
        }, lease -> {
            releases.incrementAndGet();
            releasedLease.set(lease);
        });
        RuntimeTransport transport = countingTransport(transportAttests, false);
        JdbcRuntimeBindingRepository bindings = bindingRepository();

        try (RuntimeBrokerService service = broker(provisioner, transport, bindings, null)) {
            ExecutionException failure = assertThrows(ExecutionException.class,
                    () -> service.warm("harness-tampered").toCompletableFuture().get(10, TimeUnit.SECONDS));
            RuntimeBrokerException brokerError = assertInstanceOf(RuntimeBrokerException.class, failure.getCause());
            assertEquals(409, brokerError.getStatusCode());
            assertEquals("runtime_broker_attestation_conflict", brokerError.getCode());
            assertEquals(0, transportAttests.get());
            assertEquals(1, releases.get(), "Tampered pre-attestation must still release the lease");
            assertNotNull(releasedLease.get());
            RuntimeBindingRecord persisted = bindings.findOrCreate(provisioner.createRequest(SCOPE, null));
            assertNotNull(persisted);
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED, persisted.getState());
            assertNull(persisted.getLease());
        }
    }

    @Test
    void provisionAndAttestRejectsMismatchedLeaseTokenOnReusedAttestationAndReleasesLease() throws Exception {
        AtomicInteger transportAttests = new AtomicInteger();
        AtomicInteger releases = new AtomicInteger();
        AtomicReference<RuntimeLease> releasedLease = new AtomicReference<>();
        StubProvisioner provisioner = new StubProvisioner((request, seed) -> {
            RuntimeLease mismatchedTokenLease = new RuntimeLease(
                    seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:45123"),
                    "wrong-token-not-seed-token", seed.getLeaseId(), seed.getEpoch());
            RuntimeAttestation matchingAttestation = validAttestationFor(mismatchedTokenLease, request, seed);
            return new RuntimeProvisioner.ProvisionedRuntime(mismatchedTokenLease, matchingAttestation);
        }, lease -> {
            releases.incrementAndGet();
            releasedLease.set(lease);
        });
        RuntimeTransport transport = countingTransport(transportAttests, false);
        JdbcRuntimeBindingRepository bindings = bindingRepository();

        try (RuntimeBrokerService service = broker(provisioner, transport, bindings, null)) {
            ExecutionException failure = assertThrows(ExecutionException.class,
                    () -> service.warm("harness-wrong-token").toCompletableFuture().get(10, TimeUnit.SECONDS));
            RuntimeBrokerException brokerError = assertInstanceOf(RuntimeBrokerException.class, failure.getCause());
            assertEquals(409, brokerError.getStatusCode());
            assertEquals("runtime_broker_attestation_conflict", brokerError.getCode());
            assertEquals(0, transportAttests.get());
            assertEquals(1, releases.get(), "Lease with mismatched token must be released via conflict path");
            assertNotNull(releasedLease.get());
            assertEquals("wrong-token-not-seed-token", releasedLease.get().getToken());
            RuntimeBindingRecord persisted = bindings.findOrCreate(provisioner.createRequest(SCOPE, null));
            assertNotNull(persisted);
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED, persisted.getState());
            assertNull(persisted.getLease());
        }
    }

    @Test
    void provisionAndAttestFallsBackToTransportAttestAndReleasesOnFailureWhenOmitted() throws Exception {
        AtomicInteger transportAttests = new AtomicInteger();
        AtomicInteger releases = new AtomicInteger();
        RuntimeProvisioner legacyProvisioner = new RuntimeProvisioner() {
            @Override
            public String kind() {
                return "legacy-test";
            }

            @Override
            public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
                return CompletableFuture.completedFuture(leaseFor(RuntimeProvisionSeed.create("b", 1)));
            }

            @Override
            public CompletionStage<RuntimeLease> provision(
                    RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
                return CompletableFuture.completedFuture(leaseFor(seed));
            }

            @Override
            public CompletionStage<RuntimeResourceHandle> ensureResource(
                    RuntimeProvisionRequest request, RuntimeProvisionSeed seed, RuntimeResourceHandle knownHandle) {
                return CompletableFuture.completedFuture(new RuntimeResourceHandle(kind(), 1, Map.of("id", "r1")));
            }

            @Override
            public CompletionStage<Void> release(RuntimeProvisionRequest request, RuntimeLease lease) {
                releases.incrementAndGet();
                return CompletableFuture.completedFuture(null);
            }
        };
        RuntimeTransport failingTransport = countingTransport(transportAttests, true);

        try (RuntimeBrokerService service = broker(legacyProvisioner, failingTransport, null)) {
            ExecutionException failure = assertThrows(ExecutionException.class,
                    () -> service.warm("harness-legacy").toCompletableFuture().get(10, TimeUnit.SECONDS));
            assertInstanceOf(RuntimeBrokerException.class, failure.getCause());
            assertEquals(1, transportAttests.get());
            assertEquals(1, releases.get());
        }
    }

    @Test
    void localProcessProvisionerThroughRoutingAndBrokerAttestsRealWorkerExactlyOnce() throws Exception {
        Path script = Path.of("src/test/resources/fake-attestation-worker.mjs").toAbsolutePath();
        assumeTrue(Files.isRegularFile(script));
        // The worker inherits its cwd, so keep it off the @TempDir tree: on
        // Windows JUnit's cleanup fails while a just-exited process still
        // holds the directory. Probe files are removed best-effort instead.
        Path probe = Files.createTempDirectory("runtime-attest-probe");
        Path hits = probe.resolve("worker-hits.log");
        HttpRuntimeTransport transport = new HttpRuntimeTransport();
        try {
            try (LocalProcessRuntimeProvisioner local = new LocalProcessRuntimeProvisioner(
                    List.of("node", script.toString(), "--probe=" + hits),
                    Path.of("").toAbsolutePath(), transport)) {
                RoutingRuntimeProvisioner routed = new RoutingRuntimeProvisioner(
                        Map.of(local.kind(), local), ignored -> local.kind());
                try (RuntimeBrokerService service = broker(routed, transport, null)) {
                    RuntimeBindingRecord ready = service.warm("harness-real")
                            .toCompletableFuture().get(30, TimeUnit.SECONDS);
                    assertEquals(RuntimeBindingRecord.State.READY, ready.getState());
                    List<String> lines = Files.readAllLines(hits);
                    assertEquals(1, lines.size(),
                            "Expected exactly one HTTP attest request to the worker during warm, saw: " + lines);
                }
            }
        } finally {
            Files.walk(probe).sorted(Comparator.reverseOrder())
                    .forEach(path -> {
                        try {
                            Files.deleteIfExists(path);
                        } catch (Exception ignored) {
                            // Best-effort cleanup of the probe directory.
                        }
                    });
        }
    }

    private RuntimeBrokerService broker(
            RuntimeProvisioner provisioner, RuntimeTransport transport, SpanRecorder spans) {
        return broker(provisioner, transport, bindingRepository(), spans);
    }

    private RuntimeBrokerService broker(
            RuntimeProvisioner provisioner, RuntimeTransport transport,
            JdbcRuntimeBindingRepository bindings, SpanRecorder spans) {
        JdbcDataSource source = dataSource();
        RuntimeBrokerService service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(SCOPE),
                provisioner, transport, bindings,
                new JdbcRuntimeSessionRepository(source),
                new JdbcToolExecutionRepository(source),
                "broker-test", Duration.ofMinutes(1), Duration.ofMinutes(1));
        if (spans != null) {
            service.configureTracer(spans.tracer);
        }
        return service;
    }

    private static JdbcRuntimeBindingRepository bindingRepository() {
        return new JdbcRuntimeBindingRepository(
                dataSource(), new AesGcmSecretProtector("test", new byte[32]));
    }

    private static JdbcDataSource dataSource() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:attest-dedup-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        return source;
    }

    private static RuntimeLease leaseFor(RuntimeProvisionSeed seed) {
        return new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:45123"),
                seed.getToken(), seed.getLeaseId(), seed.getEpoch());
    }

    private static RuntimeAttestation validAttestationFor(
            RuntimeLease lease, RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        return new RuntimeAttestation(lease.getRuntimeInstanceId(), seed.getGatewayIncarnation(),
                lease.getLeaseId(), lease.getEpoch(), request.getScope(),
                seed.getProvisionRequestId(), request.getStorageId());
    }

    private static RuntimeTransport countingTransport(AtomicInteger count, boolean fail) {
        return new RuntimeTransport() {
            @Override
            public CompletionStage<RuntimeAttestation> attest(
                    RuntimeLease lease, RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
                count.incrementAndGet();
                if (fail) {
                    return CompletableFuture.failedFuture(new RuntimeBrokerException(
                            503, "runtime_attest_failed", "injected attest failure", true));
                }
                return CompletableFuture.completedFuture(validAttestationFor(lease, request, seed));
            }

            @Override
            public CompletionStage<Void> acquire(RuntimeLease lease, RuntimeSession session) {
                return CompletableFuture.completedFuture(null);
            }

            @Override
            public CompletionStage<Map<String, Object>> execute(
                    RuntimeLease lease, RuntimeSession session, Map<String, Object> request) {
                return CompletableFuture.failedFuture(new UnsupportedOperationException());
            }

            @Override
            public CompletionStage<Map<String, Object>> status(
                    RuntimeLease lease, RuntimeSession session, Map<String, Object> reference, long sinceSequence) {
                return CompletableFuture.failedFuture(new UnsupportedOperationException());
            }

            @Override
            public CompletionStage<Map<String, Object>> cancel(
                    RuntimeLease lease, RuntimeSession session, Map<String, Object> reference) {
                return CompletableFuture.failedFuture(new UnsupportedOperationException());
            }

            @Override
            public CompletionStage<Object> control(
                    RuntimeLease lease, RuntimeSession session, Map<String, Object> request) {
                return CompletableFuture.completedFuture(Map.of());
            }

            @Override
            public CompletionStage<Boolean> release(RuntimeLease lease, RuntimeSession session) {
                return CompletableFuture.completedFuture(true);
            }
        };
    }

    private static final class StubProvisioner implements RuntimeProvisioner {
        @FunctionalInterface
        interface AttestedSupplier {
            ProvisionedRuntime provision(RuntimeProvisionRequest request, RuntimeProvisionSeed seed);
        }

        private final AttestedSupplier supplier;
        private final java.util.function.Consumer<RuntimeLease> onRelease;

        StubProvisioner(AttestedSupplier supplier) {
            this(supplier, ignored -> {
            });
        }

        StubProvisioner(AttestedSupplier supplier, java.util.function.Consumer<RuntimeLease> onRelease) {
            this.supplier = supplier;
            this.onRelease = onRelease;
        }

        @Override
        public String kind() {
            return "stub-attested";
        }

        @Override
        public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
            return provisionAttested(request, RuntimeProvisionSeed.create("b", 1))
                    .thenApply(ProvisionedRuntime::lease);
        }

        @Override
        public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
            return provisionAttested(request, seed).thenApply(ProvisionedRuntime::lease);
        }

        @Override
        public CompletionStage<ProvisionedRuntime> provisionAttested(
                RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
            return CompletableFuture.completedFuture(supplier.provision(request, seed));
        }

        @Override
        public CompletionStage<RuntimeResourceHandle> ensureResource(
                RuntimeProvisionRequest request, RuntimeProvisionSeed seed, RuntimeResourceHandle knownHandle) {
            return CompletableFuture.completedFuture(new RuntimeResourceHandle(kind(), 1, Map.of("id", "r1")));
        }

        @Override
        public CompletionStage<Void> release(RuntimeProvisionRequest request, RuntimeLease lease) {
            onRelease.accept(lease);
            return CompletableFuture.completedFuture(null);
        }
    }
}
