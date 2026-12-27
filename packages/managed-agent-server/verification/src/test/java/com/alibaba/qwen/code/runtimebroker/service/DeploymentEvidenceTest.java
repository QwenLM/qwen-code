package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.DeploymentEvidence.Scope;
import com.alibaba.qwen.code.runtimebroker.service.DeploymentEvidence.Snapshot;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import java.net.URI;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.atomic.AtomicInteger;

import static java.util.concurrent.CompletableFuture.completedFuture;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class DeploymentEvidenceTest {
    private static final Scope TARGET = new Scope("provider", "pool", "build", "policy", "trust");
    private static final Instant START = Instant.parse("2026-12-27T00:00:00Z");
    private static final Instant END = START.plusSeconds(60);
    private static final Snapshot VALID = new Snapshot(TARGET, END, END);
    private final Clock clock = mock(Clock.class);
    private final RuntimeTransport transport = mock(RuntimeTransport.class);
    private final AtomicInteger creations = new AtomicInteger();
    private final RuntimeProvisioner provider = request -> {
        creations.incrementAndGet();
        return completedFuture(new RuntimeLease("runtime", URI.create("http://127.0.0.1:4000"), "test", "lease", 1));
    };

    private RuntimeBrokerService service(RuntimeProvisioner provisioner) {
        when(clock.instant()).thenReturn(START);
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:" + UUID.randomUUID() + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace", "sha256:" + "a".repeat(64), "session");
        return new RuntimeBrokerService(id -> completedFuture(scope), provisioner, transport,
                new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32])),
                new JdbcRuntimeSessionRepository(source), new JdbcToolExecutionRepository(source), "broker",
                Duration.ofMinutes(1), Duration.ofMinutes(1), clock, () -> UUID.randomUUID().toString());
    }

    @Test
    void missingIncompleteAndMismatchedEvidenceNeverCreates() {
        try (var broker = service(provider)) {
            var evidence = broker.requireDeploymentEvidence(TARGET);
            denied(broker.warm("harness"));
            long version = 0;
            for (var scope : List.of(new Scope("other", "pool", "build", "policy", "trust"),
                    new Scope("provider", "other", "build", "policy", "trust"),
                    new Scope("provider", "pool", "other", "policy", "trust"),
                    new Scope("provider", "pool", "build", "other", "trust"),
                    new Scope("provider", "pool", "build", "policy", "other"))) {
                evidence.replace(++version, new Snapshot(scope, END, END));
                denied(broker.warm("harness"));
            }
            for (var invalid : List.of(new Snapshot(null, END, END), new Snapshot(TARGET, null, END),
                    new Snapshot(TARGET, END, null))) {
                evidence.replace(++version, VALID);
                evidence.replace(++version, invalid);
                denied(broker.acquire("harness", "session", "bootstrap"));
            }
            assertEquals(0, creations.get());
        }
    }

    @Test
    void bothDeadlinesAreExclusiveOnLiveReuse() {
        try (var broker = service(provider)) {
            var evidence = broker.requireDeploymentEvidence(TARGET);
            var boundary = START.plusSeconds(1);
            evidence.replace(1, new Snapshot(TARGET, boundary, END));
            broker.warm("harness").toCompletableFuture().join();
            when(clock.instant()).thenReturn(boundary);
            denied(broker.warm("harness"));
            evidence.replace(2, new Snapshot(TARGET, END, boundary.plusSeconds(1)));
            broker.warm("harness").toCompletableFuture().join();
            when(clock.instant()).thenReturn(boundary.plusSeconds(1));
            denied(broker.warm("harness"));
            assertEquals(1, creations.get());
        }
    }

    @Test
    void withdrawalFencesLateAndEqualVersionsButNotRelease() {
        when(transport.acquire(any(), any())).thenReturn(completedFuture(null));
        when(transport.release(any(), any())).thenReturn(completedFuture(true));
        try (var broker = service(provider)) {
            var evidence = broker.requireDeploymentEvidence(TARGET);
            evidence.replace(1, VALID);
            var binding = broker.warm("harness").toCompletableFuture().join();
            broker.acquire("harness", "session", "bootstrap").toCompletableFuture().join();
            evidence.replace(3, null);
            denied(broker.warm("harness"));
            evidence.replace(2, VALID);
            denied(broker.acquire("harness", "session", "bootstrap"));
            evidence.replace(3, VALID);
            denied(broker.acquirePinned("harness", "new", "bootstrap", null, "claim",
                    binding.getBindingId(), binding.getGeneration()));
            assertThrows(IllegalStateException.class, () -> broker.requireDeploymentEvidence(TARGET));
            assertTrue(broker.release("harness", "session").toCompletableFuture().join());
            verify(transport, times(1)).acquire(any(), any());
            verify(transport).release(any(), any());
            assertEquals(1, creations.get());
        }
    }

    @Test
    void withdrawalDuringReservationPreventsDurableCreation() {
        class Durable implements RuntimeProvisioner {
            DeploymentEvidence evidence;
            int reservations;

            @Override
            public String kind() {
                return "test-supervisor";
            }

            @Override
            public void reserveResource(RuntimeBindingRecord binding) {
                reservations++;
                evidence.replace(2, null);
            }

            @Override
            public CompletionStage<RuntimeResourceHandle> ensureResource(RuntimeProvisionRequest request,
                    RuntimeProvisionSeed seed, RuntimeResourceHandle handle) {
                throw new AssertionError("Unexpected creation");
            }

            @Override
            public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
                throw new AssertionError("Unexpected startup");
            }
        }
        var durable = new Durable();
        try (var broker = service(durable)) {
            durable.evidence = broker.requireDeploymentEvidence(TARGET);
            denied(broker.warm("harness"));
            assertEquals(0, durable.reservations);
            durable.evidence.replace(1, VALID);
            denied(broker.warm("harness"));
            assertEquals(1, durable.reservations);
        }
    }

    @Test
    void withdrawalAfterLocalPlaceholderAllowsSameSeedRetry() {
        class Local implements RuntimeProvisioner {
            DeploymentEvidence evidence;
            String seedId;
            int attempts;

            @Override
            public String kind() {
                return "local-process";
            }

            @Override
            public RuntimeProvisionRequest createRequest(RuntimeScope scope, String key) {
                return new RuntimeProvisionRequest(scope, key, kind(), "storage");
            }

            @Override
            public CompletionStage<RuntimeResourceHandle> ensureResource(RuntimeProvisionRequest request,
                    RuntimeProvisionSeed seed, RuntimeResourceHandle handle) {
                if (++attempts == 1) {
                    seedId = seed.getProvisionRequestId();
                }
                assertEquals(seedId, seed.getProvisionRequestId());
                evidence.replace(attempts * 2L, null);
                return completedFuture(new RuntimeResourceHandle(kind(), 1, java.util.Map.of("provider", kind())));
            }

            @Override
            public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
                throw new AssertionError("Unexpected startup");
            }
        }
        var local = new Local();
        try (var broker = service(local)) {
            local.evidence = broker.requireDeploymentEvidence(TARGET);
            local.evidence.replace(1, VALID);
            denied(broker.warm("harness"));
            local.evidence.replace(3, VALID);
            denied(broker.warm("harness"));
            assertEquals(2, local.attempts);
        }
    }

    @Test
    void defaultNeedsNoEvidence() {
        try (var broker = service(provider)) {
            broker.warm("harness").toCompletableFuture().join();
            broker.warm("harness").toCompletableFuture().join();
            assertEquals(1, creations.get());
        }
    }

    private static void denied(CompletionStage<?> operation) {
        var failure = assertThrows(CompletionException.class, () -> operation.toCompletableFuture().join());
        assertEquals("runtime_deployment_evidence_required",
                assertInstanceOf(RuntimeBrokerException.class, failure.getCause()).getCode());
    }
}
