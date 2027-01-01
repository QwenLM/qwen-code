package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryContract;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import java.net.URI;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;

/** A Hook acquisition pinned to the binding its warm just selected (#20699). */
class RuntimeBrokerWarmedAcquisitionTest {
    private static final RuntimeScope SCOPE = new RuntimeScope("tenant", "workspace", "1", "/workspace",
            "sha256:" + "a".repeat(64), "session");

    @Test
    void pinnedToTheWarmedBindingAcquiresWithoutConfirmingItAgain() {
        var store = new Store();
        var provisioner = new CountingProvisioner();
        var transport = new CountingTransport();
        try (var service = store.service(SCOPE, provisioner, transport)) {
            join(service.warm("harness"));
            RuntimeBindingRecord warmed = join(service.warm("harness"));
            assertEquals(1, provisioner.confirms.get());

            join(service.acquire("harness", "hooks-unpinned", "bootstrap"));
            assertEquals(2, provisioner.confirms.get());

            RuntimeSessionRecord pinned = join(service.acquirePinned("harness", "hooks-pinned", "bootstrap", null,
                    "claim", warmed.getBindingId(), warmed.getGeneration()));
            assertEquals(warmed.getBindingId(), pinned.getBindingId());
            assertEquals(warmed.getGeneration(), pinned.getRuntimeGeneration());
            assertEquals(2, provisioner.confirms.get());
            assertEquals(2, transport.acquires.get());
            assertEquals(1, provisioner.provisions.get());
        }
    }

    @Test
    void refusesADrainingWarmedBindingBeforeAdmittingTheSession() {
        var store = new Store();
        var transport = new CountingTransport();
        try (var service = store.service(SCOPE, new CountingProvisioner(), transport)) {
            RuntimeBindingRecord warmed = join(service.warm("harness"));
            store.bindings.compareAndSet(warmed, warmed.withDrainRequested(true, Instant.now()));

            var failure = assertThrows(CompletionException.class, () -> join(service.acquirePinned("harness",
                    "hooks", "bootstrap", null, "claim", warmed.getBindingId(), warmed.getGeneration())));
            assertEquals("runtime_binding_changed",
                    assertInstanceOf(RuntimeBrokerException.class, failure.getCause()).getCode());
            assertEquals(0, transport.acquires.get());
            assertNull(store.sessions.findById(SCOPE, "hooks"));
        }
    }

