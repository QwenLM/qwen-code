package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationGrant;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationVerifier;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.SessionContext;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalShellPublication;
import org.apache.commons.codec.digest.DigestUtils;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import java.net.ConnectException;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;
import javax.sql.DataSource;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.nullable;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

/** Focused unit regressions for RuntimeTermination ownership scoping, session eviction, rate-limit expiry and polling. */
class RuntimeTerminationTest {
    private static final String OWNER_UNAVAILABLE = "managed_extension_owner_unavailable";
    private static final String RUNTIME_LOST = "runtime_broker_runtime_lost";

    @Test
    void extensionControlRefusesForeignTerminatedAndLostBindingsWithoutAskingProvider() {
        DataSource source = h2();
        ManagedSchema.initialize(source);
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);

        RuntimeScope scopeA = new RuntimeScope("tenant-a", "workspace-a", "1", "/workspace-a",
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "workspace");
        RuntimeScope scopeB = new RuntimeScope("tenant-b", "workspace-b", "1", "/workspace-b",
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "workspace");
        RuntimeProvisionRequest requestA = new RuntimeProvisionRequest(scopeA, null,
                RuntimeProviderKinds.EXTERNAL_WORKSPACE, "workspace-a");
        RuntimeBindingRecord created = bindings.findOrCreate(requestA);
        RuntimeBindingRecord claimed = bindings.claimOperation(created.getBindingId(), "seed", Duration.ofMinutes(1));
        RuntimeProvisionSeed seedA = claimed.getProvisionSeed();
        RuntimeResourceHandle handleA = new RuntimeResourceHandle(RuntimeProviderKinds.EXTERNAL_WORKSPACE, 1,
                Map.of("identity", "id-a", "provider", Map.of("requestId", seedA.getProvisionRequestId())));
        RuntimeLease leaseA = new RuntimeLease(seedA.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:21001"),
                seedA.getToken(), seedA.getLeaseId(), seedA.getEpoch());
        Instant now = Instant.now();
        RuntimeBindingRecord ready = bindings.compareAndSet(claimed, claimed
                .withAttestation(leaseA, handleA, now, now)
                .withState(RuntimeBindingRecord.State.READY, leaseA, now));
        RuntimeBindingRecord lost = bindings.compareAndSet(ready,
                ready.withState(RuntimeBindingRecord.State.LOST, leaseA, now));
        bindings.releaseOperation(lost.getBindingId(), "seed", lost.getOperationGeneration());
        RuntimeBindingRecord foreignLost = bindings.findById(lost.getBindingId());
        assertNotNull(foreignLost);
        assertEquals(RuntimeBindingRecord.State.LOST, foreignLost.getState());

        AtomicInteger providerAsks = new AtomicInteger();
        RuntimeProvisioner provisioner = mock(RuntimeProvisioner.class);
        when(provisioner.kind()).thenReturn(RuntimeProviderKinds.EXTERNAL_WORKSPACE);
        when(provisioner.supportsKind(RuntimeProviderKinds.EXTERNAL_WORKSPACE)).thenReturn(true);
        when(provisioner.supportsStartupRecovery(any())).thenReturn(true);
        when(provisioner.isTerminated(any())).thenAnswer(call -> {
            providerAsks.incrementAndGet();
            return CompletableFuture.completedFuture(true);
        });
        when(provisioner.reconcile(any(), any(), any(), any())).thenAnswer(call -> {
            providerAsks.incrementAndGet();
            return CompletableFuture.completedFuture(terminatedObservation(requestA, seedA, handleA));
        });
        when(provisioner.recoverResources(any())).thenReturn(CompletableFuture.completedFuture(null));
        RuntimeTransport transport = mock(RuntimeTransport.class);

