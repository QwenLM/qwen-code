package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.DelegatingBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryContract;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.net.URI;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class RuntimeRecoveryFenceTest {
    private static final RuntimeScope SCOPE =
            new RuntimeScope(
                    "tenant-fence",
                    "workspace-fence",
                    "generation-fence",
                    "/workspace",
                    WorkspaceExecutionProfile.CAPABILITY_DIGEST,
                    "session");

    @Test
    void fencesAdmissionBeforeCheckingActiveExecutions() throws Exception {
        JdbcDataSource source = newDataSource("recovery-fence");
        JdbcRuntimeBindingRepository nativeBindings = nativeBindings(source);
        JdbcRuntimeSessionRepository sessions = new JdbcRuntimeSessionRepository(source);
        JdbcToolExecutionRepository executions =
                new JdbcToolExecutionRepository(source, nativeBindings);
        NativeAdmissionBindings bindings =
                new NativeAdmissionBindings(nativeBindings, sessions, executions);
        RuntimeRecoveryContract.Fixture fixture =
                new RuntimeRecoveryContract.Fixture(bindings, sessions, executions, "fence");
        bindings.releaseOperation(
                fixture.binding.getBindingId(),
                "recovery",
                fixture.binding.getOperationGeneration());

        AtomicBoolean armed = new AtomicBoolean(true);
        AtomicReference<Throwable> racingAdmissionFailure = new AtomicReference<>();
        ToolExecutionRepository hookedExecutions =
                (ToolExecutionRepository)
                        Proxy.newProxyInstance(
                                ToolExecutionRepository.class.getClassLoader(),
                                new Class<?>[] {ToolExecutionRepository.class},
                                (proxy, method, args) -> {
                                    if ("hasActiveByBinding".equals(method.getName())
                                            && armed.compareAndSet(true, false)) {
                                        boolean active =
                                                (boolean) invoke(method, executions, args);
                                        try {
                                            fixture.prepare("racing");
                                        } catch (Throwable failure) {
                                            racingAdmissionFailure.set(failure);
                                        }
                                        return active;
                                    }
                                    return invoke(method, executions, args);
                                });

        RuntimeProvisioner provisioner =
                new RuntimeProvisioner() {
                    @Override
                    public String kind() {
                        return "test-supervisor";
                    }

                    @Override
                    public CompletionStage<RuntimeLease> provision(
                            RuntimeProvisionRequest request) {
                        throw new AssertionError("Lost writer domain must not be reprovisioned");
                    }

                    @Override
                    public boolean requiresIdleBeforeLostRecovery() {
                        return true;
                    }

                    @Override
                    public boolean supportsStartupRecovery(RuntimeResourceHandle handle) {
                        return true;
                    }

                    @Override
                    public CompletionStage<RuntimeObservation> reconcile(
                            RuntimeProvisionRequest request,
                            RuntimeProvisionSeed seed,
                            RuntimeResourceHandle handle,
                            RuntimeLease lastLease) {
                        return CompletableFuture.completedFuture(
                                RuntimeObservation.notFound(
                                        RuntimeRecoveryContract.evidence(
                                                fixture.binding,
                                                RuntimeRecoveryEvidence.Fact.JOURNAL_LOST),
                                        RuntimeRecoveryContract.evidence(
                                                fixture.binding,
                                                RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED)));
                    }
                };
        try (RuntimeBrokerService service =
                new RuntimeBrokerService(
                        ignored -> CompletableFuture.completedFuture(SCOPE),
                        provisioner,
                        rejectingTransport(),
                        bindings,
                        sessions,
                        hookedExecutions,
                        "broker",
                        Duration.ofSeconds(5),
                        Duration.ofSeconds(5))) {
            RuntimeBindingRecord recovered =
                    service.recoverBinding(
                                    fixture.binding.getBindingId(),
                                    fixture.binding.getGeneration())
                            .toCompletableFuture()
                            .get(10, TimeUnit.SECONDS);
            assertEquals(RuntimeBindingRecord.State.RELEASED, recovered.getState());
        }

        assertNotNull(racingAdmissionFailure.get());
        RuntimeBrokerException refused =
                (RuntimeBrokerException) racingAdmissionFailure.get();
        assertEquals("runtime_admission_closed", refused.getCode());
        assertNull(executions.findByExecutionCallId(fixture.id + "racing"));
    }

    @Test
    void existingActiveExecutionBlocksBeforeEvidenceAndIsNotAbandoned() throws Exception {
        JdbcDataSource source = newDataSource("recovery-active-fence");
        JdbcRuntimeBindingRepository nativeBindings = nativeBindings(source);
        JdbcRuntimeSessionRepository sessions = new JdbcRuntimeSessionRepository(source);
        JdbcToolExecutionRepository executions =
                new JdbcToolExecutionRepository(source, nativeBindings);
        NativeAdmissionBindings bindings =
                new NativeAdmissionBindings(nativeBindings, sessions, executions);
        RuntimeRecoveryContract.Fixture fixture =
                new RuntimeRecoveryContract.Fixture(
                        bindings, sessions, executions, "fence-active");
        ToolExecutionRecord active = fixture.prepare("active");
        bindings.releaseOperation(
                fixture.binding.getBindingId(),
                "recovery",
                fixture.binding.getOperationGeneration());

        RuntimeProvisioner provisioner =
                new RuntimeProvisioner() {
                    @Override
                    public String kind() {
                        return "test-supervisor";
                    }

                    @Override
                    public CompletionStage<RuntimeLease> provision(
                            RuntimeProvisionRequest request) {
                        throw new AssertionError("Lost writer domain must not be reprovisioned");
                    }

                    @Override
                    public boolean requiresIdleBeforeLostRecovery() {
                        return true;
                    }

                    @Override
                    public boolean supportsStartupRecovery(RuntimeResourceHandle handle) {
                        return true;
                    }

                    @Override
                    public CompletionStage<RuntimeObservation> reconcile(
                            RuntimeProvisionRequest request,
                            RuntimeProvisionSeed seed,
                            RuntimeResourceHandle handle,
                            RuntimeLease lastLease) {
                        return CompletableFuture.completedFuture(
                                RuntimeObservation.notFound(
                                        RuntimeRecoveryContract.evidence(
                                                fixture.binding,
                                                RuntimeRecoveryEvidence.Fact.JOURNAL_LOST),
                                        null));
                    }
                };
        try (RuntimeBrokerService service =
                new RuntimeBrokerService(
                        ignored -> CompletableFuture.completedFuture(SCOPE),
                        provisioner,
                        rejectingTransport(),
                        bindings,
                        sessions,
                        executions,
                        "broker",
                        Duration.ofSeconds(5),
                        Duration.ofSeconds(5))) {
            CompletionException failure =
                    assertThrows(
                            CompletionException.class,
                            () ->
                                    service.recoverBinding(
                                                    fixture.binding.getBindingId(),
                                                    fixture.binding.getGeneration())
                                            .toCompletableFuture()
                                            .join());
            Throwable root = failure;
            while (root.getCause() != null
                    && !(root instanceof RuntimeBrokerException)) {
                root = root.getCause();
            }
            assertEquals(
                    "runtime_broker_recovery_blocked",
                    ((RuntimeBrokerException) root).getCode());
            assertEquals(
                    RuntimeBindingRecord.State.RECOVERY_BLOCKED,
                    nativeBindings.findById(fixture.binding.getBindingId()).getState());
            assertEquals(
                    ToolExecutionRecord.State.PREPARED,
                    executions.findByExecutionCallId(active.getExecutionCallId()).getState());
        }
    }

    @Test
    void synchronousRetryFailureCompletesAndAllowsReacquire() throws Exception {
        JdbcDataSource source = newDataSource("recovery-retry");
        JdbcRuntimeBindingRepository nativeBindings = nativeBindings(source);
        JdbcRuntimeSessionRepository sessions = new JdbcRuntimeSessionRepository(source);
        JdbcToolExecutionRepository executions =
                new JdbcToolExecutionRepository(source, nativeBindings);
        AtomicBoolean failFindOnce = new AtomicBoolean(false);
        RuntimeBindingRepository bindings =
                new DelegatingBindingRepository(nativeBindings) {
                    @Override
                    public RuntimeBindingRecord findOrCreate(RuntimeProvisionRequest request) {
                        if (failFindOnce.compareAndSet(true, false)) {
                            throw new RuntimeBrokerException(
                                    409,
                                    "runtime_admission_closed",
                                    "Harness Session is closed.",
                                    false);
                        }
                        return delegate.findOrCreate(request);
                    }
                };
        AtomicBoolean confirmFailedOnce = new AtomicBoolean(false);
        RuntimeProvisioner provisioner =
                new RuntimeProvisioner() {
                    @Override
                    public String kind() {
                        return "test-supervisor";
                    }

                    @Override
                    public CompletionStage<RuntimeLease> provision(
                            RuntimeProvisionRequest request) {
                        throw new AssertionError("Durable provision path required");
                    }

                    @Override
                    public CompletionStage<RuntimeResourceHandle> ensureResource(
                            RuntimeProvisionRequest request,
                            RuntimeProvisionSeed seed,
                            RuntimeResourceHandle knownHandle) {
                        return CompletableFuture.completedFuture(
                                new RuntimeResourceHandle(
                                        kind(),
                                        1,
                                        Map.of(
                                                "tenantId", request.getScope().getTenantId(),
                                                "workspaceId",
                                                        request.getScope().getWorkspaceId())));
                    }

                    @Override
                    public CompletionStage<RuntimeLease> provision(
                            RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
                        return CompletableFuture.completedFuture(
                                new RuntimeLease(
                                        seed.getProvisionalRuntimeId(),
                                        URI.create("http://127.0.0.1:2345"),
                                        seed.getToken(),
                                        seed.getLeaseId(),
                                        seed.getEpoch()));
                    }

                    @Override
                    public CompletionStage<Void> confirm(
                            RuntimeProvisionRequest request, RuntimeLease lease) {
                        if (confirmFailedOnce.compareAndSet(false, true)) {
                            failFindOnce.set(true);
                            return CompletableFuture.failedFuture(
                                    new RuntimeBrokerException(
                                            409,
                                            "managed_runtime_identity_conflict",
                                            "Runtime identity changed.",
                                            false));
                        }
                        return CompletableFuture.completedFuture(null);
                    }

                    @Override
                    public boolean canRetryFailedConfirm(RuntimeLease lease) {
                        return true;
                    }

                    @Override
                    public boolean replacesInvalidatedBinding() {
                        return true;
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
                        Instant now = Instant.now();
                        return CompletableFuture.completedFuture(
                                RuntimeObservation.notFound(
                                        new RuntimeRecoveryEvidence(
                                                "loss-" + UUID.randomUUID(),
                                                RuntimeRecoveryEvidence.Fact.JOURNAL_LOST,
                                                "test",
                                                now,
                                                "test-host/boot",
                                                seed.getProvisionRequestId(),
                                                seed.getProvisionalRuntimeId(),
                                                seed.getGatewayIncarnation(),
                                                seed.getLeaseId(),
                                                seed.getEpoch(),
                                                handle),
                                        new RuntimeRecoveryEvidence(
                                                "stop-" + UUID.randomUUID(),
                                                RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED,
                                                "test",
                                                now,
                                                "test-host/boot",
                                                seed.getProvisionRequestId(),
                                                seed.getProvisionalRuntimeId(),
                                                seed.getGatewayIncarnation(),
                                                seed.getLeaseId(),
                                                seed.getEpoch(),
                                                handle)));
                    }
                };
        RuntimeTransport transport =
                (RuntimeTransport)
                        Proxy.newProxyInstance(
                                RuntimeTransport.class.getClassLoader(),
                                new Class<?>[] {RuntimeTransport.class},
                                (proxy, method, args) -> {
                                    if ("attest".equals(method.getName())) {
                                        RuntimeLease lease = (RuntimeLease) args[0];
                                        RuntimeProvisionRequest request =
                                                (RuntimeProvisionRequest) args[1];
                                        RuntimeProvisionSeed seed = (RuntimeProvisionSeed) args[2];
                                        return CompletableFuture.completedFuture(
                                                new RuntimeAttestation(
                                                        lease.getRuntimeInstanceId(),
                                                        seed.getGatewayIncarnation(),
                                                        lease.getLeaseId(),
                                                        lease.getEpoch(),
                                                        request.getScope(),
                                                        seed.getProvisionRequestId(),
                                                        request.getStorageId()));
                                    }
                                    if ("acquire".equals(method.getName())) {
                                        return CompletableFuture.completedFuture(null);
                                    }
                                    if ("release".equals(method.getName())) {
                                        return CompletableFuture.completedFuture(null);
                                    }
                                    throw new AssertionError(
                                            "Unexpected transport call: " + method.getName());
                                });
        try (RuntimeBrokerService service =
                new RuntimeBrokerService(
                        ignored -> CompletableFuture.completedFuture(SCOPE),
                        provisioner,
                        transport,
                        bindings,
                        sessions,
                        executions,
                        "broker",
                        Duration.ofSeconds(5),
                        Duration.ofSeconds(5))) {
            RuntimeSessionRecord first =
                    service.acquire("harness", "runtime-1", "bootstrap")
                            .toCompletableFuture()
                            .get(10, TimeUnit.SECONDS);
            assertEquals(RuntimeSessionRecord.State.READY, first.getState());

            ExecutionException retryFailure =
                    assertThrows(
                            ExecutionException.class,
                            () ->
                                    service.acquire("harness", "runtime-2", "continuation")
                                            .toCompletableFuture()
                                            .get(5, TimeUnit.SECONDS));
            Throwable root = retryFailure;
            while (root.getCause() != null
                    && !(root instanceof RuntimeBrokerException)) {
                root = root.getCause();
            }
            assertTrue(root instanceof RuntimeBrokerException);
            assertEquals(
                    "runtime_admission_closed", ((RuntimeBrokerException) root).getCode());
            assertFalse(failFindOnce.get());

            RuntimeSessionRecord reacquired =
                    service.acquire("harness", "runtime-2", "continuation")
                            .toCompletableFuture()
                            .get(15, TimeUnit.SECONDS);
            assertEquals(RuntimeSessionRecord.State.READY, reacquired.getState());
            assertTrue(reacquired.getRuntimeGeneration() > first.getRuntimeGeneration());
        }
    }

    @Test
    void confirmFailureFailsClosedWithoutInfiniteRetryWhenInvalidationThrows() throws Exception {
        JdbcDataSource source = newDataSource("recovery-confirm-throw");
        JdbcRuntimeBindingRepository nativeBindings = nativeBindings(source);
        JdbcRuntimeSessionRepository sessions = new JdbcRuntimeSessionRepository(source);
        JdbcToolExecutionRepository executions =
                new JdbcToolExecutionRepository(source, nativeBindings);
        AtomicBoolean throwOnClaim = new AtomicBoolean(false);
        AtomicInteger confirmCalls = new AtomicInteger();
        RuntimeBindingRepository bindings =
                new DelegatingBindingRepository(nativeBindings) {
                    @Override
                    public RuntimeBindingRecord claimOperation(
                            String bindingId, String owner, Duration leaseDuration) {
                        if (throwOnClaim.get()) {
                            throw new IllegalStateException("transient db failure during invalidation");
                        }
                        return delegate.claimOperation(bindingId, owner, leaseDuration);
                    }
                };
        RuntimeProvisioner provisioner =
                new RuntimeProvisioner() {
                    @Override
                    public String kind() {
                        return "test-supervisor";
                    }

                    @Override
                    public CompletionStage<RuntimeLease> provision(
                            RuntimeProvisionRequest request) {
                        throw new AssertionError("Durable provision path required");
                    }

                    @Override
                    public CompletionStage<RuntimeResourceHandle> ensureResource(
                            RuntimeProvisionRequest request,
                            RuntimeProvisionSeed seed,
                            RuntimeResourceHandle knownHandle) {
                        return CompletableFuture.completedFuture(
                                new RuntimeResourceHandle(
                                        kind(), 1, Map.of("tenantId", request.getScope().getTenantId())));
                    }

                    @Override
                    public CompletionStage<RuntimeLease> provision(
                            RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
                        return CompletableFuture.completedFuture(
                                new RuntimeLease(
                                        seed.getProvisionalRuntimeId(),
                                        URI.create("http://127.0.0.1:2346"),
                                        seed.getToken(),
                                        seed.getLeaseId(),
                                        seed.getEpoch()));
                    }

                    @Override
                    public CompletionStage<Void> confirm(
                            RuntimeProvisionRequest request, RuntimeLease lease) {
                        confirmCalls.incrementAndGet();
                        throwOnClaim.set(true);
                        return CompletableFuture.failedFuture(
                                new RuntimeBrokerException(
                                        409,
                                        "managed_runtime_identity_conflict",
                                        "Runtime identity changed.",
                                        false));
                    }

                    @Override
                    public boolean canRetryFailedConfirm(RuntimeLease lease) {
                        return true;
                    }

                    @Override
                    public boolean replacesInvalidatedBinding() {
                        return true;
                    }

                    @Override
                    public boolean requiresIdleBeforeLostRecovery() {
                        return true;
                    }
                };
        RuntimeTransport transport =
                (RuntimeTransport)
                        Proxy.newProxyInstance(
                                RuntimeTransport.class.getClassLoader(),
                                new Class<?>[] {RuntimeTransport.class},
                                (proxy, method, args) -> {
                                    if ("attest".equals(method.getName())) {
                                        RuntimeLease lease = (RuntimeLease) args[0];
                                        RuntimeProvisionRequest request =
                                                (RuntimeProvisionRequest) args[1];
                                        RuntimeProvisionSeed seed = (RuntimeProvisionSeed) args[2];
                                        return CompletableFuture.completedFuture(
                                                new RuntimeAttestation(
                                                        lease.getRuntimeInstanceId(),
                                                        seed.getGatewayIncarnation(),
                                                        lease.getLeaseId(),
                                                        lease.getEpoch(),
                                                        request.getScope(),
                                                        seed.getProvisionRequestId(),
                                                        request.getStorageId()));
                                    }
                                    if ("acquire".equals(method.getName())
                                            || "release".equals(method.getName())) {
                                        return CompletableFuture.completedFuture(null);
                                    }
                                    throw new AssertionError("Unexpected transport call: " + method.getName());
                                });
        try (RuntimeBrokerService service =
                new RuntimeBrokerService(
                        ignored -> CompletableFuture.completedFuture(SCOPE),
                        provisioner,
                        transport,
                        bindings,
                        sessions,
                        executions,
                        "broker",
                        Duration.ofSeconds(5),
                        Duration.ofSeconds(5))) {
            RuntimeSessionRecord first =
                    service.acquire("harness", "runtime-1", "bootstrap")
                            .toCompletableFuture()
                            .get(10, TimeUnit.SECONDS);
            assertEquals(RuntimeSessionRecord.State.READY, first.getState());

            ExecutionException failure =
                    assertThrows(
                            ExecutionException.class,
                            () ->
                                    service.acquire("harness", "runtime-2", "continuation")
                                            .toCompletableFuture()
                                            .get(5, TimeUnit.SECONDS));
            Throwable root = failure;
            while (root.getCause() != null && !(root instanceof RuntimeBrokerException)) {
                root = root.getCause();
            }
            assertTrue(root instanceof RuntimeBrokerException);
            assertEquals("managed_runtime_identity_conflict", ((RuntimeBrokerException) root).getCode());
            // Confirm must be called exactly once (no unbounded async retry loop).
            assertEquals(1, confirmCalls.get());
        }
    }

    private static JdbcDataSource newDataSource(String name) {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL(
                "jdbc:h2:mem:"
                        + name
                        + "-"
                        + UUID.randomUUID()
                        + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        return source;
    }

    private static JdbcRuntimeBindingRepository nativeBindings(JdbcDataSource source) {
        AtomicInteger ids = new AtomicInteger();
        return new JdbcRuntimeBindingRepository(
                source,
                new AesGcmSecretProtector("test", new byte[32]),
                () -> "binding-" + ids.incrementAndGet());
    }

    private static RuntimeTransport rejectingTransport() {
        return (RuntimeTransport)
                Proxy.newProxyInstance(
                        RuntimeTransport.class.getClassLoader(),
                        new Class<?>[] {RuntimeTransport.class},
                        (proxy, method, args) -> {
                            throw new AssertionError(
                                    "Unexpected transport call: " + method.getName());
                        });
    }

    private static Object invoke(Method method, Object target, Object[] args) throws Throwable {
        try {
            return method.invoke(target, args);
        } catch (InvocationTargetException failure) {
            throw failure.getCause();
        }
    }

    private static final class NativeAdmissionBindings extends DelegatingBindingRepository {
        private final RuntimeSessionRepository nativeSessions;
        private final ToolExecutionRepository nativeExecutions;

        NativeAdmissionBindings(
                RuntimeBindingRepository delegate,
                RuntimeSessionRepository nativeSessions,
                ToolExecutionRepository nativeExecutions) {
            super(delegate);
            this.nativeSessions = nativeSessions;
            this.nativeExecutions = nativeExecutions;
        }

        @Override
        public RuntimeSessionRecord admitSession(
                RuntimeSessionRepository sessions, RuntimeSessionRecord candidate) {
            return delegate.admitSession(nativeSessions, candidate);
        }

        @Override
        public RuntimeSessionRecord createSessionTombstone(
                RuntimeSessionRepository sessions, RuntimeSessionRecord candidate) {
            return delegate.createSessionTombstone(nativeSessions, candidate);
        }

        @Override
        public RuntimeSessionRecord requireSessionAdmission(
                RuntimeSessionRepository sessions, RuntimeSessionRecord expected) {
            return delegate.requireSessionAdmission(nativeSessions, expected);
        }

        @Override
        public ToolExecutionRecord admitExecution(
                RuntimeSessionRepository sessions,
                ToolExecutionRepository executions,
                ToolExecutionRecord candidate) {
            return delegate.admitExecution(nativeSessions, nativeExecutions, candidate);
        }

        @Override
        public ToolExecutionRecord authorizeDispatch(
                RuntimeSessionRepository sessions,
                ToolExecutionRepository executions,
                ToolExecutionRecord expected,
                String owner,
                long dispatchGeneration) {
            return delegate.authorizeDispatch(
                    nativeSessions, nativeExecutions, expected, owner, dispatchGeneration);
        }

        @Override
        public RuntimeBindingRecord recoverLost(
                RuntimeSessionRepository sessions,
                ToolExecutionRepository executions,
                RuntimeBindingRecord expected) {
            return delegate.recoverLost(nativeSessions, nativeExecutions, expected);
        }

        @Override
        public RuntimeBindingRecord finishLostRecovery(
                RuntimeSessionRepository sessions,
                ToolExecutionRepository executions,
                RuntimeBindingRecord expected) {
            return delegate.finishLostRecovery(nativeSessions, nativeExecutions, expected);
        }

        @Override
        public RuntimeSessionRecord completeSessionRelease(
                RuntimeSessionRepository sessions, RuntimeSessionRecord expected) {
            return delegate.completeSessionRelease(nativeSessions, expected);
        }

        @Override
        public RuntimeSessionRecord completeStoppedSessionRelease(
                RuntimeSessionRepository sessions,
                ToolExecutionRepository executions,
                RuntimeSessionRecord expected,
                RuntimeBindingRecord claim) {
            return delegate.completeStoppedSessionRelease(
                    nativeSessions, nativeExecutions, expected, claim);
        }

        @Override
        public RuntimeSessionRecord beginSessionRelease(
                RuntimeSessionRepository sessions,
                ToolExecutionRepository executions,
                RuntimeSessionRecord expected) {
            return delegate.beginSessionRelease(nativeSessions, nativeExecutions, expected);
        }
    }
}
