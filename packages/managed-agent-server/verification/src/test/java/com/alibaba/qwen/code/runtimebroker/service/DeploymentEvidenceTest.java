package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.DelegatingBindingRepository;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeMountOperation;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationGrant;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationVerifier;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.DeploymentEvidence.Scope;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalShellPublication;
import com.alibaba.qwen.code.runtimebroker.service.DeploymentEvidence.Snapshot;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.InOrder;

import java.net.URI;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static java.util.concurrent.CompletableFuture.completedFuture;
import static java.util.concurrent.CompletableFuture.failedFuture;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTimeoutPreemptively;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.inOrder;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.spy;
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

    private final RuntimeScope managedScope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
            WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
    private final RuntimeScope extensionScope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
            ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "session");

    private RuntimeBrokerService service(RuntimeProvisioner provisioner) {
        return service(provisioner, new RuntimeScope("tenant", "workspace", "1", "/workspace",
                "sha256:" + "a".repeat(64), "session"));
    }

    private RuntimeBrokerService service(RuntimeProvisioner provisioner, RuntimeScope scope) {
        return service(provisioner, scope, source());
    }

    private RuntimeBrokerService service(RuntimeProvisioner provisioner, RuntimeScope scope,
            JdbcDataSource source) {
        return service(provisioner, scope, source, "broker");
    }

    private RuntimeBrokerService service(RuntimeProvisioner provisioner, RuntimeScope scope,
            JdbcDataSource source, String brokerOwnerId) {
        when(clock.instant()).thenReturn(START);
        return new RuntimeBrokerService(id -> completedFuture(scope), provisioner, transport,
                new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32])),
                new JdbcRuntimeSessionRepository(source), new JdbcToolExecutionRepository(source), brokerOwnerId,
                Duration.ofMinutes(1), Duration.ofMinutes(1), clock, () -> UUID.randomUUID().toString());
    }

    private RuntimeBrokerService serviceWithVerifier(RuntimeProvisioner provisioner, RuntimeScope scope,
            RuntimePublicationVerifier verifier) {
        var source = source();
        return new RuntimeBrokerService(id -> completedFuture(scope), provisioner, transport,
                new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32])),
                new JdbcRuntimeSessionRepository(source), new JdbcToolExecutionRepository(source), "broker",
                Duration.ofMinutes(1), Duration.ofMinutes(1), verifier);
    }

    private JdbcDataSource source() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:" + UUID.randomUUID() + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        return source;
    }

    private void stubAttestation() {
        when(transport.attest(any(), any(), any())).thenAnswer(invocation -> {
            var lease = invocation.getArgument(0, RuntimeLease.class);
            var request = invocation.getArgument(1, RuntimeProvisionRequest.class);
            var seed = invocation.getArgument(2, RuntimeProvisionSeed.class);
            return completedFuture(new RuntimeAttestation(lease.getRuntimeInstanceId(),
                    seed.getGatewayIncarnation(), lease.getLeaseId(), lease.getEpoch(),
                    request.getScope(), seed.getProvisionRequestId(), request.getStorageId()));
        });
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
            evidence.replace(4, VALID);
            broker.warm("harness").toCompletableFuture().join();
            evidence.replace(2, VALID);
            denied(broker.warm("harness"));
            assertThrows(IllegalStateException.class, () -> broker.requireDeploymentEvidence(TARGET));
            assertTrue(broker.release("harness", "session").toCompletableFuture().join());
            verify(transport, times(1)).acquire(any(), any());
            verify(transport).release(any(), any());
            assertEquals(1, creations.get());
        }
    }

    @Test
    void handoffSerializesReplaceWithoutBlockingAdmission() throws Exception {
        when(clock.instant()).thenReturn(START);
        var evidence = new DeploymentEvidence(TARGET, clock);
        evidence.replace(1, VALID);
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var sender = new Thread(() -> evidence.handoff(() -> {
            entered.countDown();
            try {
                release.await();
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
            return null;
        }));
        sender.start();
        assertTrue(entered.await(2, TimeUnit.SECONDS));
        var replacer = Executors.newSingleThreadExecutor();
        try {
            assertTimeoutPreemptively(Duration.ofSeconds(1), evidence::requireCurrent);
            var replaced = replacer.submit(() -> evidence.replace(2, null));
            assertThrows(TimeoutException.class, () -> replaced.get(200, TimeUnit.MILLISECONDS));
            release.countDown();
            replaced.get(2, TimeUnit.SECONDS);
            assertThrows(RuntimeBrokerException.class, evidence::requireCurrent);
        } finally {
            release.countDown();
            replacer.shutdownNow();
            sender.join(2_000);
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
    void drainOfUnstartedExternalBindingCreatesNothingWithoutEvidence() {
        var external = new Provider("external-workspace");
        external.revokeReserveAt = 1;
        try (var broker = service(external, managedScope)) {
            external.evidence = broker.requireDeploymentEvidence(TARGET);
            external.evidence.replace(1, VALID);
            denied(broker.warm("harness"));
            var binding = broker.findBindingForHarnessSession("tenant", "harness").toCompletableFuture().join();
            assertEquals(RuntimeBindingRecord.State.PROVISIONING, binding.getState());
            assertNull(binding.getResourceHandle());
            broker.requestHarnessDrain("tenant", "harness");
            denied(broker.drainHarnessSession("tenant", "harness"));
            assertEquals(0, external.ensures);
            assertEquals(0, external.starts);
        }
    }

    @Test
    void withdrawalStillAllowsStoppingExistingExternalBinding() {
        var external = new Provider("external-workspace");
        try (var broker = service(external, managedScope)) {
            external.evidence = broker.requireDeploymentEvidence(TARGET);
            external.evidence.replace(1, VALID);
            assertEquals(RuntimeBindingRecord.State.READY,
                    broker.warm("harness").toCompletableFuture().join().getState());
            external.evidence.replace(2, null);
            broker.requestHarnessDrain("tenant", "harness");
            broker.drainHarnessSession("tenant", "harness").toCompletableFuture().join();
            assertEquals(1, external.stops);
            assertEquals(1, external.ensures);
            assertEquals(RuntimeBindingRecord.State.RELEASED,
                    broker.findBindingForHarnessSession("tenant", "harness").toCompletableFuture().join().getState());
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"ssh-process", "external-workspace"})
    void savedFirstHandleSurvivesWithdrawalForSameSeedRetry(String kind) {
        var startup = new Provider(kind);
        startup.revokeOnEnsure = true;
        try (var broker = service(startup, managedScope)) {
            startup.evidence = broker.requireDeploymentEvidence(TARGET);
            startup.evidence.replace(1, VALID);
            denied(broker.warm("harness"));
            var pending = broker.findBindingForHarnessSession("tenant", "harness").toCompletableFuture().join();
            assertEquals(RuntimeBindingRecord.State.PROVISIONING, pending.getState());
            assertNotNull(pending.getResourceHandle());
            assertNotNull(pending.getProvisionSeed());
            assertNull(pending.getLease());
            assertEquals(0, startup.starts);

            startup.evidence.replace(3, VALID);
            var ready = broker.warm("harness").toCompletableFuture().join();
            assertEquals(RuntimeBindingRecord.State.READY, ready.getState());
            assertEquals(1, startup.starts);
            assertEquals(pending.getProvisionSeed().getProvisionRequestId(),
                    startup.startedSeed.getProvisionRequestId());
            assertEquals(pending.getResourceHandle(), ready.getResourceHandle());
        }
    }

    @Test
    void withdrawalDuringRetryReservationKeepsFirstHandleProvisioning() {
        var startup = new Provider("external-workspace");
        startup.revokeOnEnsure = true;
        startup.revokeReserveAt = 2;
        startup.reserveRevokeVersion = 4;
        try (var broker = service(startup, managedScope)) {
            startup.evidence = broker.requireDeploymentEvidence(TARGET);
            startup.evidence.replace(1, VALID);
            denied(broker.warm("harness"));
            var pending = broker.findBindingForHarnessSession("tenant", "harness").toCompletableFuture().join();
            assertNotNull(pending.getResourceHandle());

            startup.evidence.replace(3, VALID);
            denied(broker.warm("harness"));
            var stillPending = broker.findBindingForHarnessSession("tenant", "harness").toCompletableFuture().join();
            assertEquals(RuntimeBindingRecord.State.PROVISIONING, stillPending.getState());
            assertEquals(pending.getResourceHandle(), stillPending.getResourceHandle());
            assertEquals(2, startup.reserves);
            assertEquals(0, startup.starts);

            startup.evidence.replace(5, VALID);
            assertEquals(RuntimeBindingRecord.State.READY,
                    broker.warm("harness").toCompletableFuture().join().getState());
            assertEquals(1, startup.starts);
            assertEquals(pending.getProvisionSeed().getProvisionRequestId(),
                    startup.startedSeed.getProvisionRequestId());
        }
    }

    @Test
    void ambiguousStartedOutcomeKeepsRecoveryRestrictionAndDoesNotRelaunch() {
        var startup = new Provider("ssh-process");
        startup.failStart = true;
        try (var broker = service(startup, managedScope)) {
            startup.evidence = broker.requireDeploymentEvidence(TARGET);
            startup.evidence.replace(1, VALID);
            var failure = assertThrows(CompletionException.class,
                    () -> broker.warm("harness").toCompletableFuture().join());
            assertEquals("runtime_broker_recovery_blocked",
                    assertInstanceOf(RuntimeBrokerException.class, failure.getCause()).getCode());
            var blocked = broker.findBindingForHarnessSession("tenant", "harness").toCompletableFuture().join();
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED, blocked.getState());
            assertEquals(1, startup.starts);

            when(transport.attest(any(), any(), any())).thenAnswer(invocation -> {
                var lease = invocation.getArgument(0, RuntimeLease.class);
                var request = invocation.getArgument(1, RuntimeProvisionRequest.class);
                var seed = invocation.getArgument(2, RuntimeProvisionSeed.class);
                return completedFuture(new RuntimeAttestation(lease.getRuntimeInstanceId(),
                        seed.getGatewayIncarnation(), lease.getLeaseId(), lease.getEpoch(),
                        request.getScope(), seed.getProvisionRequestId(), request.getStorageId()));
            });
            startup.failStart = false;
            startup.evidence.replace(3, VALID);
            assertEquals(RuntimeBindingRecord.State.READY,
                    broker.warm("harness").toCompletableFuture().join().getState());
            assertEquals(1, startup.starts);
            assertEquals(1, startup.reconciles);
        }
    }

    @Test
    void nonDurableEvidenceLapseKeepsProvisioningForRetry() {
        var legacy = new Provider("static");
        try (var broker = service(legacy)) {
            legacy.evidence = broker.requireDeploymentEvidence(TARGET);
            legacy.evidence.replace(1, VALID);
            when(clock.instant()).thenReturn(START, END);
            denied(broker.warm("harness"));
            var pending = broker.findBindingForHarnessSession("tenant", "harness").toCompletableFuture().join();
            assertEquals(RuntimeBindingRecord.State.PROVISIONING, pending.getState());
            assertEquals(1, pending.getGeneration());
            assertNull(pending.getOperationOwner());
            assertNull(pending.getOperationLeaseUntil());
            assertEquals(0, legacy.starts);

            when(clock.instant()).thenReturn(START);
            legacy.evidence.replace(3, VALID);
            var ready = broker.warm("harness").toCompletableFuture().join();
            assertEquals(RuntimeBindingRecord.State.READY, ready.getState());
            assertEquals(1, ready.getGeneration());
            assertEquals(1, legacy.starts);
        }
    }

    @Test
    void nonDurableDenialReleasesClaimForAnotherBroker() {
        var source = source();
        var legacy = new Provider("static");
        try (var first = service(legacy, new RuntimeScope("tenant", "workspace", "1", "/workspace",
                "sha256:" + "a".repeat(64), "session"), source, "broker-a")) {
            legacy.evidence = first.requireDeploymentEvidence(TARGET);
            legacy.evidence.replace(1, VALID);
            when(clock.instant()).thenReturn(START, END);
            denied(first.warm("harness"));
            var pending = first.findBindingForHarnessSession("tenant", "harness").toCompletableFuture().join();
            assertNull(pending.getOperationOwner());
            assertNull(pending.getOperationLeaseUntil());
        }
        try (var second = service(legacy, new RuntimeScope("tenant", "workspace", "1", "/workspace",
                "sha256:" + "a".repeat(64), "session"), source, "broker-b")) {
            legacy.evidence = second.requireDeploymentEvidence(TARGET);
            legacy.evidence.replace(2, VALID);
            var ready = second.warm("harness").toCompletableFuture().join();
            assertEquals(RuntimeBindingRecord.State.READY, ready.getState());
            assertEquals(1, ready.getGeneration());
            assertEquals(1, legacy.starts);
        }
    }

    @Test
    void nonDurableProviderFailureStillFailsBinding() {
        var legacy = new Provider("static");
        legacy.failProvision = true;
        try (var broker = service(legacy)) {
            legacy.evidence = broker.requireDeploymentEvidence(TARGET);
            legacy.evidence.replace(1, VALID);
            var failure = assertThrows(CompletionException.class,
                    () -> broker.warm("harness").toCompletableFuture().join());
            assertEquals("runtime_provision_failed",
                    assertInstanceOf(RuntimeBrokerException.class, failure.getCause()).getCode());
            assertEquals(RuntimeBindingRecord.State.FAILED,
                    broker.findBindingForHarnessSession("tenant", "harness").toCompletableFuture().join().getState());
        }
    }

    @Test
    void withdrawalDuringReadyConfirmDeniesWarmWithoutCreation() {
        var startup = new Provider("external-workspace");
        try (var broker = service(startup, managedScope)) {
            startup.evidence = broker.requireDeploymentEvidence(TARGET);
            startup.evidence.replace(1, VALID);
            assertEquals(RuntimeBindingRecord.State.READY,
                    broker.warm("harness").toCompletableFuture().join().getState());
            startup.revokeOnConfirm = true;
            denied(broker.warm("harness"));
            assertEquals(1, startup.ensures);
            assertEquals(1, startup.starts);
            assertEquals(RuntimeBindingRecord.State.READY,
                    broker.findBindingForHarnessSession("tenant", "harness").toCompletableFuture().join().getState());
        }
    }

    @Test
    void withdrawnEvidenceDeniesMcpDefinitionsButReleaseStillWorks() {
        when(transport.acquire(any(), any())).thenReturn(completedFuture(null));
        when(transport.release(any(), any())).thenReturn(completedFuture(true));
        when(transport.mcpDefinitions(any())).thenReturn(completedFuture(List.of()));
        var startup = new Provider("external-workspace");
        try (var broker = service(startup, managedScope)) {
            startup.evidence = broker.requireDeploymentEvidence(TARGET);
            startup.evidence.replace(1, VALID);
            broker.warm("harness").toCompletableFuture().join();
            broker.acquire("harness", "session", "bootstrap").toCompletableFuture().join();
            assertEquals(List.of(), broker.mcpDefinitions("harness", "session").toCompletableFuture().join());
            startup.evidence.replace(2, null);
            denied(broker.mcpDefinitions("harness", "session"));
            verify(transport, times(1)).mcpDefinitions(any());
            assertTrue(broker.release("harness", "session").toCompletableFuture().join());
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"hook-status", "hook-cancel", "mcp-status", "mcp-cancel", "mcp-release",
            "extension-command-status", "extension-command-cancel", "monitor-status", "monitor-stop"})
    void withdrawnEvidenceDeniesNonRecoveryControlButKeepsRecoveryControl(String selected) {
        when(transport.acquire(any(), any())).thenReturn(completedFuture(null));
        when(transport.release(any(), any())).thenReturn(completedFuture(true));
        when(transport.control(any(), any(), any())).thenReturn(completedFuture(Map.of("state", "settled")));
        var startup = new Provider("external-workspace");
        boolean extension = selected.startsWith("extension-command");
        boolean monitor = selected.startsWith("monitor-");
        var scope = extension
                ? new RuntimeScope("tenant", "workspace", "1", "/workspace",
                        ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "session")
                : managedScope;
        var source = source();
        try (var broker = service(startup, scope, source)) {
            startup.evidence = broker.requireDeploymentEvidence(TARGET);
            startup.evidence.replace(1, VALID);
            broker.warm("harness").toCompletableFuture().join();
            var acquired = broker.acquire("harness", "session", "bootstrap").toCompletableFuture().join();
            if (extension) {
                broker.configureExtensionCommandVerifier((runtime, session, operation) -> {});
            }
            if (monitor) {
                var bindings = new JdbcRuntimeBindingRepository(source,
                        new AesGcmSecretProtector("test", new byte[32]));
                var sessions = new JdbcRuntimeSessionRepository(source);
                var executions = new JdbcToolExecutionRepository(source);
                var binding = bindings.findActive(startup.createRequest(scope, "harness"));
                assertNotNull(binding);
                var digest = "sha256:" + "b".repeat(64);
                bindings.admitExecution(sessions, executions, ToolExecutionRecord.prepared(
                        "monitor-call:process", "monitor-key", binding.getBindingId(), binding.getGeneration(),
                        "harness", "session", "turn", "call", digest,
                        Map.of("sessionId", "session", "promptId", "turn", "callId", "call",
                                "argsDigest", digest, "dispatchMode", "background_v3_monitor")));
            }
            var sessionKey = Map.<String, Object>of("tenantId", "tenant", "workspaceId", "workspace",
                    "sessionId", "harness");
            var ordinary = Map.<String, Object>of("kind", "hook-execute", "operationId", "hook",
                    "sessionKey", sessionKey);
            assertEquals(Map.of("state", "settled"),
                    broker.control("harness", "session", ordinary).toCompletableFuture().join());
            verify(transport, times(1)).control(any(), any(), any());

            startup.evidence.replace(2, null);
            denied(broker.control("harness", "session", ordinary));
            verify(transport, times(1)).control(any(), any(), any());

            broker.control("harness", "session",
                    recoveryControl(selected, sessionKey, acquired, scope)).toCompletableFuture().join();
            verify(transport, times(2)).control(any(), any(), any());
            if (!monitor) {
                assertTrue(broker.release("harness", "session").toCompletableFuture().join());
            }
        }
    }

    private static Map<String, Object> recoveryControl(String selected, Map<String, Object> sessionKey,
            RuntimeSessionRecord session, RuntimeScope scope) {
        if (selected.startsWith("extension-command")) {
            return Map.<String, Object>of("kind", "extension-command",
                    "operationId", "extension-recovery",
                    "action", selected.endsWith("-cancel") ? "cancel" : "status",
                    "grant", Map.of("sessionKey", sessionKey, "domain", "tool_stage",
                            "ownerId", session.getRuntimeSessionId(),
                            "workspaceGeneration", scope.getWorkspaceGeneration()),
                    "toolName", "read_file", "input", Map.of(), "revision", 1L,
                    "extensionId", "ext_00000000-0000-0000-0000-000000000000");
        }
        if (selected.startsWith("monitor-")) {
            return Map.of("kind", selected, "operationId", "monitor-call",
                    "targetOperationId", "call", "sessionKey", sessionKey);
        }
        return Map.of("kind", selected, "operationId", "recovery", "sessionKey", sessionKey);
    }

    @Test
    void terminalCallbacksKeepHarnessLifecycleFence() throws Exception {
        when(transport.acquire(any(), any())).thenReturn(completedFuture(null));
        when(transport.reclaimMount(any(), any())).thenReturn(completedFuture(null));
        when(transport.releaseMount(any(), any())).thenReturn(completedFuture(true));
        when(transport.release(any(), any())).thenReturn(completedFuture(true));
        var source = source();
        try (var connection = source.getConnection(); var statement = connection.createStatement()) {
            statement.executeUpdate("INSERT INTO ma_session_head (tenant_id, harness_session_id, session_id,"
                    + " head_kind, phase, gmt_create, gmt_modified)"
                    + " VALUES ('tenant', 'harness', 'harness-head', 'HARNESS', 'OPEN', 1, 1)");
        }
        var startup = new Provider("external-workspace");
        try (var broker = service(startup, managedScope, source)) {
            var admission = broker.admitTerminalHold("harness", "term-1").toCompletableFuture().join();
            try (var connection = source.getConnection(); var statement = connection.createStatement()) {
                statement.executeUpdate("UPDATE ma_session_head SET phase = 'LIFECYCLE_ONLY'"
                        + " WHERE tenant_id = 'tenant' AND harness_session_id = 'harness'");
            }
            failsWithCode(broker.markTerminalPtyEstablished("harness", "term-1"), "runtime_admission_closed");
            failsWithCode(broker.abandonTerminalHold("harness", "term-1",
                    admission.hold().getExecutionCallId()), "runtime_admission_closed");
            try (var connection = source.getConnection(); var statement = connection.createStatement()) {
                statement.executeUpdate("UPDATE ma_session_head SET phase = 'OPEN'"
                        + " WHERE tenant_id = 'tenant' AND harness_session_id = 'harness'");
            }
            var settled = broker.abandonTerminalHold("harness", "term-1",
                    admission.hold().getExecutionCallId()).toCompletableFuture().join();
            assertNotNull(settled);
            assertEquals(ToolExecutionRecord.State.SETTLED, settled.getState());
        }
    }

    @Test
    void withdrawnEvidenceDeniesPublisherCredentialInstall() {
        when(transport.acquire(any(), any())).thenReturn(completedFuture(null));
        when(transport.release(any(), any())).thenReturn(completedFuture(true));
        when(transport.installPublisher(any(), any(), any(), any())).thenReturn(completedFuture(Map.of()));
        var startup = new Provider("external-workspace");
        try (var broker = service(startup, managedScope)) {
            startup.evidence = broker.requireDeploymentEvidence(TARGET);
            startup.evidence.replace(1, VALID);
            broker.warm("harness").toCompletableFuture().join();
            broker.acquire("harness", "session", "bootstrap").toCompletableFuture().join();
            var publisher = Map.<String, Object>of("url", "http://127.0.0.1:4000/events", "token", "token");
            broker.installPublisher("harness", "session", publisher, null).toCompletableFuture().join();
            verify(transport, times(1)).installPublisher(any(), any(), any(), any());
            startup.evidence.replace(2, null);
            denied(broker.installPublisher("harness", "session", publisher, null));
            verify(transport, times(1)).installPublisher(any(), any(), any(), any());
            assertTrue(broker.release("harness", "session").toCompletableFuture().join());
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void publisherRechecksEvidenceAfterLeaseCheck(boolean withdraw) {
        when(transport.acquire(any(), any())).thenReturn(completedFuture(null));
        when(transport.release(any(), any())).thenReturn(completedFuture(true));
        when(transport.installPublisher(any(), any(), any(), any())).thenReturn(completedFuture(Map.of()));
        var startup = spy(new Provider("external-workspace"));
        try (var broker = service(startup, managedScope)) {
            var evidence = broker.requireDeploymentEvidence(TARGET);
            evidence.replace(1, VALID);
            broker.acquire("harness", "session", "bootstrap").toCompletableFuture().join();
            doAnswer(call -> {
                if (withdraw) {
                    evidence.replace(2, null);
                } else {
                    when(clock.instant()).thenReturn(END);
                }
                return true;
            }).when(startup).isUsable(any());
            denied(broker.installPublisher("harness", "session", Map.of("token", "test"), null));
            verify(transport, never()).installPublisher(any(), any(), any(), any());
            assertTrue(broker.release("harness", "session").toCompletableFuture().join());
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"initial", "cached", "recovery"})
    void withdrawalDuringMountAdmissionPreventsHandoff(String route) {
        var source = source();
        var sessions = spy(new JdbcRuntimeSessionRepository(source));
        var mounts = spy(sessions.mountOperations());
        when(sessions.mountOperations()).thenReturn(mounts);
        when(transport.acquire(any(), any())).thenReturn(completedFuture(null));
        when(transport.reclaimMount(any(), any())).thenReturn(completedFuture(null));
        when(transport.reclaimRecoveryMount(any(), any())).thenReturn(completedFuture(null));
        when(clock.instant()).thenReturn(START);
        try (var broker = new RuntimeBrokerService(id -> completedFuture(managedScope),
                new Provider("external-workspace"), transport,
                new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32])),
                sessions, new JdbcToolExecutionRepository(source), "broker",
                Duration.ofMinutes(1), Duration.ofMinutes(1), clock, () -> UUID.randomUUID().toString())) {
            var evidence = broker.requireDeploymentEvidence(TARGET);
            evidence.replace(1, VALID);
            var binding = broker.warm("harness").toCompletableFuture().join();
            boolean initial = "initial".equals(route);
            boolean recovery = "recovery".equals(route);
            if (!initial) {
                broker.acquire("harness", "session", "bootstrap").toCompletableFuture().join();
            }
            doAnswer(call -> {
                var operation = (RuntimeMountOperation) call.callRealMethod();
                evidence.replace(2, null);
                return operation;
            }).doCallRealMethod().when(mounts).begin(any(), any(), anyLong(), any(), any(), any());
            denied(recovery
                    ? broker.acquireRecovery("harness", "session", binding.getBindingId(), binding.getGeneration())
                    : broker.acquire("harness", "session", "bootstrap"));
            verify(transport, times(initial ? 0 : 1)).acquire(any(), any());
            verify(transport, never()).reclaimMount(any(), any());
            verify(transport, never()).reclaimRecoveryMount(any(), any());
            if (initial) {
                assertEquals(RuntimeSessionRecord.State.ACQUIRING, sessions.findById(managedScope, "session").getState());
            }
            evidence.replace(3, VALID);
            var resumed = (recovery
                    ? broker.acquireRecovery("harness", "session", binding.getBindingId(), binding.getGeneration())
                    : broker.acquire("harness", "session", "bootstrap")).toCompletableFuture().join();
            assertEquals(RuntimeSessionRecord.State.READY, resumed.getState());
            verify(transport, times(1)).acquire(any(), any());
            if ("cached".equals(route)) {
                verify(transport, times(1)).reclaimMount(any(), any());
                verify(transport, never()).reclaimRecoveryMount(any(), any());
            } else if (recovery) {
                verify(transport, times(1)).reclaimRecoveryMount(any(), any());
                verify(transport, never()).reclaimMount(any(), any());
            } else {
                verify(transport, never()).reclaimMount(any(), any());
                verify(transport, never()).reclaimRecoveryMount(any(), any());
            }
        }
    }

    @Test
    void extensionControlRechecksEvidenceButKeepsRecoveryExemption() {
        when(transport.extensionControl(any(), any(), any()))
                .thenReturn(completedFuture(Map.of("state", "active")));
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "session");
        var startup = new Provider("external-workspace");
        try (var broker = service(startup, scope)) {
            startup.evidence = broker.requireDeploymentEvidence(TARGET);
            startup.evidence.replace(1, VALID);
            var binding = broker.warm("harness").toCompletableFuture().join();
            var ordinary = Map.<String, Object>of("kind", "extension-skill-candidates",
                    "operationId", "550e8400-e29b-41d4-a716-446655440000");
            broker.extensionControl("harness", binding.getBindingId(), binding.getGeneration(), ordinary)
                    .toCompletableFuture().join();
            verify(transport, times(1)).extensionControl(any(), any(), any());

            startup.evidence.replace(2, null);
            denied(broker.extensionControl("harness", binding.getBindingId(), binding.getGeneration(), ordinary));
            verify(transport, times(1)).extensionControl(any(), any(), any());

            var recovery = Map.<String, Object>of("kind", "extension-status",
                    "operationId", "550e8400-e29b-41d4-a716-446655440000");
            broker.extensionControl("harness", binding.getBindingId(), binding.getGeneration(), recovery)
                    .toCompletableFuture().join();
            verify(transport, times(2)).extensionControl(any(), any(), any());
        }
    }

    @Test
    void withdrawalStillAllowsParkedMcpReclaim() {
        when(transport.acquire(any(), any())).thenReturn(completedFuture(null));
        when(transport.reclaimMcp(any(), any())).thenReturn(completedFuture(null));
        when(transport.releaseMount(any(), any())).thenReturn(completedFuture(true));
        var startup = new Provider("local-process");
        try (var broker = service(startup, managedScope)) {
            broker.enableMcpParking();
            startup.evidence = broker.requireDeploymentEvidence(TARGET);
            startup.evidence.replace(1, VALID);
            var binding = broker.warm("harness").toCompletableFuture().join();
            var session = broker.acquire("harness", "mcp-owner", "bootstrap").toCompletableFuture().join();
            assertTrue(broker.mcpParkable(session));
            startup.evidence.replace(2, null);
            assertTrue(broker.reclaimParkedMcp(binding.getBindingId(), binding.getGeneration(),
                    "mcp-owner", () -> true).toCompletableFuture().join());
            InOrder order = inOrder(transport);
            order.verify(transport, times(1)).reclaimMcp(any(), any());
            order.verify(transport, times(1)).releaseMount(any(), any());
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void restartRechecksEvidenceAfterMountClaim(boolean recovery) {
        stubAttestation();
        when(transport.acquire(any(), any())).thenReturn(completedFuture(null));
        when(transport.reclaimMount(any(), any())).thenReturn(completedFuture(null));
        when(transport.reclaimRecoveryMount(any(), any())).thenReturn(completedFuture(null));
        var source = source();
        RuntimeBindingRecord saved;
        try (var first = service(new Provider("external-workspace"), managedScope, source)) {
            saved = first.warm("harness").toCompletableFuture().join();
            first.acquire("harness", "session", "bootstrap").toCompletableFuture().join();
        }
        var provider = new Provider("external-workspace");
        var sessions = spy(new JdbcRuntimeSessionRepository(source));
        var store = spy(sessions.mountOperations());
        when(sessions.mountOperations()).thenReturn(store);
        var claim = "restart-claim";
        var savedSession = sessions.findById(managedScope, "session");
        try (var broker = new RuntimeBrokerService(id -> completedFuture(managedScope), provider, transport,
                new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32])),
                sessions, new JdbcToolExecutionRepository(source), "second", Duration.ofMinutes(1), Duration.ofMinutes(1),
                clock, () -> UUID.randomUUID().toString())) {
            var evidence = broker.requireDeploymentEvidence(TARGET);
            evidence.replace(1, VALID);
            doAnswer(call -> {
                var operation = call.callRealMethod();
                evidence.replace(2, null);
                return operation;
            }).doCallRealMethod().when(store).begin(any(), any(), anyLong(),
                    eq(RuntimeMountOperation.Mode.ACQUIRE), any(), any());
            denied(recovery
                    ? broker.acquireRecovery("harness", "session", saved.getBindingId(), saved.getGeneration(),
                            null, claim)
                    : broker.acquire("harness", "session", "bootstrap", null, claim));
            store.requireClaim(savedSession, claim);
            verify(transport, times(1)).acquire(any(), any());
            verify(transport, never()).reclaimRecoveryMount(any(), any());
            verify(transport, never()).reclaimMount(any(), any());
            evidence.replace(3, VALID);
            var resumed = (recovery
                    ? broker.acquireRecovery("harness", "session", saved.getBindingId(), saved.getGeneration(),
                            null, claim)
                    : broker.acquire("harness", "session", "bootstrap", null, claim))
                    .toCompletableFuture().join();
            assertEquals(saved.getBindingId(), resumed.getBindingId());
            assertEquals(saved.getGeneration(), resumed.getRuntimeGeneration());
            if (recovery) {
                verify(transport, times(1)).reclaimRecoveryMount(any(), any());
                verify(transport, never()).reclaimMount(any(), any());
            } else {
                verify(transport, times(1)).reclaimMount(any(), any());
                verify(transport, never()).reclaimRecoveryMount(any(), any());
            }
            assertEquals(1, provider.reconciles);
            assertEquals(0, provider.ensures);
            assertEquals(0, provider.starts);
        }
    }

    @Test
    void terminalEstablishedCallbackWorksAfterWithdrawalAndProtectsReusedHold() {
        when(transport.acquire(any(), any())).thenReturn(completedFuture(null));
        when(transport.reclaimMount(any(), any())).thenReturn(completedFuture(null));
        when(transport.releaseMount(any(), any())).thenReturn(completedFuture(true));
        when(transport.release(any(), any())).thenReturn(completedFuture(true));
        var startup = new Provider("external-workspace");
        try (var broker = service(startup, managedScope)) {
            startup.evidence = broker.requireDeploymentEvidence(TARGET);
            startup.evidence.replace(1, VALID);
            var a = broker.admitTerminalHold("harness", "term-1").toCompletableFuture().join();
            var b = broker.admitTerminalHold("harness", "term-1").toCompletableFuture().join();
            assertTrue(a.created());
            assertFalse(b.created());
            assertEquals(a.hold().getExecutionCallId(), b.hold().getExecutionCallId());

            startup.evidence.replace(2, null);
            broker.markTerminalPtyEstablished("harness", "term-1").toCompletableFuture().join();
            startup.evidence.replace(3, VALID);
            assertNull(broker.abandonTerminalHold("harness", "term-1",
                    a.hold().getExecutionCallId()).toCompletableFuture().join());
            var failure = assertThrows(CompletionException.class,
                    () -> broker.release("harness", a.hold().getRuntimeSessionId())
                            .toCompletableFuture().join());
            assertEquals("runtime_session_held",
                    assertInstanceOf(RuntimeBrokerException.class, failure.getCause()).getCode());
        }
    }

    @Test
    void terminalCleanupCallbackSettlesHoldAfterWithdrawal() {
        when(transport.acquire(any(), any())).thenReturn(completedFuture(null));
        when(transport.reclaimMount(any(), any())).thenReturn(completedFuture(null));
        when(transport.releaseMount(any(), any())).thenReturn(completedFuture(true));
        when(transport.release(any(), any())).thenReturn(completedFuture(true));
        var startup = new Provider("external-workspace");
        try (var broker = service(startup, managedScope)) {
            startup.evidence = broker.requireDeploymentEvidence(TARGET);
            startup.evidence.replace(1, VALID);
            var admission = broker.admitTerminalHold("harness", "term-1").toCompletableFuture().join();
            startup.evidence.replace(2, null);
            var settled = broker.abandonTerminalHold("harness", "term-1",
                    admission.hold().getExecutionCallId()).toCompletableFuture().join();
            assertNotNull(settled);
            assertEquals(ToolExecutionRecord.State.SETTLED, settled.getState());
            assertTrue(broker.release("harness", admission.hold().getRuntimeSessionId())
                    .toCompletableFuture().join());
            assertNull(broker.abandonTerminalHold("harness", "term-1",
                    admission.hold().getExecutionCallId()).toCompletableFuture().join());
        }
    }

    @Test
    @Timeout(15)
    void controlFenceStartsOutsideEvidenceLock() throws Exception {
        when(transport.acquire(any(), any())).thenReturn(completedFuture(null));
        when(transport.release(any(), any())).thenReturn(completedFuture(true));
        when(transport.control(any(), any(), any())).thenReturn(completedFuture(Map.of("state", "settled")));
        var source = source();
        var entered = new CountDownLatch(1);
        var proceed = new CountDownLatch(1);
        var repository = new DelegatingBindingRepository(new JdbcRuntimeBindingRepository(
                source, new AesGcmSecretProtector("test", new byte[32]))) {
            @Override
            public Runnable beginControlDispatch(RuntimeBindingRecord binding) {
                entered.countDown();
                try {
                    if (!proceed.await(5, TimeUnit.SECONDS)) {
                        throw new AssertionError("timed out waiting for control fence");
                    }
                } catch (InterruptedException failure) {
                    Thread.currentThread().interrupt();
                    throw new AssertionError(failure);
                }
                return super.beginControlDispatch(binding);
            }
        };
        when(clock.instant()).thenReturn(START);
        var workers = Executors.newFixedThreadPool(2);
        try (var broker = new RuntimeBrokerService(id -> completedFuture(managedScope), provider, transport,
                repository, new JdbcRuntimeSessionRepository(source), new JdbcToolExecutionRepository(source), "broker",
                Duration.ofMinutes(1), Duration.ofMinutes(1), clock, () -> UUID.randomUUID().toString())) {
            var evidence = broker.requireDeploymentEvidence(TARGET);
            evidence.replace(1, VALID);
            broker.warm("harness").toCompletableFuture().join();
            broker.acquire("harness", "session", "bootstrap").toCompletableFuture().join();
            var ordinary = Map.<String, Object>of("kind", "hook-execute", "operationId", "hook",
                    "sessionKey", Map.of("tenantId", "tenant", "workspaceId", "workspace", "sessionId", "harness"));
            var control = CompletableFuture.supplyAsync(() -> broker.control("harness", "session", ordinary), workers)
                    .thenCompose(stage -> stage);
            assertTrue(entered.await(5, TimeUnit.SECONDS));
            var replaced = CompletableFuture.runAsync(() -> evidence.replace(2, null), workers);
            try {
                replaced.get(2, TimeUnit.SECONDS);
                proceed.countDown();
                denied(control);
                verify(transport, never()).control(any(), any(), any());
            } finally {
                proceed.countDown();
            }
        } finally {
            workers.shutdownNow();
        }
    }

    @Test
    void savedSessionRecoveryChecksEvidence() {
        when(transport.acquire(any(), any())).thenReturn(completedFuture(null));
        when(transport.reclaimRecoveryMount(any(), any())).thenReturn(completedFuture(null));
        var startup = new Provider("external-workspace");
        try (var broker = service(startup, managedScope)) {
            startup.evidence = broker.requireDeploymentEvidence(TARGET);
            startup.evidence.replace(1, VALID);
            var binding = broker.warm("harness").toCompletableFuture().join();
            broker.acquire("harness", "session", "bootstrap").toCompletableFuture().join();
            startup.evidence.replace(2, null);
            denied(broker.acquireRecovery("harness", "session", binding.getBindingId(),
                    binding.getGeneration(), null, null));
            startup.evidence.replace(3, VALID);
            assertEquals("session", broker.acquireRecovery("harness", "session", binding.getBindingId(),
                    binding.getGeneration(), null, null).toCompletableFuture().join().getRuntimeSessionId());
        }
    }

    @Test
    void deploymentScopeRequiresCompleteFields() {
        assertThrows(IllegalArgumentException.class, () -> new Scope(null, "pool", "build", "policy", "trust"));
        assertThrows(IllegalArgumentException.class, () -> new Scope("provider", " ", "build", "policy", "trust"));
        assertThrows(IllegalArgumentException.class, () -> new Scope("provider", "pool", " ", "policy", "trust"));
        assertThrows(IllegalArgumentException.class, () -> new Scope("provider", "pool", "build", null, "trust"));
        assertThrows(IllegalArgumentException.class, () -> new Scope("provider", "pool", "build", "policy", " "));
    }

    @Test
    void publicationInstallRechecksEvidenceBeforeInstalling() {
        when(transport.acquire(any(), any())).thenReturn(completedFuture(null));
        when(transport.installPublication(any(), any(), any())).thenReturn(completedFuture(null));
        var verifier = new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                    String publicationId, String token) {
                return new RuntimePublicationGrant(publicationId, token, "https://publisher.test",
                        Map.of("sessionKey", Map.of("tenantId", "tenant", "sessionId", "managed"),
                                "turnId", "prompt", "executionCallId", execution.getExecutionCallId(),
                                "bindingGeneration", "1"));
            }
        };
        var payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"pwd\"}}";
        var digest = "sha256:" + org.apache.commons.codec.digest.DigestUtils.sha256Hex(payload);
        var evidenceRef = new AtomicReference<DeploymentEvidence>();
        var withdraw = new AtomicBoolean();
        var startup = new RuntimeProvisioner() {
            @Override
            public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
                return provider.provision(request);
            }

            @Override
            public boolean isUsable(RuntimeLease lease) {
                if (withdraw.get()) {
                    evidenceRef.get().replace(2, null);
                }
                return true;
            }
        };
        try (var broker = serviceWithVerifier(startup, managedScope, verifier)) {
            stubAttestation();
            var evidence = broker.requireDeploymentEvidence(TARGET);
            evidenceRef.set(evidence);
            var boundaries = Instant.now().plusSeconds(600);
            evidence.replace(1, new Snapshot(TARGET, boundaries, boundaries));
            broker.warm("harness").toCompletableFuture().join();
            broker.acquire("harness", "session", "bootstrap").toCompletableFuture().join();
            Map<String, Object> reference = Map.of("sessionId", "session", "promptId", "prompt", "callId", "call",
                    "argsDigest", "sha256:" + "a".repeat(64));
            var prepared = broker.prepareExecution("harness", "session", "key", reference, digest, "pub-1")
                    .toCompletableFuture().join();
            withdraw.set(true);
            denied(broker.startExecution("harness", "session", prepared.getExecutionCallId(),
                    payload, "pub-1", "token"));
            verify(transport, never()).installPublication(any(), any(), any());
            verify(transport, never()).executeV3(any(), any(), any(), any(), any());
        }
    }

    @Test
    void publicationInstallDiscardsChannelWhenExecutionBecameTerminal() {
        runTerminalInstallDiscard(false);
    }

    @Test
    void publicationInstallKeepsSettledRecordWhenDiscardFails() {
        runTerminalInstallDiscard(true);
    }

    private void runTerminalInstallDiscard(boolean failDiscard) {
        stubAttestation();
        when(transport.acquire(any(), any())).thenReturn(completedFuture(null));
        var source = source();
        var bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var startup = new Provider("external-workspace");
        var externalShellScope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST, "session");
        var current = new AtomicReference<ToolExecutionRecord>();
        var discarded = new AtomicBoolean();
        var producer = new ExternalShellPublication() {
            @Override
            public CompletionStage<String> begin(RuntimeLease lease, RuntimeBindingRecord binding,
                    ToolExecutionRecord execution, RuntimePublicationGrant grant) {
                executions.requestCancel(current.get().getExecutionCallId(), current.get().getVersion());
                return completedFuture("channel");
            }

            @Override
            public CompletionStage<Void> renew(RuntimeLease lease, RuntimeBindingRecord binding,
                    RuntimePublicationGrant grant, String channelId) {
                return completedFuture(null);
            }

            @Override
            public CompletionStage<Void> drain(RuntimeLease lease, RuntimeBindingRecord binding,
                    ToolExecutionRecord execution, RuntimePublicationGrant grant,
                    String channelId, Map<String, Object> result) {
                return completedFuture(null);
            }

            @Override
            public CompletionStage<Void> discard(RuntimeLease lease, RuntimeBindingRecord binding,
                    ToolExecutionRecord execution, RuntimePublicationGrant grant) {
                discarded.set(true);
                return failDiscard
                        ? failedFuture(new RuntimeBrokerException(503,
                                "managed_runtime_unavailable", "Worker unavailable", true))
                        : completedFuture(null);
            }
        };
        var verifier = new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                    String publicationId, String token) {
                return new RuntimePublicationGrant(publicationId, token, "https://publisher.test",
                        Map.of("sessionKey", Map.of("tenantId", "tenant", "sessionId", "managed"),
                                "turnId", "prompt", "executionCallId", execution.getExecutionCallId(),
                                "bindingGeneration", "1"));
            }

            @Override
            public ExternalShellPublication externalShell() {
                return producer;
            }
        };
        try (var broker = new RuntimeBrokerService(id -> completedFuture(externalShellScope), startup, transport,
                bindings, sessions, executions, "broker", Duration.ofMinutes(1), Duration.ofMinutes(1), verifier)) {
            var evidence = broker.requireDeploymentEvidence(TARGET);
            var boundaries = Instant.now().plusSeconds(600);
            evidence.replace(1, new Snapshot(TARGET, boundaries, boundaries));
            broker.warm("harness").toCompletableFuture().join();
            broker.acquire("harness", "session", "bootstrap").toCompletableFuture().join();
            var payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"pwd\"}}";
            var digest = "sha256:" + org.apache.commons.codec.digest.DigestUtils.sha256Hex(payload);
            Map<String, Object> reference = Map.of("sessionId", "session", "promptId", "prompt", "callId", "call",
                    "argsDigest", "sha256:" + "a".repeat(64));
            var prepared = broker.prepareExecution("harness", "session", "key", reference, digest, "pub-1")
                    .toCompletableFuture().join();
            current.set(prepared);
            var started = broker.startExecution("harness", "session", prepared.getExecutionCallId(),
                    payload, "pub-1", "token").toCompletableFuture().join();
            assertTrue(discarded.get());
            assertEquals("not_started", started.getExecutionStatus());
            verify(transport, never()).executeV3(any(), any(), any(), any(), any());
        }
    }

    @Test
    void publicationInstallKeepsTheChannelWhenUnknownExecutionIsCancelled() {
        stubAttestation();
        when(transport.acquire(any(), any())).thenReturn(completedFuture(null));
        var source = source();
        var bindings = new JdbcRuntimeBindingRepository(source,
                new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var startup = new Provider("external-workspace");
        var externalShellScope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST, "session");
        var current = new AtomicReference<ToolExecutionRecord>();
        var discarded = new AtomicBoolean();
        var producer = new ExternalShellPublication() {
            @Override
            public CompletionStage<String> begin(RuntimeLease lease, RuntimeBindingRecord binding,
                    ToolExecutionRecord execution, RuntimePublicationGrant grant) {
                var record = executions.findByExecutionCallId(current.get().getExecutionCallId());
                var claimed = executions.claimDispatch(record.getExecutionCallId(), "broker",
                        Duration.ofMinutes(1));
                assertNotNull(claimed);
                var unknown = executions.compareAndSet(claimed, claimed.withUnknown(), "broker",
                        claimed.getDispatchGeneration());
                assertNotNull(unknown);
                var cancelled = executions.requestCancel(unknown.getExecutionCallId(), unknown.getVersion());
                assertNotNull(cancelled);
                assertTrue(cancelled.isCancelRequested());
                return completedFuture("channel");
            }

            @Override
            public CompletionStage<Void> renew(RuntimeLease lease, RuntimeBindingRecord binding,
                    RuntimePublicationGrant grant, String channelId) {
                return completedFuture(null);
            }

            @Override
            public CompletionStage<Void> drain(RuntimeLease lease, RuntimeBindingRecord binding,
                    ToolExecutionRecord execution, RuntimePublicationGrant grant,
                    String channelId, Map<String, Object> result) {
                return completedFuture(null);
            }

            @Override
            public CompletionStage<Void> discard(RuntimeLease lease, RuntimeBindingRecord binding,
                    ToolExecutionRecord execution, RuntimePublicationGrant grant) {
                discarded.set(true);
                return completedFuture(null);
            }
        };
        var verifier = new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                    String publicationId, String token) {
                return new RuntimePublicationGrant(publicationId, token, "https://publisher.test",
                        Map.of("sessionKey", Map.of("tenantId", "tenant", "sessionId", "managed"),
                                "turnId", "prompt", "executionCallId", execution.getExecutionCallId(),
                                "bindingGeneration", "1"));
            }

            @Override
            public ExternalShellPublication externalShell() {
                return producer;
            }
        };
        try (var broker = new RuntimeBrokerService(id -> completedFuture(externalShellScope), startup, transport,
                bindings, sessions, executions, "broker", Duration.ofMinutes(1), Duration.ofMinutes(1), verifier)) {
            var evidence = broker.requireDeploymentEvidence(TARGET);
            var boundaries = Instant.now().plusSeconds(600);
            evidence.replace(1, new Snapshot(TARGET, boundaries, boundaries));
            broker.warm("harness").toCompletableFuture().join();
            broker.acquire("harness", "session", "bootstrap").toCompletableFuture().join();
            var payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"pwd\"}}";
            var digest = "sha256:" + org.apache.commons.codec.digest.DigestUtils.sha256Hex(payload);
            Map<String, Object> reference = Map.of("sessionId", "session", "promptId", "prompt", "callId", "call",
                    "argsDigest", "sha256:" + "a".repeat(64));
            var prepared = broker.prepareExecution("harness", "session", "key", reference, digest, "pub-1")
                    .toCompletableFuture().join();
            current.set(prepared);
            var started = broker.startExecution("harness", "session", prepared.getExecutionCallId(),
                    payload, "pub-1", "token").toCompletableFuture().join();
            assertFalse(discarded.get());
            assertEquals(ToolExecutionRecord.State.UNKNOWN, started.getState());
            assertTrue(started.isCancelRequested());
            verify(transport, never()).executeV3(any(), any(), any(), any(), any());
        }
    }

    @Test
    void expiredSnapshotStaysWithdrawnIfClockMovesBack() {
        try (var broker = service(provider)) {
            var evidence = broker.requireDeploymentEvidence(TARGET);
            evidence.replace(1, VALID);
            when(clock.instant()).thenReturn(END);
            denied(broker.warm("harness"));
            when(clock.instant()).thenReturn(START);
            denied(broker.warm("harness"));
            evidence.replace(2, VALID);
            assertEquals(RuntimeBindingRecord.State.READY,
                    broker.warm("harness").toCompletableFuture().join().getState());
            assertEquals(1, creations.get());
        }
    }

    @Test
    void evidenceLapseBeforeEnsureResourceDeniesDurableCreation() {
        var startup = new Provider("external-workspace");
        try (var broker = service(startup, managedScope)) {
            startup.evidence = broker.requireDeploymentEvidence(TARGET);
            startup.evidence.replace(1, VALID);
            when(clock.instant()).thenReturn(START, START, START, END);
            denied(broker.warm("harness"));
            assertEquals(0, startup.ensures);
            var pending = broker.findBindingForHarnessSession("tenant", "harness").toCompletableFuture().join();
            assertEquals(RuntimeBindingRecord.State.PROVISIONING, pending.getState());
            assertNotNull(pending.getProvisionSeed());
            assertNull(pending.getResourceHandle());
        }
    }

    @Test
    void mcpDefinitionsRechecksEvidenceAfterReconcile() {
        stubAttestation();
        when(transport.acquire(any(), any())).thenReturn(completedFuture(null));
        var source = source();
        var firstStartup = new Provider("external-workspace");
        try (var first = service(firstStartup, managedScope, source)) {
            first.warm("harness").toCompletableFuture().join();
            first.acquire("harness", "session", "bootstrap").toCompletableFuture().join();
        }
        var secondStartup = new Provider("external-workspace");
        secondStartup.revokeOnReconcile = true;
        try (var second = service(secondStartup, managedScope, source)) {
            secondStartup.evidence = second.requireDeploymentEvidence(TARGET);
            secondStartup.evidence.replace(1, VALID);
            denied(second.mcpDefinitions("harness", "session"));
            verify(transport, never()).mcpDefinitions(any());
            assertEquals(1, secondStartup.reconciles);
        }
    }

    @Test
    void extensionControlRechecksEvidenceAfterReconcile() {
        stubAttestation();
        when(transport.extensionControl(any(), any(), any()))
                .thenReturn(completedFuture(Map.of("state", "active")));
        var source = source();
        var firstStartup = new Provider("external-workspace");
        RuntimeBindingRecord saved;
        try (var first = service(firstStartup, extensionScope, source)) {
            saved = first.warm("harness").toCompletableFuture().join();
        }
        var secondStartup = new Provider("external-workspace");
        secondStartup.revokeOnReconcile = true;
        try (var second = service(secondStartup, extensionScope, source)) {
            secondStartup.evidence = second.requireDeploymentEvidence(TARGET);
            secondStartup.evidence.replace(1, VALID);
            var ordinary = Map.<String, Object>of("kind", "extension-skill-candidates",
                    "operationId", "550e8400-e29b-41d4-a716-446655440000");
            denied(second.extensionControl("harness", saved.getBindingId(), saved.getGeneration(), ordinary));
            verify(transport, never()).extensionControl(any(), any(), any());
            assertEquals(1, secondStartup.reconciles);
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

    private final class Provider implements RuntimeProvisioner {
        private final String kind;
        private DeploymentEvidence evidence;
        private int revokeReserveAt;
        private long reserveRevokeVersion = 2;
        private boolean revokeOnEnsure;
        private boolean revokeOnConfirm;
        private boolean revokeOnReconcile;
        private boolean failStart;
        private boolean failProvision;
        private int reserves;
        private int ensures;
        private int starts;
        private int stops;
        private int reconciles;
        private String ensuredSeedId;
        private RuntimeResourceHandle handle;
        private RuntimeProvisionSeed startedSeed;

        Provider(String kind) {
            this.kind = kind;
        }

        @Override
        public String kind() {
            return kind;
        }

        @Override
        public RuntimeProvisionRequest createRequest(RuntimeScope scope, String isolationKey) {
            String storage = "static".equals(kind) || "legacy".equals(kind) ? null : scope.getWorkspaceId();
            return new RuntimeProvisionRequest(scope, isolationKey, kind, storage);
        }

        @Override
        public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
            starts++;
            if (failProvision) {
                return failedFuture(new RuntimeBrokerException(500, "runtime_static_failed",
                        "Static provisioning failed", false));
            }
            return completedFuture(new RuntimeLease("runtime", URI.create("http://127.0.0.1:4000"),
                    "test", "lease", 1));
        }

        @Override
        public CompletionStage<Void> confirm(RuntimeProvisionRequest request, RuntimeLease lease) {
            if (revokeOnConfirm) {
                evidence.replace(2, null);
            }
            return completedFuture(null);
        }

        @Override
        public void reserveResource(RuntimeBindingRecord binding) {
            reserves++;
            if (reserves == revokeReserveAt) {
                evidence.replace(reserveRevokeVersion, null);
            }
        }

        @Override
        public RuntimeProvisioner drainProvisioner(RuntimeBindingRecord binding) {
            return this;
        }

        @Override
        public CompletionStage<RuntimeResourceHandle> ensureResource(RuntimeProvisionRequest request,
                RuntimeProvisionSeed seed, RuntimeResourceHandle knownHandle) {
            ensures++;
            if (ensuredSeedId == null) {
                ensuredSeedId = seed.getProvisionRequestId();
            }
            assertEquals(ensuredSeedId, seed.getProvisionRequestId());
            if (knownHandle != null) {
                assertEquals(handle, knownHandle);
                return completedFuture(handle);
            }
            handle = new RuntimeResourceHandle(kind, 1, Map.of("provider", kind));
            if (revokeOnEnsure && ensures == 1) {
                evidence.replace(2, null);
            }
            return completedFuture(handle);
        }

        @Override
        public CompletionStage<ProvisionedRuntime> provisionAttested(RuntimeProvisionRequest request,
                RuntimeProvisionSeed seed) {
            starts++;
            startedSeed = seed;
            if (failStart) {
                return failedFuture(new RuntimeBrokerException(503, "runtime_external_unavailable",
                        "Startup outcome is unknown", true));
            }
            var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:4000"),
                    seed.getToken(), seed.getLeaseId(), seed.getEpoch());
            var attestation = new RuntimeAttestation(lease.getRuntimeInstanceId(), seed.getGatewayIncarnation(),
                    lease.getLeaseId(), lease.getEpoch(), request.getScope(), seed.getProvisionRequestId(),
                    request.getStorageId());
            return completedFuture(new ProvisionedRuntime(lease, attestation));
        }

        @Override
        public boolean supportsStartupRecovery(RuntimeResourceHandle candidate) {
            return candidate != null && kind.equals(candidate.getKind());
        }

        @Override
        public CompletionStage<RuntimeObservation> reconcile(RuntimeProvisionRequest request,
                RuntimeProvisionSeed seed, RuntimeResourceHandle resourceHandle, RuntimeLease lastLease) {
            reconciles++;
            if (revokeOnReconcile) {
                evidence.replace(2, null);
            }
            return completedFuture(RuntimeObservation.ready(resourceHandle, URI.create("http://127.0.0.1:4000"),
                    seed.getProvisionalRuntimeId(), seed.getLeaseId(), seed.getEpoch()));
        }

        @Override
        public boolean supportsDrainedStop() {
            return "external-workspace".equals(kind);
        }

        @Override
        public CompletionStage<RuntimeDrainReceipt> stopDrained(RuntimeBindingRecord binding) {
            stops++;
            return completedFuture(new RuntimeDrainReceipt(binding.getBindingId(), binding.getGeneration(),
                    binding.getProvisionSeed().getProvisionRequestId(), binding.getResourceHandle(),
                    clock.instant()));
        }
    }

    private static void denied(CompletionStage<?> operation) {
        var failure = assertThrows(CompletionException.class, () -> operation.toCompletableFuture().join());
        assertEquals("runtime_deployment_evidence_required",
                assertInstanceOf(RuntimeBrokerException.class, failure.getCause()).getCode());
    }

    private static void failsWithCode(CompletionStage<?> operation, String code) {
        var failure = assertThrows(CompletionException.class, () -> operation.toCompletableFuture().join());
        assertEquals(code, assertInstanceOf(RuntimeBrokerException.class, failure.getCause()).getCode());
    }
}