        Map<String, Object> statusOp = Map.of("kind", "extension-status",
                "operationId", UUID.randomUUID().toString());
        try (var broker = new RuntimeBrokerService(
                harnessId -> CompletableFuture.completedFuture("harness-a".equals(harnessId) ? scopeA : scopeB),
                provisioner, transport, bindings, sessions, executions,
                "broker", Duration.ofMinutes(1), Duration.ofMinutes(1))) {
            RuntimeBrokerException unknown = refusal(broker.extensionControl("harness-b", "missing-binding", 1L, statusOp));
            assertEquals(409, unknown.getStatusCode());
            assertEquals(OWNER_UNAVAILABLE, unknown.getCode());
            assertFalse(unknown.isRetryable());

            RuntimeBrokerException foreignLostError = refusal(broker.extensionControl(
                    "harness-b", foreignLost.getBindingId(), foreignLost.getGeneration(), statusOp));
            assertEquals(unknown.getStatusCode(), foreignLostError.getStatusCode());
            assertEquals(unknown.getCode(), foreignLostError.getCode());
            assertFalse(foreignLostError.isRetryable());
            assertEquals(0, providerAsks.get());
            RuntimeBindingRecord untouched = bindings.findById(foreignLost.getBindingId());
            assertEquals(RuntimeBindingRecord.State.LOST, untouched.getState());
            assertEquals(foreignLost.getVersion(), untouched.getVersion());
            assertEquals(foreignLost.getOperationOwner(), untouched.getOperationOwner());

            RuntimeBindingRecord released = join(broker.recoverBinding(
                    foreignLost.getBindingId(), foreignLost.getGeneration()));
            assertEquals(RuntimeBindingRecord.State.RELEASED, released.getState());
            assertTrue(released.isWorkerTerminated());
            providerAsks.set(0);

            RuntimeBrokerException foreignReleasedError = refusal(broker.extensionControl(
                    "harness-b", released.getBindingId(), released.getGeneration(), statusOp));
            assertEquals(409, foreignReleasedError.getStatusCode());
            assertEquals(OWNER_UNAVAILABLE, foreignReleasedError.getCode());
            assertFalse(foreignReleasedError.isRetryable());
            assertEquals(0, providerAsks.get());

            RuntimeBrokerException wrongGeneration = refusal(broker.extensionControl(
                    "harness-a", released.getBindingId(), released.getGeneration() + 1, statusOp));
            assertEquals(409, wrongGeneration.getStatusCode());
            assertEquals(OWNER_UNAVAILABLE, wrongGeneration.getCode());
            assertFalse(wrongGeneration.isRetryable());

            RuntimeBrokerException ownerLost = refusal(broker.extensionControl(
                    "harness-a", released.getBindingId(), released.getGeneration(), statusOp));
            assertEquals(503, ownerLost.getStatusCode());
            assertEquals(RUNTIME_LOST, ownerLost.getCode());
            assertTrue(ownerLost.isRetryable());
        }
    }

    @Test
    void orReleasedEvictsOnlyTheTerminatedGenerationContext() {
        RuntimeScope scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(scope, null,
                RuntimeProviderKinds.EXTERNAL_WORKSPACE, "workspace");
        RuntimeProvisionSeed oldSeed = new RuntimeProvisionSeed("req-1", "rt-1", "inc-1", "lease-1", 1, "token-1");
        RuntimeProvisionSeed newSeed = new RuntimeProvisionSeed("req-2", "rt-2", "inc-2", "lease-2", 1, "token-2");
        RuntimeResourceHandle handle = new RuntimeResourceHandle(RuntimeProviderKinds.EXTERNAL_WORKSPACE, 1,
                Map.of("identity", "id-1", "provider", Map.of("requestId", "req-1")));
        RuntimeLease oldLease = new RuntimeLease("rt-1", URI.create("http://127.0.0.1:21001"), "token-1", "lease-1", 1);
        RuntimeLease newLease = new RuntimeLease("rt-2", URI.create("http://127.0.0.1:21002"), "token-2", "lease-2", 1);

        RuntimeObservation obs = terminatedObservation(request, oldSeed, handle);
        Instant now = Instant.now();
        RuntimeBindingRecord terminated = new RuntimeBindingRecord("b-old", request, oldSeed, 1,
                RuntimeBindingRecord.State.RELEASED, oldLease, handle, 1, false, null, null, 0,
                2, now, now, now, obs.getLossEvidence(), obs.getStopEvidence());
        RuntimeBindingRecord successor = new RuntimeBindingRecord("b-new", request, newSeed, 2,
                RuntimeBindingRecord.State.READY, newLease, handle, 1, false, null, null, 0,
                1, now, now, now, null, null);

        RuntimeSession session = new RuntimeSession("h1", "rs-1", "bootstrap", scope);
        RuntimeSessionRecord persisted = new RuntimeSessionRecord(session, terminated.getBindingId(),
                terminated.getGeneration(), RuntimeSessionRecord.State.READY, 1, Instant.now());

        var bindingRepository = mock(com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository.class);
        var sessionRepository = mock(com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository.class);
        var provisioner = mock(RuntimeProvisioner.class);
        var provisioning = mock(RuntimeBindingProvisioning.class);
        var scheduler = mock(ScheduledExecutorService.class);
        when(bindingRepository.findById(terminated.getBindingId())).thenReturn(terminated);
        when(sessionRepository.findHistorical("tenant", "h1", "rs-1")).thenReturn(persisted);

        var registry = new RuntimeBindingRegistry(bindingRepository, provisioner, sessionRepository,
                id -> CompletableFuture.completedFuture(scope), "broker", Duration.ofMinutes(1), Clock.systemUTC());
        var termination = new RuntimeTermination(bindingRepository, registry, provisioning, provisioner, scheduler);

        CompletableFuture<SessionContext> oldContext = CompletableFuture.completedFuture(
                new SessionContext(session, terminated, oldLease));
        registry.registerSession("rs-1", oldContext);
        assertTrue(join(termination.orReleased(
                CompletableFuture.failedFuture(new RuntimeBrokerException(409, "conflict", "gone", false)),
                "h1", "rs-1")));
        assertNull(registry.session("rs-1"));

        CompletableFuture<SessionContext> successorContext = CompletableFuture.completedFuture(
                new SessionContext(session, successor, newLease));
        registry.registerSession("rs-1", successorContext);
        assertTrue(join(termination.orReleased(
                CompletableFuture.failedFuture(new RuntimeBrokerException(409, "conflict", "gone", false)),
                "h1", "rs-1")));
        assertSame(successorContext, registry.session("rs-1"));
    }

    @Test
    void workerFailedAsksAgainAfterAskIntervalExpires() {
        RuntimeScope scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(scope, null,
                RuntimeProviderKinds.EXTERNAL_WORKSPACE, "workspace");
        RuntimeProvisionSeed seed = new RuntimeProvisionSeed("req-1", "rt-1", "inc-1", "lease-1", 1, "token-1");
        RuntimeResourceHandle handle = new RuntimeResourceHandle(RuntimeProviderKinds.EXTERNAL_WORKSPACE, 1,
                Map.of("identity", "id-1", "provider", Map.of("requestId", "req-1")));
        RuntimeLease lease = new RuntimeLease("rt-1", URI.create("http://127.0.0.1:21001"), "token-1", "lease-1", 1);
        Instant now = Instant.now();
        RuntimeBindingRecord active = new RuntimeBindingRecord("b-1", request, seed, 1,
                RuntimeBindingRecord.State.READY, lease, handle, 1, false, null, null, 0,
                1, now, now, now, null, null);

        var bindingRepository = mock(com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository.class);
        var provisioner = mock(RuntimeProvisioner.class);
        var provisioning = mock(RuntimeBindingProvisioning.class);
        var scheduler = mock(ScheduledExecutorService.class);
        when(bindingRepository.findById("b-1")).thenReturn(active);
        when(provisioner.isTerminated(active)).thenReturn(CompletableFuture.completedFuture(false));

        AtomicReference<Runnable> expiry = new AtomicReference<>();
        AtomicLong scheduledDelay = new AtomicLong(-1L);
        when(scheduler.schedule(any(Runnable.class), anyLong(), any(TimeUnit.class))).thenAnswer(call -> {
            expiry.set(call.getArgument(0));
            scheduledDelay.set(call.<TimeUnit>getArgument(2).toMillis(call.getArgument(1)));
            return null;
        });

        var termination = new RuntimeTermination(bindingRepository, null, provisioning, provisioner, scheduler);
        termination.workerFailed("b-1");
        termination.workerFailed("b-1");
        termination.workerFailed("b-1");
        verify(provisioner, times(1)).isTerminated(active);
        assertEquals(RuntimeTermination.ASK_INTERVAL.toMillis(), scheduledDelay.get());
        assertNotNull(expiry.get());

        expiry.get().run();
        termination.workerFailed("b-1");
        verify(provisioner, times(2)).isTerminated(active);
    }

    @Test
    void statusPollFailureAsksProviderAndAbandonsRunningCallWithoutCancel() {
        DataSource source = h2();
        ManagedSchema.initialize(source);
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);

        RuntimeScope scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "workspace");
        RuntimeProvisionRequest expectedRequest = new RuntimeProvisionRequest(scope, null,
                RuntimeProviderKinds.EXTERNAL_WORKSPACE, "workspace");
        RuntimeResourceHandle handle = new RuntimeResourceHandle(RuntimeProviderKinds.EXTERNAL_WORKSPACE, 1,
                Map.of("identity", "id-poll", "provider", Map.of("requestId", "req-poll")));
        AtomicBoolean terminated = new AtomicBoolean(false);
        AtomicInteger statusPolls = new AtomicInteger();

        RuntimeProvisioner provisioner = mock(RuntimeProvisioner.class);
        when(provisioner.kind()).thenReturn(RuntimeProviderKinds.EXTERNAL_WORKSPACE);
        when(provisioner.supportsKind(RuntimeProviderKinds.EXTERNAL_WORKSPACE)).thenReturn(true);
        when(provisioner.createRequest(any(), nullable(String.class))).thenReturn(expectedRequest);
        when(provisioner.createRequest(any(), nullable(String.class), nullable(String.class))).thenReturn(expectedRequest);
        when(provisioner.ensureResource(any(), any(), nullable(RuntimeResourceHandle.class)))
                .thenReturn(CompletableFuture.completedFuture(handle));
        when(provisioner.recoverResources(any())).thenReturn(CompletableFuture.completedFuture(null));
        when(provisioner.provisionAttested(any(), any())).thenAnswer(call -> {
            RuntimeProvisionSeed seed = call.getArgument(1);
            RuntimeLease lease = new RuntimeLease(
                    seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:21099"),
                    seed.getToken(), seed.getLeaseId(), seed.getEpoch());
            return CompletableFuture.completedFuture(new RuntimeProvisioner.ProvisionedRuntime(lease, null));
        });
        when(provisioner.confirm(any(), any())).thenReturn(CompletableFuture.completedFuture(null));
        when(provisioner.isUsable(any())).thenReturn(true);
        when(provisioner.supportsStartupRecovery(any())).thenReturn(true);
        when(provisioner.isTerminated(any())).thenAnswer(call -> CompletableFuture.completedFuture(terminated.get()));
        when(provisioner.reconcile(any(), any(), any(), any())).thenAnswer(call -> {
            RuntimeProvisionRequest req = call.getArgument(0);
            RuntimeProvisionSeed seed = call.getArgument(1);
            RuntimeResourceHandle h = call.getArgument(2);
            return CompletableFuture.completedFuture(terminated.get()
                    ? terminatedObservation(req, seed, h) : RuntimeObservation.unknown(h));
        });

        RuntimeTransport transport = mock(RuntimeTransport.class);
        when(transport.attest(any(), any(), any())).thenAnswer(call -> {
            RuntimeLease lease = call.getArgument(0);
            RuntimeProvisionRequest req = call.getArgument(1);
            RuntimeProvisionSeed seed = call.getArgument(2);
            return CompletableFuture.completedFuture(new RuntimeAttestation(lease.getRuntimeInstanceId(),
                    seed.getGatewayIncarnation(), lease.getLeaseId(), lease.getEpoch(), req.getScope(),
                    seed.getProvisionRequestId(), req.getStorageId()));
        });
        when(transport.acquire(any(), any())).thenReturn(CompletableFuture.completedFuture(null));
        when(transport.executeV3(any(), any(), any(), any(), any()))
                .thenReturn(CompletableFuture.completedFuture(Map.of("state", "executing")));
        when(transport.statusV3(any(), any(), any(), anyLong())).thenAnswer(call -> {
            statusPolls.incrementAndGet();
            if (terminated.get()) {
                return CompletableFuture.failedFuture(new RuntimeBrokerException(503, "managed_runtime_unavailable",
                        "Managed Runtime request failed.", true, new ConnectException("Connection refused")));
            }
            return CompletableFuture.completedFuture(Map.of("state", "executing"));
        });

        ExternalShellPublication externalShell = mock(ExternalShellPublication.class);
        when(externalShell.begin(any(), any(), any(), any())).thenReturn(CompletableFuture.completedFuture("chan-1"));
        when(externalShell.renew(any(), any(), any(), anyString())).thenReturn(CompletableFuture.completedFuture(null));
        RuntimePublicationVerifier verifier = new RuntimePublicationVerifier() {
            @Override
            public RuntimePublicationGrant verify(ToolExecutionRecord execution, String publicationId, String token) {
                return new RuntimePublicationGrant(publicationId, token, "http://127.0.0.1:21098/pub",
                        Map.of("sessionKey", Map.of("tenantId", "tenant", "sessionId", "s1"),
                                "turnId", "turn-1", "executionCallId", execution.getExecutionCallId(),
                                "bindingGeneration", Long.toString(execution.getRuntimeGeneration())));
            }

            @Override
            public ExternalShellPublication externalShell() {
                return externalShell;
            }
        };

        try (var broker = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(scope),
                provisioner, transport, bindings, sessions, executions,
                "broker", Duration.ofMinutes(1), Duration.ofMinutes(1), verifier)) {
            RuntimeSessionRecord acquired = join(broker.acquire("s1", "rs-1", "bootstrap"));
            String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"sleep 60\"}}";
            String digest = "sha256:" + DigestUtils.sha256Hex(payload.getBytes(StandardCharsets.UTF_8));
            Map<String, Object> reference = Map.of("sessionId", "rs-1", "promptId", "turn-1",
                    "callId", "call-poll", "argsDigest", digest);
            ToolExecutionRecord prepared = join(broker.prepareExecution(
                    "s1", "rs-1", "idem-poll", reference, digest, "pub-1"));
            join(broker.startExecution("s1", "rs-1", prepared.getExecutionCallId(), payload, "pub-1", "pub-token"));

            await(() -> statusPolls.get() >= 1);
            terminated.set(true);

            await(() -> bindings.findById(acquired.getBindingId()).getState()
                    == RuntimeBindingRecord.State.RELEASED);
            RuntimeBindingRecord released = bindings.findById(acquired.getBindingId());
            assertEquals(RuntimeRecoveryEvidence.PROVIDER_TERMINATION, released.getStopEvidence().source());
            assertEquals(ToolExecutionRecord.State.ABANDONED,
                    executions.findByExecutionCallId(prepared.getExecutionCallId()).getState());
        }
    }

    @Test
    void evidenceRefusalDoesNotProbeTerminatedWorker() {
        var bindings = mock(RuntimeBindingRepository.class);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null,
                RuntimeProviderKinds.EXTERNAL_WORKSPACE, "workspace");
        var binding = mock(RuntimeBindingRecord.class);
        when(binding.isActive()).thenReturn(true);
        when(binding.getBindingId()).thenReturn("binding-1");
        when(binding.getRequest()).thenReturn(request);
        when(bindings.findById("binding-1")).thenReturn(binding);
        var provisioner = mock(RuntimeProvisioner.class);
        var scheduler = mock(ScheduledExecutorService.class);
        var termination = new RuntimeTermination(bindings, mock(RuntimeBindingRegistry.class),
                mock(RuntimeBindingProvisioning.class), provisioner, scheduler);
        var refusal = RuntimeBrokerSupport.unavailable("runtime_deployment_evidence_required",
                "Current Runtime deployment evidence is required", new DeploymentEvidence.AdmissionDenied());
        var failure = refusal(termination.orLost(
                CompletableFuture.failedFuture(new CompletionException(refusal)),
                () -> CompletableFuture.completedFuture(binding)));
        assertEquals("runtime_deployment_evidence_required", failure.getCode());
        verify(bindings, never()).findById(any());
        verifyNoInteractions(provisioner, scheduler);
    }

    private static RuntimeObservation terminatedObservation(RuntimeProvisionRequest request,
            RuntimeProvisionSeed seed, RuntimeResourceHandle handle) {
        return RuntimeObservation.notFound(
                new RuntimeRecoveryEvidence("term-1", RuntimeRecoveryEvidence.Fact.JOURNAL_LOST,
                        RuntimeRecoveryEvidence.PROVIDER_TERMINATION, Instant.now(), request.getStorageId(),
                        seed.getProvisionRequestId(), seed.getProvisionalRuntimeId(),
                        seed.getGatewayIncarnation(), seed.getLeaseId(), seed.getEpoch(), handle),
                new RuntimeRecoveryEvidence("term-1", RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED,
                        RuntimeRecoveryEvidence.PROVIDER_TERMINATION, Instant.now(), request.getStorageId(),
                        seed.getProvisionRequestId(), seed.getProvisionalRuntimeId(),
                        seed.getGatewayIncarnation(), seed.getLeaseId(), seed.getEpoch(), handle));
    }

    private static void await(BooleanSupplier done) {
        long deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos();
        while (!done.getAsBoolean()) {
            assertTrue(System.nanoTime() < deadline, "The expected state did not arrive");
            try {
                Thread.sleep(20);
            } catch (InterruptedException error) {
                throw new AssertionError(error);
            }
        }
    }

    private static <T> T join(CompletionStage<T> stage) {
        try {
            return stage.toCompletableFuture().join();
        } catch (CompletionException error) {
            throw error.getCause() instanceof RuntimeBrokerException failure ? failure : error;
        }
    }

    private static RuntimeBrokerException refusal(CompletionStage<?> stage) {
        return assertThrows(RuntimeBrokerException.class, () -> join(stage));
    }

    private static DataSource h2() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:runtime-termination-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        return source;
    }
}