    @Test
    void aBrokerWithoutTheLiveBindingRecoversOnlyTheSelectedGeneration() {
        var store = new Store();
        var original = new RuntimeRecoveryContract.Fixture(store.bindings, store.sessions, store.executions,
                "hooks", "hooks-earlier", true);
        RuntimeBindingRecord binding = original.binding;
        store.bindings.releaseOperation(binding.getBindingId(), "recovery", binding.getOperationGeneration());
        var present = new AtomicBoolean();
        RuntimeProvisioner durable = new RuntimeProvisioner() {
            @Override
            public String kind() {
                return "test-supervisor";
            }

            @Override
            public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
                throw new AssertionError("A pinned acquisition must never provision a replacement");
            }

            @Override
            public CompletionStage<RuntimeObservation> reconcile(RuntimeProvisionRequest request,
                    RuntimeProvisionSeed seed, RuntimeResourceHandle handle, RuntimeLease lease) {
                return CompletableFuture.completedFuture(present.get()
                        ? RuntimeObservation.ready(handle, URI.create("http://127.0.0.1:2345"),
                                seed.getProvisionalRuntimeId(), seed.getLeaseId(), seed.getEpoch())
                        : RuntimeObservation.notFound());
            }

            @Override
            public boolean supportsStartupRecovery(RuntimeResourceHandle handle) {
                return true;
            }
        };
        var transport = new CountingTransport();
        RuntimeScope scope = binding.getRequest().getScope();
        try (var service = store.service(scope, durable, transport)) {
            var failure = assertThrows(CompletionException.class, () -> join(service.acquirePinned("hooks-harness",
                    "hooks-later", "bootstrap", null, "claim", binding.getBindingId(), binding.getGeneration())));
            assertEquals("workspace_close_identity_unverified",
                    assertInstanceOf(RuntimeBrokerException.class, failure.getCause()).getCode());
            assertEquals(0, transport.acquires.get());
            assertNull(store.sessions.findById(scope, "hooks-later"));

            present.set(true);
            RuntimeSessionRecord pinned = join(service.acquirePinned("hooks-harness", "hooks-later", "bootstrap",
                    null, "claim", binding.getBindingId(), binding.getGeneration()));
            assertEquals(binding.getBindingId(), pinned.getBindingId());
            assertEquals(binding.getGeneration(), pinned.getRuntimeGeneration());
            assertEquals(1, transport.acquires.get());
        }
    }

    private static <T> T join(CompletionStage<T> stage) {
        return stage.toCompletableFuture().join();
    }

    private static final class Store {
        final JdbcRuntimeBindingRepository bindings;
        final JdbcRuntimeSessionRepository sessions;
        final JdbcToolExecutionRepository executions;

        Store() {
            var source = new JdbcDataSource();
            source.setURL("jdbc:h2:mem:warmed-acquisition-" + UUID.randomUUID()
                    + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
            ManagedSchema.initialize(source);
            bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
            sessions = new JdbcRuntimeSessionRepository(source);
            executions = new JdbcToolExecutionRepository(source);
        }

        RuntimeBrokerService service(RuntimeScope scope, RuntimeProvisioner provisioner, RuntimeTransport transport) {
            return new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(scope), provisioner,
                    transport, bindings, sessions, executions, "broker", Duration.ofMinutes(1), Duration.ofMinutes(1));
        }
    }

    private static final class CountingProvisioner implements RuntimeProvisioner {
        final AtomicInteger provisions = new AtomicInteger();
        final AtomicInteger confirms = new AtomicInteger();

        @Override
        public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
            int index = provisions.incrementAndGet();
            return CompletableFuture.completedFuture(new RuntimeLease("runtime-" + index,
                    URI.create("http://127.0.0.1:" + (4000 + index)), "token-" + index, "lease-" + index, index));
        }

        @Override
        public CompletionStage<Void> confirm(RuntimeProvisionRequest request, RuntimeLease lease) {
            confirms.incrementAndGet();
            return CompletableFuture.completedFuture(null);
        }
    }

    private static final class CountingTransport implements RuntimeTransport {
        final AtomicInteger acquires = new AtomicInteger();

        @Override
        public CompletionStage<RuntimeAttestation> attest(RuntimeLease lease, RuntimeProvisionRequest request,
                RuntimeProvisionSeed seed) {
            return CompletableFuture.completedFuture(new RuntimeAttestation(lease.getRuntimeInstanceId(),
                    seed.getGatewayIncarnation(), lease.getLeaseId(), lease.getEpoch(), request.getScope(),
                    seed.getProvisionRequestId(), request.getStorageId()));
        }

        @Override
        public CompletionStage<Void> acquire(RuntimeLease lease, RuntimeSession session) {
            acquires.incrementAndGet();
            return CompletableFuture.completedFuture(null);
        }

        @Override
        public CompletionStage<Object> control(RuntimeLease lease, RuntimeSession session,
                Map<String, Object> operation) {
            throw new AssertionError("Unexpected control");
        }

        @Override
        public CompletionStage<Map<String, Object>> execute(RuntimeLease lease, RuntimeSession session,
                Map<String, Object> reference) {
            throw new AssertionError("Unexpected execute");
        }

        @Override
        public CompletionStage<Map<String, Object>> cancel(RuntimeLease lease, RuntimeSession session,
                Map<String, Object> reference) {
            throw new AssertionError("Unexpected cancel");
        }

        @Override
        public CompletionStage<Boolean> release(RuntimeLease lease, RuntimeSession session) {
            throw new AssertionError("Unexpected release");
        }
    }
}
