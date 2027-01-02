package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.persistence.ExternalStorageRegistrationStore;
import com.alibaba.qwen.code.managedagent.persistence.ExternalWorkspaceMaterializationStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.RuntimeBrokerTestAccess;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;
import com.alibaba.qwen.code.runtimebroker.provisioning.external.ExternalHttpRuntimeClient;
import com.alibaba.qwen.code.runtimebroker.provisioning.external.ExternalWorkspaceProvisioner;
import com.alibaba.qwen.code.runtimebroker.service.BrokerServiceTestAccess;
import com.alibaba.qwen.code.runtimebroker.service.DeploymentEvidence;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalRuntimeClient;
import com.sun.net.httpserver.HttpServer;
import org.apache.commons.codec.digest.DigestUtils;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;

import javax.sql.DataSource;

import java.io.IOException;
import java.lang.reflect.Proxy;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.sql.Connection;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.anyMap;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doCallRealMethod;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/** Broker sequencing witnesses; physical SQL ownership and native provider proof need separate integration tests. */
class RuntimeExternalWorkspaceDrainTest {
    private static final String EXTENSION_CACHE_DIRECTORY = Path.of("cache", "extensions").toAbsolutePath().toString();

    @Test
    void lostMandatoryAckNeverStopsAndRetryCommitsReceiptBeforeRetiredCleanup() {
        try (var fixture = new Fixture()) {
            fixture.acquireAndExecute();
            fixture.events.clear();
            fixture.failAck = true;
            fixture.service.requestHarnessDrain("tenant", "harness");
            assertThrows(CompletionException.class, () -> fixture.drain());
            assertFalse(fixture.events.contains("stop"));
            assertNull(fixture.binding().getDrainReceipt());
            fixture.events.clear();
            fixture.failAck = false;
            fixture.drain();
            assertEquals(List.of("ack", "stop", "cleanup"), fixture.events);
            assertEquals(RuntimeBindingRecord.State.RELEASED, fixture.binding().getState());
        }
    }

    @Test
    void closeReceiptsReadTheExactSessionBindings() {
        try (var fixture = new Fixture()) {
            fixture.acquireAndExecute();
            fixture.service.requestHarnessDrain("tenant", "harness");
            fixture.drain();

            var receipts = fixture.service.drainHarnessReceipts("tenant", "harness")
                    .toCompletableFuture().join();

            assertEquals(1, receipts.size());
            assertEquals(fixture.binding().getDrainReceipt(), receipts.getFirst());
            assertTrue(receipts.getFirst().matches(fixture.binding()));
            assertEquals(RuntimeBindingRecord.State.RELEASED, fixture.binding().getState());
        }
    }

    @Test
    void refusedDetachEscalatesOnlyAfterAckAndPersistsBeforeStoppedSessionRelease() {
        try (var fixture = new Fixture()) {
            fixture.acquireAndExecute();
            fixture.refuseDetach = true;
            fixture.events.clear();
            fixture.service.requestHarnessDrain("tenant", "harness");
            fixture.drain();
            assertEquals(List.of("detach", "ack", "stop", "cleanup"), fixture.events);
            assertEquals(RuntimeSessionRecord.State.RELEASED, fixture.sessions.findById(fixture.scope, "runtime").getState());
            assertNotNull(fixture.binding().getDrainReceipt());
        }
    }

    @Test
    void restartWithCommittedReceiptMakesNoWorkerCallsAndRetriesOnlyCleanup() {
        retryCommittedCleanup(false);
    }

    private static void retryCommittedCleanup(boolean fenceLost) {
        try (var fixture = new Fixture()) {
            fixture.acquireAndExecute();
            var original = fixture.binding();
            var committed = fixture.executions.findByIdempotencyKey("key");
            assertEquals("success", committed.getExecutionStatus());
            assertNotNull(committed.getResult());
            assertCommittedExecution(fixture, original, committed);

            fixture.failCleanup = true;
            fixture.service.requestHarnessDrain("tenant", "harness");
            assertThrows(CompletionException.class, () -> fixture.drain());
            var receipt = fixture.binding().getDrainReceipt();
            assertNotNull(receipt);
            assertTrue(receipt.matches(original));
            assertEquals(1, fixture.events.stream().filter("cleanup"::equals).count());
            assertCommittedExecution(fixture, original, committed);

            assertTrue(fixture.forgottenBindings.isEmpty());
            int retryStart = fixture.events.size();
            if (!fenceLost) {
                fixture.clock.now = fixture.clock.now.plusSeconds(30);
            }
            fixture.service.close();
            assertEquals(RuntimeBindingRecord.State.DRAINING, fixture.binding().getState());
            if (fenceLost) {
                fenceDrainedBindingLost(fixture);
                assertCommittedExecution(fixture, original, committed);
            }
            fixture.service = fixture.newService();
            assertTrue(fixture.forgottenBindings.isEmpty());
            fixture.recordForgetEvent = true;
            fixture.failCleanup = false;
            assertDoesNotThrow(fixture::drain);
            assertEquals(List.of("cleanup", "forget"), fixture.events.subList(retryStart, fixture.events.size()));
            assertEquals(List.of("runtime"), fixture.acquiredSessionIds);
            assertEquals(1, fixture.forgottenBindings.size());
            var forgotten = fixture.forgottenBindings.getFirst();
            assertTrue(original.sameIdentity(forgotten));
            assertEquals(RuntimeBindingRecord.State.RELEASED, forgotten.getState());
            assertEquals(1, fixture.events.stream().filter("execute"::equals).count());
            assertEquals(1, fixture.events.stream().filter("stop"::equals).count());
            assertEquals(receipt, fixture.binding().getDrainReceipt());
            assertEquals(RuntimeBindingRecord.State.RELEASED, fixture.binding().getState());
            assertEquals(RuntimeSessionRecord.State.RELEASED, fixture.sessions.findById(fixture.scope, "runtime").getState());
            assertCommittedExecution(fixture, original, committed);
        }
    }

    private static void assertCommittedExecution(Fixture fixture, RuntimeBindingRecord original, ToolExecutionRecord committed) {
        var binding = fixture.binding();
        var session = fixture.sessions.findById(fixture.scope, "runtime");
        var execution = fixture.executions.findByIdempotencyKey("key");
        assertEquals(fixture.scope, binding.getRequest().getScope());
        assertTrue(original.sameIdentity(binding));
        assertEquals(fixture.scope, session.getSession().getScope());
        assertEquals("harness", session.getSession().getHarnessSessionId());
        assertEquals(original.getBindingId(), session.getBindingId());
        assertEquals(original.getGeneration(), session.getRuntimeGeneration());
        assertEquals(session.getBindingId(), execution.getBindingId());
        assertEquals(session.getRuntimeGeneration(), execution.getRuntimeGeneration());
        assertEquals("harness", execution.getHarnessSessionId());
        assertEquals("runtime", execution.getRuntimeSessionId());
        assertTrue(execution.isSettled());
        assertTrue(committed.sameIdentity(execution));
        assertEquals(committed.getVersion(), execution.getVersion());
        assertEquals(committed.getSettledAt(), execution.getSettledAt());
        assertEquals(committed.getExecutionStatus(), execution.getExecutionStatus());
        assertEquals(committed.getResult(), execution.getResult());
    }

    @Test
    void lateNativeStopCannotPersistReceiptOrClearAfterItsClaimExpires() {
        try (var fixture = new Fixture()) {
            fixture.acquireAndExecute();
            fixture.pendingStop = new CompletableFuture<>();
            fixture.events.clear();
            fixture.service.requestHarnessDrain("tenant", "harness");
            var draining = fixture.service.drainHarnessSession("tenant", "harness");
            var original = fixture.binding();
            assertTrue(fixture.events.contains("stop"));
            fixture.clock.now = fixture.clock.now.plusSeconds(120);
            fixture.pendingStop.complete(fixture.receipt(original));
            assertThrows(CompletionException.class, () -> draining.toCompletableFuture().join());
            assertNull(fixture.binding().getDrainReceipt());
            assertFalse(fixture.events.contains("cleanup"));
        }
    }

    @Test
    void lifecycleClaimChangedWhileAckWaitsCannotReachNativeStop() {
        try (var fixture = new Fixture()) {
            fixture.acquireAndExecute();
            fixture.service.release("harness", "runtime").toCompletableFuture().join();
            fixture.service.close();
            fixture.installLifecycleGate();
            fixture.service = fixture.newService();
            fixture.service.requestHarnessDrain("tenant", "harness");
            fixture.events.clear();
            fixture.pendingAck = new CompletableFuture<>();
            var drain = fixture.service.drainHarnessResources("tenant", "harness", fixture.authority, false);
            assertTrue(fixture.events.contains("ack"));
            fixture.lifecycleCurrent = false;
            fixture.pendingAck.complete(null);
            var failure = assertThrows(CompletionException.class, () -> drain.toCompletableFuture().join());
            var denied = org.junit.jupiter.api.Assertions.assertInstanceOf(RuntimeBrokerException.class, failure.getCause());
            assertEquals("runtime_admission_closed", denied.getCode());
            assertFalse(fixture.events.contains("stop"));
            assertFalse(fixture.events.contains("cleanup"));
            assertNull(fixture.binding().getDrainReceipt());
        }
    }

    @Test
    void retiredCleanupKeepsExplicitAuthorityAfterRepositoryDropsTransientScope() {
        try (var fixture = new Fixture()) {
            fixture.acquireAndExecute();
            fixture.failCleanup = true;
            fixture.service.requestHarnessDrain("tenant", "harness");
            fixture.claimLifecycle();
            assertThrows(CompletionException.class, fixture::drain);
            assertNotNull(fixture.binding().getDrainReceipt());
            fixture.service.close();
            fixture.installLifecycleGate();
            fixture.service = fixture.newService();
            fixture.events.clear();
            fixture.failCleanup = false;
            fixture.expireAtCleanup = true;
            var drain = fixture.service.drainHarnessResources("tenant", "harness", fixture.authority, false);
            var failure = assertThrows(CompletionException.class, () -> drain.toCompletableFuture().join());
            assertEquals(fixture.authority, fixture.cleanupAuthority);
            var denied = org.junit.jupiter.api.Assertions.assertInstanceOf(RuntimeBrokerException.class, failure.getCause());
            assertEquals("runtime_admission_closed", denied.getCode());
            assertEquals(List.of("cleanup-check"), fixture.events, "Saved receipt retries only the guarded cleanup boundary");
            assertNotNull(fixture.binding().getDrainReceipt());
            assertEquals(RuntimeBindingRecord.State.DRAINING, fixture.binding().getState());
        }
    }

    @ParameterizedTest
    @ValueSource(ints = {408, 429, 502, 503, 504})
    void initialRetryableProviderResponseKeepsSeedAndHandleAndRetryReprovisionsOriginal(int status) throws IOException {
        try (var fixture = new Fixture()) {
            fixture.providerResponds(status);
            var error = assertThrows(CompletionException.class,
                    () -> fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join());
            var failure = (RuntimeBrokerException) error.getCause();
            assertEquals(status, failure.getStatusCode());
            assertEquals("runtime_external_provider_failed", failure.getCode());
            assertTrue(failure.isRetryable());
            var original = fixture.bindings.findActive(fixture.request());
            assertEquals(RuntimeBindingRecord.State.PROVISIONING, original.getState());
            assertNotNull(original.getResourceHandle());
            assertNull(original.getOperationOwner());
            fixture.service.close();
            fixture.service = fixture.newService();
            fixture.events.clear();
            fixture.providerClient = null;
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            var ready = fixture.binding();
            assertEquals(original.getProvisionSeed(), ready.getProvisionSeed());
            assertEquals(original.getResourceHandle(), ready.getResourceHandle());
            assertEquals(original.getGeneration(), ready.getGeneration());
            assertTrue(fixture.events.contains("provision"));
            assertTrue(fixture.events.contains("ensure"));
            assertFalse(fixture.events.contains("reconcile"));
        }
    }

    @Test
    void createDeadlineBeforeHandlePersistenceResumesTheOriginalBinding() throws Exception {
        try (var fixture = new Fixture()) {
            fixture.service.close();
            fixture.service = fixture.newService(Duration.ofMillis(250));
            fixture.pendingEnsure = new CompletableFuture<>();
            var failure = assertThrows(ExecutionException.class, () -> fixture.service
                    .acquire("harness", "runtime", "bootstrap").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS));
            assertEquals("runtime_broker_provision_timeout", ((RuntimeBrokerException) failure.getCause()).getCode());
            var original = fixture.bindings.findActive(fixture.request());
            assertTrue(fixture.events.contains("ensure"));
            assertEquals(RuntimeBindingRecord.State.PROVISIONING, original.getState());
            assertNotNull(original.getProvisionSeed());
            assertNull(original.getResourceHandle());
            assertNull(original.getOperationOwner());

            fixture.service.close();
            fixture.pendingEnsure = null;
            fixture.service = fixture.newService();
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);
            var ready = fixture.bindings.findActive(fixture.request());
            assertEquals(RuntimeBindingRecord.State.READY, ready.getState());
            assertEquals(original.getBindingId(), ready.getBindingId());
            assertEquals(original.getGeneration(), ready.getGeneration());
            assertEquals(List.of(original.getProvisionSeed()), fixture.provisionedSeeds);
            assertNotNull(ready.getResourceHandle());
        }
    }

    @ParameterizedTest
    @ValueSource(ints = {200, 403})
    void malformedSuccessAndForbiddenProviderResponsesRemainBlocked(int status) throws IOException {
        try (var fixture = new Fixture()) {
            fixture.providerResponds(status);
            var error = assertThrows(CompletionException.class,
                    () -> fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join());
            var failure = (RuntimeBrokerException) error.getCause();
            assertEquals(status == 200 ? 502 : 403, failure.getStatusCode());
            assertFalse(failure.isRetryable());
            assertEquals("runtime_external_provider_failed", failure.getCode());
            var blocked = fixture.binding();
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED, blocked.getState());
            assertNotNull(blocked.getResourceHandle());
            assertNull(blocked.getOperationOwner());
        }
    }

    @Test
    void warmReattestsTheOriginalBlockedWorkspaceBeforeItsFirstLease() {
        verifyBlockedWorkspaceWarm(newDataSource());
    }

    static void verifyBlockedWorkspaceWarm(DataSource source) {
        var client = mock(ExternalRuntimeClient.class);
        when(client.provision(anyMap())).thenAnswer(call -> {
            Map<String, Object> request = call.getArgument(0);
            return CompletableFuture.completedFuture(Map.of("protocolVersion", 1, "handle", request.get("handle")));
        });
        when(client.observe(anyMap()))
                .thenReturn(CompletableFuture.completedFuture(Map.of("protocolVersion", 1, "state", "GONE")))
                .thenReturn(CompletableFuture.completedFuture(Map.of("protocolVersion", 1, "state", "RUNNING",
                        "endpoint", "http://127.0.0.1:9999")));
        try (var fixture = new Fixture(source, "workspace", client)) {
            var broker = fixture.service;
            var first = assertThrows(CompletionException.class, () -> broker.warm("harness").toCompletableFuture().join());
            assertEquals("runtime_broker_resource_conflict", ((RuntimeBrokerException) first.getCause()).getCode());
            var blocked = broker.findBindingForHarnessSession("tenant", "harness").toCompletableFuture().join();
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED, blocked.getState());
            assertNotNull(blocked.getProvisionSeed());
            assertNotNull(blocked.getResourceHandle());
            assertNull(blocked.getLease());

            // Snapshot recovery requires a previously verified endpoint. The first warm never established one.
            var refused = assertThrows(CompletionException.class, () -> broker.recoverExternalWorkspaceBinding(
                    blocked.getBindingId(), blocked.getGeneration(), blocked.getVersion()).toCompletableFuture().join());
            assertEquals("runtime_broker_recovery_blocked", ((RuntimeBrokerException) refused.getCause()).getCode());
            verify(client).observe(anyMap());
            assertTrue(fixture.events.isEmpty());

            // A provider saying RUNNING is insufficient until the original Worker itself passes attestation.
            fixture.mismatchedIncarnation = true;
            var mismatch = assertThrows(CompletionException.class,
                    () -> broker.warm("harness").toCompletableFuture().join());
            assertEquals("runtime_broker_attestation_conflict", ((RuntimeBrokerException) mismatch.getCause()).getCode());
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED, fixture.binding().getState());
            assertNull(fixture.binding().getLease());
            fixture.mismatchedIncarnation = false;
            var ready = broker.warm("harness").toCompletableFuture().join();
            assertEquals(RuntimeBindingRecord.State.READY, fixture.binding().getState());
            assertEquals(blocked.getBindingId(), ready.getBindingId());
            assertEquals(blocked.getGeneration(), ready.getGeneration());
            assertEquals(blocked.getProvisionSeed(), ready.getProvisionSeed());
            assertEquals(blocked.getResourceHandle(), ready.getResourceHandle());
            assertTrue(blocked.getProvisionSeed().matches(ready.getLease()));
            assertEquals(List.of("attest", "attest"), fixture.events);
            verify(client).provision(anyMap());
            verify(client, never()).reattach(anyMap());
        }
    }

    @Test
    void sharedWorkspaceKeepsItsAllocationAcrossCachedAcquireAndPublishedLeaseRetry() {
        try (var fixture = new Fixture(newDataSource(), "workspace")) {
            var service = fixture.service;
            var first = service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            assertEquals(List.of("runtime"), fixture.acquiredSessionIds);
            var original = fixture.bindings.findActive(fixture.request());
            assertEquals(RuntimeBindingRecord.State.READY, original.getState());
            assertNotNull(original.getResourceHandle());
            assertEquals(fixture.ensuredHandle, original.getResourceHandle());
            assertTrue(original.hasSameLease(fixture.lease(original.getProvisionSeed())));

            var cached = service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            assertEquals(List.of("runtime"), fixture.acquiredSessionIds);
            fixture.insertSession("other-session");
            var shared = service.acquire("other-session", "other-runtime", "bootstrap").toCompletableFuture().join();
            assertEquals(List.of("runtime", "other-runtime"), fixture.acquiredSessionIds);
            service.retryInitialWorkspaceRuntime("tenant", "harness").toCompletableFuture().join();
            assertEquals(List.of("runtime", "other-runtime"), fixture.acquiredSessionIds);

            var runtime = fixture.sessions.findById(fixture.scope, "runtime");
            var other = fixture.sessions.findById(fixture.scope, "other-runtime");
            assertTrue(first.sameIdentity(runtime));
            assertTrue(cached.sameIdentity(runtime));
            assertTrue(shared.sameIdentity(other));
            for (var session : List.of(first, cached, shared, runtime, other)) {
                assertEquals(original.getBindingId(), session.getBindingId());
                assertEquals(original.getGeneration(), session.getRuntimeGeneration());
            }
            var current = fixture.bindings.findActive(fixture.request());
            assertTrue(original.sameIdentity(current));
            assertEquals(original.getResourceHandle(), current.getResourceHandle());
            assertTrue(original.hasSameLease(current.getLease()));
            assertEquals(1, current.getAttestationGeneration());
            assertEquals(List.of("ensure", "provision", "attest"), fixture.events);
            assertEquals(List.of(original.getProvisionSeed()), fixture.provisionedSeeds);
            assertEquals(2, fixture.acquiredLeases.size());
            fixture.acquiredLeases.forEach(lease -> assertTrue(original.hasSameLease(lease)));
        }
    }

    @Test
    void explicitRetryReattestsTheOriginalWorkspaceBeforeItsFirstLease() throws Exception {
        verifyFirstLeaseRetry(newDataSource());
    }

    static void verifyFirstLeaseRetry(DataSource source) throws Exception {
        var client = mock(ExternalRuntimeClient.class);
        var providerState = new AtomicReference<>("GONE");
        var worker = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        var running = Map.<String, Object>of("protocolVersion", 1, "state", "RUNNING",
                "endpoint", "http://127.0.0.1:" + worker.getAddress().getPort());
        when(client.provision(anyMap())).thenAnswer(call -> {
            Map<String, Object> request = call.getArgument(0);
            return CompletableFuture.completedFuture(Map.of("protocolVersion", 1, "handle", request.get("handle")));
        });
        when(client.observe(anyMap())).thenAnswer(call -> CompletableFuture.completedFuture(
                "RUNNING".equals(providerState.get())
                        ? running
                        : Map.of("protocolVersion", 1, "state", providerState.get())));
        try (var fixture = new Fixture(source, "workspace", client);
                var competitor = fixture.newService(Duration.ofMinutes(1), "broker-competitor")) {
            var service = fixture.service;
            assertEquals("runtime_broker_recovery_blocked",
                    retryFailure(service.retryInitialWorkspaceRuntime("tenant", "harness")));
            assertNull(fixture.binding());
            assertEquals("runtime_broker_resource_conflict", retryFailure(service.warm("harness")));
            var blocked = fixture.binding();
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED, blocked.getState());
            assertNull(blocked.getLease());
            assertNotNull(blocked.getProvisionSeed());
            assertNotNull(blocked.getResourceHandle());

            assertEquals("runtime_broker_recovery_blocked",
                    retryFailure(service.retryInitialWorkspaceRuntime("tenant", "harness")));
            for (String state : List.of("UNKNOWN", "STARTING")) {
                providerState.set(state);
                var failure = retryError(service.retryInitialWorkspaceRuntime("tenant", "harness"));
                assertEquals("runtime_broker_reconciliation_required", failure.getCode(), state);
                assertTrue(failure.isRetryable(), state);
                assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED, fixture.binding().getState(), state);
                assertNull(fixture.binding().getLease(), state);
            }

            providerState.set("RUNNING");
            service.requestHarnessDrain("tenant", "harness");
            assertFalse(fixture.binding().isDrainRequested());
            assertEquals("runtime_admission_closed",
                    retryFailure(service.retryInitialWorkspaceRuntime("tenant", "harness")));
            assertNull(fixture.binding().getLease());
            assertEquals(1, fixture.jdbc.update("DELETE FROM ma_session_head WHERE tenant_id = 'tenant'"
                    + " AND harness_session_id = 'harness' AND head_kind = 'HARNESS' AND phase = 'DRAINING'"));

            doReturn(true).when(fixture.executions).hasActiveByBinding(blocked.getBindingId(), blocked.getGeneration());
            assertEquals("runtime_broker_recovery_blocked",
                    retryFailure(service.retryInitialWorkspaceRuntime("tenant", "harness")));
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED, fixture.binding().getState());
            assertNull(fixture.binding().getLease());
            assertTrue(fixture.events.isEmpty());
            verify(client, times(4)).observe(anyMap());
            doCallRealMethod().when(fixture.executions).hasActiveByBinding(blocked.getBindingId(), blocked.getGeneration());

            doAnswer(call -> {
                fixture.setDrainRequested(true);
                return CompletableFuture.completedFuture(running);
            }).when(client).observe(anyMap());
            assertEquals("runtime_broker_recovery_blocked",
                    retryFailure(service.retryInitialWorkspaceRuntime("tenant", "harness")));
            assertTrue(fixture.events.isEmpty(), "Drain requested during observation must preclude attestation");
            assertNull(fixture.binding().getLease());
            fixture.setDrainRequested(false);
            doReturn(CompletableFuture.completedFuture(running)).when(client).observe(anyMap());

            fixture.mismatchedIncarnation = true;
            assertEquals("runtime_broker_attestation_conflict",
                    retryFailure(service.retryInitialWorkspaceRuntime("tenant", "harness")));
            assertNull(fixture.binding().getLease());
            fixture.mismatchedIncarnation = false;

            fixture.pendingAttestation = new CompletableFuture<>();
            var retry = service.retryInitialWorkspaceRuntime("tenant", "harness");
            fixture.attestationStarted.get(5, TimeUnit.SECONDS);
            assertEquals("runtime_reconcile_in_progress",
                    retryFailure(competitor.retryInitialWorkspaceRuntime("tenant", "harness")));
            fixture.bindings.requestStorageFence("tenant", "workspace", "migration");
            assertEquals("workspace_migrating",
                    retryFailure(competitor.retryInitialWorkspaceRuntime("tenant", "harness")));
            fixture.pendingAttestation.complete(null);
            assertEquals("workspace_migrating", retryFailure(retry));
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED, fixture.binding().getState());
            assertNull(fixture.binding().getLease());
            assertNull(fixture.binding().getOperationOwner());
            fixture.jdbc.update("UPDATE ma_storage SET fence_operation_id = NULL WHERE tenant_id = 'tenant'"
                    + " AND storage_id = 'workspace' AND fence_operation_id = 'migration'");

            fixture.attestationStarted = new CompletableFuture<>();
            fixture.pendingAttestation = new CompletableFuture<>();
            var retryDuringDrain = service.retryInitialWorkspaceRuntime("tenant", "harness");
            fixture.attestationStarted.get(5, TimeUnit.SECONDS);
            fixture.setDrainRequested(true);
            fixture.pendingAttestation.complete(null);
            assertEquals("runtime_broker_recovery_blocked", retryFailure(retryDuringDrain));
            assertNull(fixture.binding().getLease());
            assertEquals(0, fixture.binding().getAttestationGeneration());
            fixture.setDrainRequested(false);
            fixture.pendingAttestation = null;

            var staleBlocked = fixture.binding();
            var winner = new AtomicReference<RuntimeBindingRecord>();
            fixture.repository = new DelegatingBindingRepository(fixture.bindings) {
                @Override
                public RuntimeBindingRecord findLatestForRequest(RuntimeProvisionRequest request) {
                    return winner.get() == null ? super.findLatestForRequest(request) : staleBlocked;
                }

                @Override
                public RuntimeBindingRecord claimOperation(String bindingId, String owner, Duration leaseDuration) {
                    assertNull(winner.get(), "A pre-claim READY read must skip claiming");
                    service.retryInitialWorkspaceRuntime("tenant", "harness").toCompletableFuture().join();
                    winner.set(fixture.binding());
                    var claimed = super.claimOperation(bindingId, owner, leaseDuration);
                    assertNotNull(claimed);
                    assertEquals(RuntimeBindingRecord.State.READY, claimed.getState());
                    assertTrue(claimed.hasSameLease(winner.get().getLease()));
                    return claimed;
                }
            };

            byte[] attestation = JsonCodec.encode(ManagedContextProtocol.attestationResponse(
                    ManagedContextProtocol.boot(blocked.getRequest(), blocked.getProvisionSeed()).toWire()));
            worker.createContext(ManagedContextProtocol.ATTEST_PATH, exchange -> {
                try (exchange) {
                    exchange.getRequestBody().readAllBytes();
                    exchange.getResponseHeaders().set("Cache-Control", "no-store");
                    exchange.getResponseHeaders().set("Content-Type", "application/json");
                    exchange.sendResponseHeaders(200, attestation.length);
                    exchange.getResponseBody().write(attestation);
                }
            });
            worker.start();
            try (var late = fixture.newService(Duration.ofMinutes(1), "broker-late")) {
                late.retryInitialWorkspaceRuntime("tenant", "harness").toCompletableFuture().join();
                doReturn(true).when(fixture.executions).hasActiveByBinding(blocked.getBindingId(), blocked.getGeneration());
                late.retryInitialWorkspaceRuntime("tenant", "harness").toCompletableFuture().join();
                doCallRealMethod().when(fixture.executions).hasActiveByBinding(blocked.getBindingId(), blocked.getGeneration());

                var warmed = service.warm("harness").toCompletableFuture().join();
                assertEquals(RuntimeBindingRecord.State.READY, warmed.getState());
                assertTrue(blocked.sameIdentity(warmed));
                assertTrue(warmed.hasSameLease(winner.get().getLease()));
                assertEquals(1, warmed.getAttestationGeneration());
            }
            service.retryInitialWorkspaceRuntime("tenant", "harness").toCompletableFuture().join();
            assertEquals("runtime_broker_recovery_blocked",
                    retryFailure(service.retryInitialWorkspaceRuntime("foreign-tenant", "harness")));
            var ready = fixture.binding();
            assertEquals(RuntimeBindingRecord.State.READY, ready.getState());
            assertEquals(blocked.getBindingId(), ready.getBindingId());
            assertEquals(blocked.getGeneration(), ready.getGeneration());
            assertEquals(blocked.getProvisionSeed(), ready.getProvisionSeed());
            assertEquals(blocked.getResourceHandle(), ready.getResourceHandle());
            assertTrue(blocked.getProvisionSeed().matches(ready.getLease()));
            assertTrue(ready.hasSameLease(winner.get().getLease()));
            assertEquals(1, ready.getAttestationGeneration());

            var drainClaim = fixture.bindings.claimOperation(ready.getBindingId(), "drain-owner", Duration.ofMinutes(1));
            assertNotNull(drainClaim);
            var draining = fixture.bindings.compareAndSet(
                    drainClaim, drainClaim.withDrainRequested(true, fixture.clock.instant()));
            assertNotNull(draining);
            assertEquals("runtime_broker_recovery_blocked",
                    retryFailure(service.retryInitialWorkspaceRuntime("tenant", "harness")));

            var previouslyAttested = fixture.bindings.compareAndSet(draining,
                    draining.withState(RuntimeBindingRecord.State.RECOVERY_BLOCKED, null, fixture.clock.instant())
                            .withDrainRequested(false, fixture.clock.instant()));
            assertNotNull(previouslyAttested);
            assertEquals(1, previouslyAttested.getAttestationGeneration());
            assertNotNull(fixture.bindings.releaseOperation(previouslyAttested.getBindingId(),
                    previouslyAttested.getOperationOwner(), previouslyAttested.getOperationGeneration()));
            assertEquals("runtime_broker_recovery_blocked",
                    retryFailure(service.retryInitialWorkspaceRuntime("tenant", "harness")));
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED, fixture.binding().getState());
            assertNull(fixture.binding().getLease());
            assertEquals(List.of("attest", "attest", "attest", "attest"), fixture.events);
            verify(client).provision(anyMap());
            verify(client, times(10)).observe(anyMap());
            verify(client, never()).reattach(anyMap());
        } finally {
            worker.stop(0);
        }
    }

    @Test
    void lifecycleOnlyRetriesUnconfirmedExternalReleaseWithCurrentClaim() throws Exception {
        try (var fixture = new Fixture()) {
            fixture.acquireAndExecute();
            var jdbc = fixture.jdbc;
            var binding = fixture.binding();
            var claim = fixture.authority;
            var expected = new AtomicReference<RuntimeLifecycleAuthority>();
            fixture.onDetach = session -> {
                var row = fixture.sessions.findById(fixture.scope, "runtime");
                assertEquals(RuntimeSessionRecord.State.RELEASING, row.getState());
                assertEquals(expected.get(), session.getScope().getLifecycleAuthority());
                assertNotNull(session.getMountOperationId());
                assertEquals(jdbc.queryForObject("SELECT mount_operation_id FROM ma_runtime_session", String.class),
                        session.getMountOperationId());
                fixture.ownership.release(fixture.context, new RuntimeSessionRecord(session, row.getBindingId(),
                        row.getRuntimeGeneration(), row.getState(), row.getVersion(), row.getLastActiveAt()), binding, fixture.bindings);
            };
            try (var connection = fixture.source.getConnection()) {
                com.alibaba.qwen.code.runtimebroker.persistence.RuntimeAdmissionFences.beginHarnessLifecycle(
                        connection, "tenant", "harness", claim.operationId());
            }
            jdbc.update("UPDATE ma_session SET status = 'CLOSING'");
            jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind,"
                            + " tenant_id, session_id, target_kind, target_id, request_digest, request_json, state, phase,"
                            + " lifecycle_protocol_version, gmt_create, gmt_modified) VALUES (?, 'SESSION', 'harness', ?,"
                            + " 'CLOSE', 'tenant', 'harness', 'SESSION', 'harness', 'digest', '{}', 'RUNNING', 'RUNNING', 1, 1, 1)",
                    "a".repeat(64), claim.operationId());
            fixture.claimLifecycle();
            java.util.function.Function<RuntimeLifecycleAuthority, CompletionStage<Boolean>> release = authority ->
                    fixture.service.releaseOriginal("harness", "runtime", binding.getBindingId(), binding.getGeneration(), authority);
            expected.set(null);
            assertEquals("runtime_admission_closed", retryFailure(release.apply(null)));
            var wrong = new RuntimeLifecycleAuthority(claim.operationId(), 2);
            expected.set(wrong);
            assertEquals("runtime_admission_closed", retryFailure(release.apply(wrong)));
            jdbc.update("UPDATE ma_session_head SET claim_lease_until = 1");
            expected.set(claim);
            assertEquals("runtime_admission_closed", retryFailure(release.apply(claim)));
            assertNotNull(jdbc.queryForObject("SELECT execution_storage_id FROM ma_runtime_session", String.class));
            assertEquals(RuntimeSessionRecord.State.RELEASING, fixture.sessions.findById(fixture.scope, "runtime").getState());
            fixture.claimLifecycle();
            expected.set(claim);
            assertTrue(release.apply(claim).toCompletableFuture().join());
            assertNull(jdbc.queryForObject("SELECT execution_storage_id FROM ma_runtime_session", String.class));
            assertEquals(RuntimeSessionRecord.State.RELEASED, fixture.sessions.findById(fixture.scope, "runtime").getState());
        }
    }

    @Test
    void cachedValidAcquisitionClaimIsStrippedWhenReleaseAuthorityIsNull() throws Exception {
        try (var fixture = new Fixture()) {
            var binding = fixture.service.warm("harness").toCompletableFuture().join();
            var current = fixture.authority;
            try (var connection = fixture.source.getConnection()) {
                com.alibaba.qwen.code.runtimebroker.persistence.RuntimeAdmissionFences.beginHarnessLifecycle(
                        connection, "tenant", "harness", current.operationId());
            }
            fixture.jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind,"
                            + " tenant_id, session_id, target_kind, target_id, request_digest, request_json, state, phase,"
                            + " lifecycle_protocol_version, gmt_create, gmt_modified) VALUES (?, 'SESSION', 'harness', ?,"
                            + " 'CLOSE', 'tenant', 'harness', 'SESSION', 'harness', 'digest', '{}', 'RUNNING', 'RUNNING', 1, 1, 1)",
                    "d".repeat(64), current.operationId());
            fixture.claimLifecycle();
            fixture.service.acquirePinned("harness", "runtime", "bootstrap", current, null,
                    binding.getBindingId(), binding.getGeneration()).toCompletableFuture().join();
            fixture.onDetach = session -> {
                assertNull(session.getScope().getLifecycleAuthority());
                assertNotNull(session.getMountOperationId());
                var row = fixture.sessions.findById(fixture.scope, "runtime");
                fixture.ownership.release(fixture.context, new RuntimeSessionRecord(session, row.getBindingId(),
                        row.getRuntimeGeneration(), row.getState(), row.getVersion(), row.getLastActiveAt()), binding, fixture.bindings);
            };
            var failure = retryError(fixture.service.releaseOriginal("harness", "runtime",
                    binding.getBindingId(), binding.getGeneration(), null));
            assertEquals("runtime_admission_closed", failure.getCode());
            assertEquals(RuntimeSessionRecord.State.RELEASING, fixture.sessions.findById(fixture.scope, "runtime").getState());
            fixture.onDetach = session -> {
                assertEquals(current, session.getScope().getLifecycleAuthority());
                assertNotNull(session.getMountOperationId());
                var row = fixture.sessions.findById(fixture.scope, "runtime");
                fixture.ownership.release(fixture.context, new RuntimeSessionRecord(session, row.getBindingId(),
                        row.getRuntimeGeneration(), row.getState(), row.getVersion(), row.getLastActiveAt()), binding, fixture.bindings);
            };
            assertTrue(fixture.service.releaseOriginal("harness", "runtime",
                    binding.getBindingId(), binding.getGeneration(), current).toCompletableFuture().join());
            assertEquals(RuntimeSessionRecord.State.RELEASED, fixture.sessions.findById(fixture.scope, "runtime").getState());
        }
    }

    @Test
    void sharedDrainUsesTakeoverClaimInsteadOfCachedAcquisition() throws Exception {
        try (var fixture = new Fixture(newDataSource(), "workspace")) {
            var first = fixture.authority;
            var current = new RuntimeLifecycleAuthority(first.operationId(), 2);
            var jdbc = fixture.jdbc;
            var binding = fixture.service.warm("harness").toCompletableFuture().join();
            try (var connection = fixture.source.getConnection()) {
                com.alibaba.qwen.code.runtimebroker.persistence.RuntimeAdmissionFences.beginHarnessLifecycle(
                        connection, "tenant", "harness", first.operationId());
            }
            fixture.claimLifecycle();
            fixture.service.acquirePinned("harness", "runtime", "bootstrap", first, null,
                    binding.getBindingId(), binding.getGeneration()).toCompletableFuture().join();
            jdbc.update("UPDATE ma_session_head SET phase = 'DRAINING', claim_generation = 2");
            fixture.onDetach = session -> {
                assertEquals(current, session.getScope().getLifecycleAuthority());
                assertNotNull(session.getMountOperationId());
                assertEquals(jdbc.queryForObject("SELECT mount_operation_id FROM ma_runtime_session", String.class),
                        session.getMountOperationId());
            };
            java.util.function.Function<RuntimeLifecycleAuthority, CompletionStage<Void>> drain = authority ->
                    fixture.service.drainHarnessResources("tenant", "harness", authority, false);
            assertEquals("runtime_admission_closed", retryFailure(drain.apply(null)));
            assertEquals("runtime_admission_closed", retryFailure(drain.apply(first)));
            jdbc.update("UPDATE ma_session_head SET claim_lease_until = 1");
            assertEquals("runtime_admission_closed", retryFailure(drain.apply(current)));
            jdbc.update("UPDATE ma_session_head SET claim_lease_until = ?", fixture.clock.millis() + 60_000);
            assertFalse(fixture.events.contains("detach"));
            drain.apply(current).toCompletableFuture().join();
            assertTrue(fixture.events.contains("detach"));
            assertEquals(RuntimeSessionRecord.State.RELEASED, fixture.sessions.findById(fixture.scope, "runtime").getState());
            assertEquals(RuntimeBindingRecord.State.READY, fixture.binding().getState());
        }
    }

    @Test
    void coldReconcileLossRevalidatesLifecycleClaimAndAllowsCurrentRetry() throws Exception {
        try (var fixture = new Fixture()) {
            fixture.acquireAndExecute();
            var original = fixture.binding();
            var claim = fixture.authority;
            fixture.service.requestHarnessDrain("tenant", "harness");
            fixture.jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind,"
                            + " tenant_id, session_id, target_kind, target_id, request_digest, request_json, state, phase,"
                            + " lifecycle_protocol_version, gmt_create, gmt_modified) VALUES (?, 'SESSION', 'harness', ?,"
                            + " 'CLOSE', 'tenant', 'harness', 'SESSION', 'harness', 'digest', '{}', 'RUNNING', 'RUNNING', 1, 1, 1)",
                    "b".repeat(64), claim.operationId());
            fixture.claimLifecycle();
            fixture.service.close();
            fixture.service = fixture.newService();
            fixture.onReconcile = () -> fixture.jdbc.update("UPDATE ma_session_head SET claim_generation = 2"
                    + " WHERE tenant_id = 'tenant' AND harness_session_id = 'harness'");
            fixture.reconcileObservation = RuntimeObservation.notFound(fixture.evidence(original), null);
            var failure = retryError(fixture.service.releaseOriginal("harness", "runtime",
                    original.getBindingId(), original.getGeneration(), claim));
            assertEquals("workspace_close_identity_unverified", failure.getCode());
            assertEquals("runtime_admission_closed", ((RuntimeBrokerException) failure.getCause()).getCode());
            assertEquals(RuntimeBindingRecord.State.DRAINING, fixture.binding().getState());
            assertEquals(RuntimeSessionRecord.State.READY,
                    fixture.sessions.findById(fixture.scope, "runtime").getState());
            var current = new RuntimeLifecycleAuthority(claim.operationId(), 2);
            assertTrue(fixture.service.releaseOriginal("harness", "runtime",
                    original.getBindingId(), original.getGeneration(), current).toCompletableFuture().join());
            assertEquals(RuntimeBindingRecord.State.RELEASED, fixture.binding().getState());
            assertEquals(RuntimeSessionRecord.State.RELEASED,
                    fixture.sessions.findById(fixture.scope, "runtime").getState());
        }
    }

    @Test
    void prepareSweepsLiveHoldWithCurrentLifecycleClaim() throws Exception {
        try (var fixture = new Fixture()) {
            fixture.service.warm("harness").toCompletableFuture().join();
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            fixture.service.admitTerminalHold("harness", "term-1").toCompletableFuture().join();
            var current = fixture.authority;
            var takeover = new RuntimeLifecycleAuthority(current.operationId(), 2);
            fixture.controlHandler = (session, operation) -> {
                assertEquals(takeover, session.getScope().getLifecycleAuthority());
                return CompletableFuture.completedFuture("terminal-terminate".equals(operation.get("kind"))
                        ? Map.of("state", "exited", "evidence", Map.of("exitCode", 0))
                        : Map.of("state", "running"));
            };
            fixture.service.requestHarnessDrain("tenant", "harness");
            fixture.claimLifecycle();
            fixture.jdbc.update("UPDATE ma_session_head SET claim_generation = 2"
                    + " WHERE tenant_id = 'tenant' AND harness_session_id = 'harness'");
            fixture.service.prepareHarnessResources("tenant", "harness", takeover).toCompletableFuture().join();
            assertFalse(fixture.controlSessions.isEmpty());
            assertEquals(takeover, fixture.controlSessions.get(0).getScope().getLifecycleAuthority());
        }
    }

    @Test
    void releaseSweepAndDetachUseCurrentLifecycleClaimForLiveHold() throws Exception {
        try (var fixture = new Fixture()) {
            var binding = fixture.service.warm("harness").toCompletableFuture().join();
            fixture.service.admitTerminalHold("harness", "term-1").toCompletableFuture().join();
            var current = fixture.authority;
            fixture.controlHandler = (session, operation) -> {
                assertEquals(current, session.getScope().getLifecycleAuthority());
                return CompletableFuture.completedFuture("terminal-terminate".equals(operation.get("kind"))
                        ? Map.of("state", "exited", "evidence", Map.of("exitCode", 0))
                        : Map.of("state", "running"));
            };
            fixture.onDetach = session -> {
                assertEquals(current, session.getScope().getLifecycleAuthority());
                assertNotNull(session.getMountOperationId());
            };
            try (var connection = fixture.source.getConnection()) {
                com.alibaba.qwen.code.runtimebroker.persistence.RuntimeAdmissionFences.beginHarnessLifecycle(
                        connection, "tenant", "harness", current.operationId());
            }
            fixture.jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind,"
                            + " tenant_id, session_id, target_kind, target_id, request_digest, request_json, state, phase,"
                            + " lifecycle_protocol_version, gmt_create, gmt_modified) VALUES (?, 'SESSION', 'harness', ?,"
                            + " 'CLOSE', 'tenant', 'harness', 'SESSION', 'harness', 'digest', '{}', 'RUNNING', 'RUNNING', 1, 1, 1)",
                    "c".repeat(64), current.operationId());
            fixture.claimLifecycle();
            var terminal = "terminal-" + DigestUtils.sha256Hex("harness:term-1");
            assertTrue(fixture.service.releaseOriginal("harness", terminal, binding.getBindingId(),
                    binding.getGeneration(), current, true).toCompletableFuture().join());
            assertFalse(fixture.controlSessions.isEmpty());
            assertEquals(current, fixture.controlSessions.get(0).getScope().getLifecycleAuthority());
            assertEquals(RuntimeSessionRecord.State.RELEASED,
                    fixture.sessions.findById(fixture.scope, terminal).getState());
        }
    }

    @Test
    void explicitRetryRefusesSessionIsolatedWorkspaceBindings() {
        try (var fixture = new Fixture()) {
            var service = fixture.service;
            assertEquals(RuntimeBindingRecord.State.READY,
                    service.warm("harness").toCompletableFuture().join().getState());
            assertEquals("runtime_broker_recovery_blocked",
                    retryFailure(service.retryInitialWorkspaceRuntime("tenant", "harness")));
        }
    }

    private static String retryFailure(CompletionStage<?> operation) {
        return retryError(operation).getCode();
    }

    private static RuntimeBrokerException retryError(CompletionStage<?> operation) {
        var error = assertThrows(CompletionException.class, () -> operation.toCompletableFuture().join());
        return (RuntimeBrokerException) error.getCause();
    }

    @Test
    void sessionDrainAttestsAndStopsTheOriginalUnleasedBinding() throws Exception {
        verifySessionDrainResumesOriginal(newDataSource());
    }

    static void verifySessionDrainResumesOriginal(DataSource source) throws Exception {
        try (var fixture = new Fixture(source, "session")) {
            var original = fixture.bindings.findOrCreate(fixture.request());
            assertNotNull(original.getProvisionSeed());
            assertNull(original.getLease());
            fixture.service.requestHarnessDrain("tenant", "harness");

            var warm = fixture.bindings.claimOperation(original.getBindingId(), "other-broker", Duration.ofMinutes(1));
            assertNotNull(warm);
            var pending = assertThrows(CompletionException.class, fixture::drain);
            assertEquals("runtime_close_claim_pending", ((RuntimeBrokerException) pending.getCause()).getCode());
            assertTrue(fixture.events.isEmpty());
            fixture.bindings.releaseOperation(original.getBindingId(), "other-broker", warm.getOperationGeneration());

            // The provider accepted the original request but never returned a lease.
            fixture.service.close();
            fixture.service = fixture.newService(Duration.ofSeconds(1));
            fixture.pendingProvision = new CompletableFuture<>();
            var stalled = fixture.service.drainHarnessSession("tenant", "harness").toCompletableFuture();
            var timeout = assertThrows(CompletionException.class, () -> stalled.orTimeout(12, TimeUnit.SECONDS).join());
            assertEquals("runtime_broker_provision_timeout", ((RuntimeBrokerException) timeout.getCause()).getCode());
            var parked = fixture.binding();
            assertEquals(RuntimeBindingRecord.State.PROVISIONING, parked.getState());
            assertNotNull(parked.getResourceHandle());
            assertNull(parked.getLease());
            assertNull(parked.getDrainReceipt());
            assertFalse(parked.isDrainRequested());
            assertNull(parked.getOperationOwner());

            fixture.pendingProvision = null;
            fixture.drain();

            var released = fixture.binding();
            assertEquals(RuntimeBindingRecord.State.RELEASED, released.getState());
            assertEquals(original.getProvisionSeed(), released.getProvisionSeed());
            assertEquals(parked.getResourceHandle(), released.getResourceHandle());
            assertEquals(List.of(original.getProvisionSeed(), original.getProvisionSeed()), fixture.provisionedSeeds);
            assertEquals(List.of("ensure", "provision", "ensure", "provision", "attest", "stop"), fixture.events);
            assertEquals(fixture.lease(original.getProvisionSeed()).getLeaseId(), fixture.stopped.getLease().getLeaseId());
            assertNotNull(released.getDrainReceipt());
            assertTrue(released.getDrainReceipt().matches(released));
            try (var connection = fixture.source.getConnection()) {
                connection.setAutoCommit(false);
                fixture.bindings.verifyHarnessStopped(connection, "tenant", "harness");
                connection.rollback();
            }
            fixture.insertSession("other-session");
            var other = fixture.service.acquire("other-session", "other-runtime", "bootstrap").toCompletableFuture().join();
            assertEquals(RuntimeSessionRecord.State.READY, other.getState());
            assertEquals(RuntimeBindingRecord.State.RELEASED, fixture.binding().getState());
        }
    }

    @Test
    void storageRetirementRetriesTheOriginalWhenAttestationFails() throws IOException {
        verifyStorageRetirementResumesOriginal(newDataSource());
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void sharedExternalRetirementAcknowledgesDeletedSessionToolsAndAdmitsRetiredDelete(boolean extensionProfile) {
        verifySharedExternalRetirementWithDeletedSession(newDataSource(), extensionProfile);
    }

    @Test
    void idleExternalReleasePreservesSessionAndAllowsReacquisition() {
        verifyIdleRelease(newDataSource(), WorkspaceExecutionProfile.CAPABILITY_DIGEST, "normal");
    }

    @ParameterizedTest
    @ValueSource(strings = {"normal", "successor"})
    void individualShellReleaseProtectsTheCurrentHolder(String fault) {
        verifyIdleRelease(newDataSource(), WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST, fault);
    }

    @Test
    void deniedAcquisitionReleasesOnlyItsOwnSession() {
        verifyDeniedAcquisitionRelease(newDataSource());
    }

    static void verifyDeniedAcquisitionRelease(DataSource source) {
        verifyExternalRelease(source, WorkspaceExecutionProfile.CAPABILITY_DIGEST, false, false, "normal");
    }

    @Test
    void closeCancelledShellWaiterKeepsTheOriginalOwner() {
        verifyCancelledShellClose(newDataSource());
    }

    static void verifyCancelledShellClose(DataSource source) {
        verifyExternalRelease(source, WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST, false, false, "normal");
    }

    static void verifySharedExternalRetirementWithDeletedSession(DataSource source, boolean extensionProfile) {
        String digest = extensionProfile ? ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST
                : WorkspaceExecutionProfile.CAPABILITY_DIGEST;
        verifyExternalRelease(source, digest, true, false, "normal");
    }

    static void verifyIdleRelease(DataSource source, String digest, String fault) {
        verifyExternalRelease(source, digest, false, true, fault);
    }

    @ParameterizedTest
    @ValueSource(strings = {"expired", "empty", "successor", "receipt"})
    void interruptedIdleRelease(String fault) {
        verifyIdleRelease(newDataSource(), WorkspaceExecutionProfile.CAPABILITY_DIGEST, fault);
    }

    private static void verifyExternalRelease(DataSource source, String digest, boolean shared,
            boolean idleRelease, String fault) {
        var stopAttempts = new java.util.concurrent.atomic.AtomicInteger();
        var confirmed = new AtomicReference<RuntimeDrainReceipt>();
        boolean extensionProfile = ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST.equals(digest);
        boolean shell = WorkspaceExecutionProfile.isExternalShell(digest);
        String toolProfile = extensionProfile ? WorkspaceToolProfiles.SHELL
                : shell ? WorkspaceToolProfiles.EXTERNAL_SHELL : WorkspaceToolProfiles.EXTERNAL_FILES;
        var clock = new MutableClock();
        ManagedSchema.initialize(source);
        DataSource clocked = fakeClockDataSource(source, clock);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace", digest, shared ? "workspace" : "session");
        var bindings = spy(new JdbcRuntimeBindingRepository(clocked, new AesGcmSecretProtector("test", new byte[32])));
        var failOnce = new java.util.concurrent.atomic.AtomicBoolean(!fault.equals("normal") && !fault.equals("expired"));
        doAnswer(invocation -> {
            RuntimeBindingRecord replacement = invocation.getArgument(1);
            if (fault.equals("receipt") && replacement.getDrainReceipt() != null && failOnce.compareAndSet(true, false)) {
                throw new IllegalStateException("interrupted before JDBC receipt commit");
            }
            if (replacement.getState() == RuntimeBindingRecord.State.RELEASED && failOnce.compareAndSet(true, false)) {
                throw new IllegalStateException("interrupted after handback");
            }
            return invocation.callRealMethod();
        }).when(bindings).compareAndSet(org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.any());
        var sessions = new JdbcRuntimeSessionRepository(clocked);
        var executions = new JdbcToolExecutionRepository(clocked);
        var jdbc = new ManagedSchemaJdbcTemplate(clocked);
        var manager = new DataSourceTransactionManager(clocked);
        var ownership = new JdbcWorkspaceExecutionStore(jdbc, manager);
        var admission = org.mockito.Mockito.mock(
                com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry.class);
        org.mockito.Mockito.when(admission.externalExecutionAllowed(org.mockito.ArgumentMatchers.any())).thenReturn(true);
        org.mockito.Mockito.when(admission.externalExtensionsAllowed(org.mockito.ArgumentMatchers.any())).thenReturn(true);
        org.springframework.test.util.ReflectionTestUtils.setField(ownership, "externalAdmission", admission);
        var registrations = new ExternalStorageRegistrationStore(jdbc, manager);
        boolean personal = idleRelease || shell;
        registrations.registerExternalStorage("tenant", "register", new ExternalStorageRegistration(
                new ExternalStorageRegistration.ExternalStorageIdentity("provider", "physical", 1),
                personal ? new ExternalStorageRegistration.StorageAlias("workspace", "/alias/workspace", "/workspace",
                        "session", "local-user", true, null)
                        : new ExternalStorageRegistration.StorageAlias("workspace", "/alias/workspace", "/workspace")));
        String actor = personal ? "local-user" : "owner";
        byte[] actorKey = com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.actorKey("tenant", actor);
        new ExternalWorkspaceMaterializationStore(jdbc, manager)
                .materialize("tenant", "workspace", "Name", actor, "materialize", null);
        for (String id : List.of("s1", "s2")) {
            jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified, workspace_id,"
                    + " workspace_generation, workspace_storage_id, cwd_relative, context_config_ref, context_revision,"
                    + " workspace_config_ref, workspace_policy_ref, tool_profile, creator_actor_key)"
                    + " VALUES ('tenant', ?, 'qwen-code', 1, 1, 'workspace', 1, 'workspace', '.', ?, 1, ?, ?, ?, ?)",
                    id, WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, WorkspaceExecutionProfile.CONFIG_REF,
                    WorkspaceExecutionProfile.POLICY_REF, toolProfile, actorKey);
            jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id, gmt_modified)"
                    + " VALUES ('tenant', ?, 'SESSION', '', 1)", id);
        }
        var context = new ContextBinding("tenant", "workspace", 1, "workspace", ".",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        var resolver = org.mockito.Mockito.mock(
                com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeResolver.class);
        org.mockito.Mockito.when(resolver.savedBinding(org.mockito.ArgumentMatchers.anyString())).thenAnswer(invocation -> {
            String sessionId = invocation.getArgument(0);
            var rows = jdbc.queryForList(
                    "SELECT tenant_id, workspace_id, workspace_generation, workspace_storage_id, cwd_relative,"
                            + " context_config_ref, context_revision FROM ma_session WHERE tenant_id = 'tenant' AND session_id = ?",
                    sessionId);
            if (rows.isEmpty()) {
                throw com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore.unavailable();
            }
            var row = rows.getFirst();
            return new ContextBinding((String) row.get("tenant_id"), (String) row.get("workspace_id"),
                    ((Number) row.get("workspace_generation")).longValue(), (String) row.get("workspace_storage_id"),
                    (String) row.get("cwd_relative"), (String) row.get("context_config_ref"),
                    ((Number) row.get("context_revision")).longValue());
        });
        org.mockito.Mockito.when(resolver.resolve(org.mockito.ArgumentMatchers.anyString(), org.mockito.ArgumentMatchers.isNull()))
                .thenReturn(new com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeResolver.Resolved(context, scope));

        List<String> acknowledged = new ArrayList<>();
        List<RuntimeLifecycleAuthority> ackAuthorities = new ArrayList<>();
        WorkspacePhysicalTransport physical = org.mockito.Mockito.mock(WorkspacePhysicalTransport.class);
        org.mockito.Mockito.when(physical.attest(org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.any(),
                org.mockito.ArgumentMatchers.any())).thenAnswer(invocation -> {
            RuntimeLease lease = invocation.getArgument(0);
            RuntimeProvisionRequest req = invocation.getArgument(1);
            RuntimeProvisionSeed seed = invocation.getArgument(2);
            return CompletableFuture.completedFuture(new RuntimeAttestation(lease.getRuntimeInstanceId(),
                    seed.getGatewayIncarnation(), lease.getLeaseId(), lease.getEpoch(), req.getScope(),
                    seed.getProvisionRequestId(), req.getStorageId()));
        });
        org.mockito.Mockito.when(physical.installContext(org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.any(),
                org.mockito.ArgumentMatchers.anyString(), org.mockito.ArgumentMatchers.any()))
                .thenReturn(CompletableFuture.completedFuture(Map.of()));
        org.mockito.Mockito.when(physical.activateWorkspace(org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.any(),
                org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.anyBoolean()))
                .thenReturn(CompletableFuture.completedFuture(null));
        org.mockito.Mockito.when(physical.release(org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.any()))
                .thenReturn(CompletableFuture.completedFuture(true));
        org.mockito.Mockito.when(physical.acknowledgeV2(org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.any(),
                org.mockito.ArgumentMatchers.any())).thenAnswer(invocation -> {
            RuntimeSession rs = invocation.getArgument(1);
            Map<?, ?> ref = invocation.getArgument(2);
            ackAuthorities.add(rs.getScope().getLifecycleAuthority());
            acknowledged.add("v2:" + rs.getHarnessSessionId() + ":" + ref.get("callId"));
            if (confirmed.get() != null) {
                return CompletableFuture.failedFuture(new RuntimeBrokerException(403, "lease_fenced", "Stopped", false));
            }
            return CompletableFuture.completedFuture(null);
        });
        org.mockito.Mockito.when(physical.acknowledgeV4(org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.any(),
                org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.any()))
                .thenAnswer(invocation -> {
            RuntimeSession rs = invocation.getArgument(1);
            Map<?, ?> ref = invocation.getArgument(2);
            ackAuthorities.add(rs.getScope().getLifecycleAuthority());
            acknowledged.add("v4:" + rs.getHarnessSessionId() + ":" + ref.get("callId"));
            return CompletableFuture.completedFuture(null);
        });

        var transport = new com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeTransport(
                physical, resolver, ownership, bindings, sessions,
                ignored -> CompletableFuture.completedFuture(null));

        try (var bootIdentity = new ExternalWorkspaceProvisioner(new ExternalRuntimeClient() {
            public CompletionStage<Map<String, Object>> provision(Map<String, Object> ignored) {
                return CompletableFuture.failedFuture(new AssertionError("No remote provision"));
            }
            public CompletionStage<Map<String, Object>> observe(Map<String, Object> ignored) {
                return CompletableFuture.failedFuture(new AssertionError("No remote observe"));
            }
            public CompletionStage<Map<String, Object>> reattach(Map<String, Object> ignored) {
                return CompletableFuture.failedFuture(new AssertionError("No remote reattach"));
            }
        }, registrations, "provider", Duration.ofSeconds(5), extensionProfile ? EXTENSION_CACHE_DIRECTORY : null)) {
            RuntimeProvisioner rawProvider = new RuntimeProvisioner() {
                public String kind() { return ExternalWorkspaceProvisioner.KIND; }
                public RuntimeProvisionRequest createRequest(RuntimeScope selected, String isolation) {
                    return new RuntimeProvisionRequest(selected, isolation, kind(), "workspace");
                }
                public boolean supportsDrainedStop() { return true; }
                public boolean supportsDrainedStop(RuntimeBindingRecord binding) {
                    return bootIdentity.supportsDrainedStop(binding);
                }
                public RuntimeProvisioner drainProvisioner(RuntimeBindingRecord binding) {
                    return bootIdentity.drainProvisioner(binding) == null ? null : this;
                }
                public void reserveResource(RuntimeBindingRecord binding) {
                    bootIdentity.reserveResource(binding);
                }
                public boolean supportsStartupRecovery(RuntimeResourceHandle handle) { return handle != null; }
                public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
                    throw new AssertionError("Seed required");
                }
                public CompletionStage<RuntimeResourceHandle> ensureResource(RuntimeProvisionRequest request,
                        RuntimeProvisionSeed seed, RuntimeResourceHandle handle) {
                    return bootIdentity.ensureResource(request, seed, handle);
                }
                public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
                    return CompletableFuture.completedFuture(new RuntimeLease(seed.getProvisionalRuntimeId(),
                            URI.create("http://127.0.0.1:9999"), seed.getToken(), seed.getLeaseId(), seed.getEpoch()));
                }
                public CompletionStage<RuntimeObservation> reconcile(RuntimeProvisionRequest request,
                        RuntimeProvisionSeed seed, RuntimeResourceHandle handle, RuntimeLease previous) {
                    return CompletableFuture.completedFuture(RuntimeObservation.ready(handle, previous.getEndpoint(),
                            previous.getRuntimeInstanceId(), previous.getLeaseId(), previous.getEpoch()));
                }
                @Override
                public CompletionStage<RuntimeDrainReceipt> recoverDrainReceipt(RuntimeBindingRecord binding) {
                    assertFalse(shell, "Shell requires the original Worker stop, never Files receipt replay");
                    return CompletableFuture.completedFuture(confirmed.get());
                }
                public CompletionStage<RuntimeDrainReceipt> stopDrained(RuntimeBindingRecord binding) {
                    if (idleRelease && stopAttempts.incrementAndGet() == 1 && !fault.equals("receipt")) {
                        return CompletableFuture.failedFuture(new IllegalStateException("stop not confirmed"));
                    }
                    var receipt = extensionProfile
                            ? new RuntimeDrainReceipt(binding.getBindingId(), binding.getGeneration(),
                                    binding.getProvisionSeed().getProvisionRequestId(), binding.getResourceHandle(),
                                    clock.instant(), "developer-process-group", "process_group")
                            : new RuntimeDrainReceipt(binding.getBindingId(), binding.getGeneration(),
                                    binding.getProvisionSeed().getProvisionRequestId(), binding.getResourceHandle(),
                                    clock.instant());
                    if (fault.equals("receipt")) {
                        confirmed.set(receipt);
                    }
                    return CompletableFuture.completedFuture(receipt);
                }
            };
            var provisioner = new com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeProvisioner(
                    rawProvider, resolver, ownership, bindings);
            try (var service = RuntimeBrokerTestAccess.service(
                    ignored -> CompletableFuture.completedFuture(scope),
                    provisioner, transport, bindings, sessions, executions, "broker",
                    Duration.ofMinutes(1), Duration.ofMinutes(1), clock,
                    () -> UUID.randomUUID().toString())) {
                // 1. S1 attaches and records settled persisted tool executions (v2, plus v4 on extension profile).
                var rs1 = service.acquire("s1", "rs-1", "bootstrap").toCompletableFuture().join();
                var binding = bindings.findById(rs1.getBindingId());
                if (idleRelease) {
                    String id = binding.getBindingId();
                    long generation = binding.getGeneration();
                    assertFalse(service.isIdleBinding("tenant", id, generation));
                    assertFalse(service.releaseIdleBinding("tenant", "external/" + id, generation).toCompletableFuture().join());
                    String argsDigest = "sha256:" + DigestUtils.sha256Hex("write_file");
                    var execution = bindings.admitExecution(sessions, executions, ToolExecutionRecord.prepared(
                            "exec-write", "key-write", id, generation, "s1", "rs-1", "turn-1", "call-write", argsDigest,
                            Map.of("sessionId", "rs-1", "promptId", "turn-1", "callId", "call-write",
                                    "argsDigest", argsDigest, "dispatchMode", "deferred")));
                    var claim = executions.claimDispatch(execution.getExecutionCallId(), "broker", Duration.ofMinutes(1));
                    assertNotNull(executions.compareAndSet(claim, claim.withResult(
                            Map.of("executionStatus", "success", "responseParts", List.of()), 1, clock.instant()),
                            "broker", claim.getDispatchGeneration()));
                    assertTrue(service.release("s1", "rs-1").toCompletableFuture().join());
                    if (fault.equals("successor")) {
                        assertEquals("workspace_busy", retryFailure(service.acquire("s2", "rs-next", "bootstrap")));
                    } else if (shell) {
                        assertEquals("workspace_busy", retryFailure(service.acquire("s2", "rs-cancelled", "bootstrap")));
                        assertEquals("workspace_busy", retryFailure(service.acquire("s2", "rs-2", "bootstrap")));
                    }
                    assertTrue(ownership.hasHolder(binding));
                    assertFalse(service.isIdleBinding("other", id, generation));
                    assertFalse(service.isIdleBinding("tenant", id, generation + 1));
                    jdbc.update("UPDATE ma_session SET owner_only=1, owner_actor_key='other' WHERE session_id='s1'");
                    assertFalse(service.isIdleBinding("tenant", id, generation));
                    jdbc.update("UPDATE ma_session SET owner_only=0, owner_actor_key=NULL WHERE session_id='s1'");
                    jdbc.update("UPDATE ma_runtime_session SET is_rewind_pending=TRUE WHERE runtime_session_id='rs-1'");
                    assertFalse(service.isIdleBinding("tenant", id, generation));
                    jdbc.update("UPDATE ma_runtime_session SET is_rewind_pending=FALSE WHERE runtime_session_id='rs-1'");
                    if (shell) {
                        jdbc.update("""
                                INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_kind, operation_id,
                                    tenant_id, session_id, target_kind, target_id, request_digest, request_json, phase,
                                    state, gmt_create, gmt_modified) VALUES
                                ('out', 'PUBLICATION', 'pub', 'OUTPUT_FINISH', 'out', 'tenant', 's1', 'OUTPUT_CAPTURE',
                                    'pub', 'digest', '{}', 'VERIFYING', 'PENDING', 1, 1),
                                ('view', 'SESSION', 's1', 'TOOL_RESULT_PROJECTION', 'view', 'tenant', 's1', 'TOOL_EXECUTION',
                                    'exec-write', 'digest', '{}', 'PROJECTING', 'PENDING', 1, 1)
                                """);
                        assertFalse(service.isIdleBinding("tenant", id, generation));
                        jdbc.update("UPDATE ma_operation SET state='SUCCEEDED' WHERE operation_id='out'");
                        jdbc.update("UPDATE ma_operation SET state='LEASED', claim_until=123 WHERE operation_id='view'");
                        assertFalse(service.releaseIdleBinding("tenant", "external/" + id, generation).toCompletableFuture().join());
                        jdbc.update("UPDATE ma_operation SET state='PENDING', claim_until=NULL WHERE operation_id='view'");
                    }
                    assertEquals(0, stopAttempts.get());
                    assertTrue(service.isIdleBinding("tenant", id, generation));
                    if (shell) {
                        assertFalse(service.drainPersonalFiles("tenant", "workspace", binding.getLease().getLeaseId(),
                                binding.getLease().getRuntimeInstanceId()).toCompletableFuture().join());
                    }
                    assertFalse(service.releaseIdleBinding("tenant", id, generation).toCompletableFuture().join());
                    assertThrows(java.util.concurrent.CompletionException.class, () ->
                            service.releaseIdleBinding("tenant", "external/" + id, generation).toCompletableFuture().join());
                    var interrupted = bindings.findById(id);
                    assertEquals(RuntimeBindingRecord.State.DRAINING, interrupted.getState());
                    assertNull(interrupted.getDrainReceipt());
                    assertTrue(ownership.hasHolder(interrupted));
                    if (fault.equals("receipt")) {
                        assertTrue(confirmed.get().matches(interrupted));
                        assertFalse(failOnce.get());
                    }
                    if (fault.equals("expired")) {
                        assertNotNull(bindings.claimOperation(id, "other-broker", Duration.ofSeconds(10)));
                        assertFalse(service.isIdleBinding("tenant", id, generation));
                        clock.now = clock.instant().plusSeconds(12);
                    }
                    if (failOnce.get()) {
                        assertThrows(java.util.concurrent.CompletionException.class, () ->
                                service.releaseIdleBinding("tenant", "external/" + id, generation).toCompletableFuture().join());
                        assertFalse(failOnce.get());
                        var saved = bindings.findById(id);
                        assertEquals(RuntimeBindingRecord.State.DRAINING, saved.getState());
                        assertTrue(saved.getDrainReceipt().matches(saved));
                        assertFalse(ownership.hasHolder(saved));
                        if (fault.equals("successor")) {
                            service.acquire("s2", "rs-next", "bootstrap").toCompletableFuture().join();
                        }
                        var after = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
                        assertTrue(service.isIdleBinding("tenant", id, generation));
                        assertTrue(service.releaseIdleBinding("tenant", "external/" + id, generation).toCompletableFuture().join());
                        assertEquals(after, jdbc.queryForMap("SELECT * FROM ma_storage_owner"));
                        assertEquals(2, stopAttempts.get());
                        assertEquals(RuntimeBindingRecord.State.RELEASED, bindings.findById(id).getState());
                        return;
                    }
                    assertTrue(service.isIdleBinding("tenant", id, generation));
                    assertTrue(service.releaseIdleBinding("tenant", "external/" + id, generation).toCompletableFuture().join());
                    assertNotNull(bindings.findById(id).getDrainReceipt());
                    assertFalse(ownership.hasHolder(binding));
                    assertEquals("ACTIVE", jdbc.queryForObject("SELECT status FROM ma_session WHERE session_id = 's1'", String.class));
                    int expected = fault.equals("receipt") ? 1 : 2;
                    assertEquals(expected, stopAttempts.get());
                    assertEquals(expected, acknowledged.size());
                    assertFalse(bindings.isHarnessDraining("tenant", "s1"));
                    var other = service.acquire("s2", "rs-2", "bootstrap").toCompletableFuture().join();
                    assertFalse(service.releaseIdleBinding("tenant", "external/" + id, generation).toCompletableFuture().join());
                    assertTrue(service.release("s2", "rs-2").toCompletableFuture().join());
                    if (shell) {
                        assertFalse(service.isIdleBinding("tenant", other.getBindingId(), other.getRuntimeGeneration()));
                        jdbc.update("""
                                INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest,
                                    status, gmt_create, gmt_modified)
                                VALUES ('tenant', 's2', 'cancelled', 'rs-cancelled', '[]', 'digest', 'CANCELLED', 1, 1)
                                """);
                        assertTrue(service.isIdleBinding("tenant", other.getBindingId(), other.getRuntimeGeneration()));
                        assertEquals(RuntimeSessionRecord.State.ACQUIRING, sessions.findById(scope, "rs-cancelled").getState());
                        jdbc.update("UPDATE ma_runtime_session SET mount_operation_id='mount' WHERE runtime_session_id='rs-cancelled'");
                        assertFalse(service.releaseIdleBinding("tenant", "external/" + other.getBindingId(), other.getRuntimeGeneration())
                                .toCompletableFuture().join());
                        jdbc.update("UPDATE ma_runtime_session SET mount_operation_id=NULL WHERE runtime_session_id='rs-cancelled'");
                    }
                    assertTrue(service.releaseIdleBinding("tenant", "external/" + other.getBindingId(), other.getRuntimeGeneration())
                            .toCompletableFuture().join());
                    if (shell) {
                        assertEquals(RuntimeSessionRecord.State.RELEASED, sessions.findById(scope, "rs-cancelled").getState());
                    }
                    var next = service.acquire("s1", "rs-new", "bootstrap").toCompletableFuture().join();
                    assertFalse(id.equals(next.getBindingId()));
                    assertTrue(next.getRuntimeGeneration() > generation);
                    return;
                }
                if (!shared) {
                    assertTrue(service.release("s1", "rs-1").toCompletableFuture().join());
                    assertEquals(RuntimeSessionRecord.State.RELEASED, sessions.findById(scope, "rs-1").getState());
                    var owner = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
                    assertTrue(ownership.hasHolder(binding));
                    assertEquals("workspace_busy", retryFailure(service.acquire("s2", "rs-2", "bootstrap")));
                    assertEquals(RuntimeSessionRecord.State.ACQUIRING, sessions.findById(scope, "rs-2").getState());
                    assertTrue(service.release("s2", "rs-2").toCompletableFuture().join());
                    assertEquals(RuntimeSessionRecord.State.RELEASED, sessions.findById(scope, "rs-2").getState());
                    assertEquals(owner, jdbc.queryForMap("SELECT * FROM ma_storage_owner"));
                    if (shell) {
                        var waiter = sessions.findById(scope, "rs-2");
                        jdbc.update("UPDATE ma_session SET status = 'CLOSING' WHERE session_id = 's2'");
                        service.requestHarnessDrain("tenant", "s2");
                        assertEquals("workspace_busy", retryFailure(service.drainHarnessSession("tenant", "s2")));
                        jdbc.update("""
                                INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest,
                                    status, gmt_create, gmt_modified)
                                VALUES ('tenant', 's2', 'cancelled', 'rs-2', '[]', 'digest', 'CANCELLED', 1, 1)
                                """);
                        jdbc.update("UPDATE ma_runtime_session SET execution_storage_id = ? WHERE runtime_session_id = 'rs-2'",
                                owner.get("physical_id"));
                        assertEquals("workspace_busy", retryFailure(service.drainHarnessSession("tenant", "s2")));
                        assertNull(bindings.findById(waiter.getBindingId()).getDrainReceipt());
                        jdbc.update("UPDATE ma_runtime_session SET execution_storage_id = NULL WHERE runtime_session_id = 'rs-2'");
                        service.drainHarnessSession("tenant", "s2").toCompletableFuture().join();
                        var stopped = bindings.findById(waiter.getBindingId());
                        assertEquals(RuntimeBindingRecord.State.RELEASED, stopped.getState());
                        assertTrue(stopped.getDrainReceipt().matches(stopped));
                        assertEquals(owner, jdbc.queryForMap("SELECT * FROM ma_storage_owner"));
                        var next = service.acquire("s1", "rs-next", "bootstrap").toCompletableFuture().join();
                        assertEquals(binding.getBindingId(), next.getBindingId());
                    }
                    return;
                }
                String writePayload = "{\"toolName\":\"write_file\",\"input\":{\"file_path\":\"a.txt\",\"content\":\"hi\"}}";
                String readPayload = "{\"toolName\":\"read_file\",\"input\":{\"file_path\":\"a.txt\"}}";
                Map<String, Object> writeRef = Map.of("sessionId", "rs-1", "promptId", "turn-1", "callId", "call-write",
                        "argsDigest", "sha256:" + DigestUtils.sha256Hex(writePayload), "dispatchMode", "deferred");
                Map<String, Object> readRef = extensionProfile
                        ? Map.of("sessionId", "rs-1", "promptId", "turn-1", "callId", "call-read-v4",
                                "argsDigest", "sha256:" + DigestUtils.sha256Hex(readPayload),
                                "dispatchMode", "deferred", "resultProtocol", 4)
                        : Map.of("sessionId", "rs-1", "promptId", "turn-1", "callId", "call-read",
                                "argsDigest", "sha256:" + DigestUtils.sha256Hex(readPayload), "dispatchMode", "deferred");
                Map<String, Object> settledResult = Map.of("executionStatus", "success", "responseParts", List.of());
                var writeExec = bindings.admitExecution(sessions, executions, ToolExecutionRecord.prepared(
                        "exec-write", "key-write", binding.getBindingId(), binding.getGeneration(),
                        "s1", "rs-1", "turn-1", "call-write", (String) writeRef.get("argsDigest"), writeRef));
                var writeClaim = executions.claimDispatch(writeExec.getExecutionCallId(), "broker", Duration.ofMinutes(1));
                assertNotNull(executions.compareAndSet(writeClaim, writeClaim.withResult(settledResult, 1, clock.instant()),
                        "broker", writeClaim.getDispatchGeneration()));
                var readExec = bindings.admitExecution(sessions, executions, ToolExecutionRecord.prepared(
                        "exec-read", "key-read", binding.getBindingId(), binding.getGeneration(),
                        "s1", "rs-1", "turn-1", (String) readRef.get("callId"), (String) readRef.get("argsDigest"), readRef));
                var readClaim = executions.claimDispatch(readExec.getExecutionCallId(), "broker", Duration.ofMinutes(1));
                assertNotNull(executions.compareAndSet(readClaim, readClaim.withResult(settledResult, 1, clock.instant()),
                        "broker", readClaim.getDispatchGeneration()));

                // 2. Delete S1: release its Runtime Session and record the durable deleted/retired state and drained head.
                assertTrue(service.release("s1", "rs-1").toCompletableFuture().join());
                assertEquals(RuntimeSessionRecord.State.RELEASED, sessions.findById(scope, "rs-1").getState());
                jdbc.update("UPDATE ma_session SET status = 'DELETED', deleted_at = 1, retired_at = 1"
                        + " WHERE tenant_id = 'tenant' AND session_id = 's1'");
                if (extensionProfile) {
                    jdbc.update("INSERT INTO ma_session_head (tenant_id, workspace_id, session_id, harness_session_id,"
                            + " head_kind, phase, state, writer_generation, journal_revision, committed_sequence,"
                            + " activation_epoch, compacted_through_revision, recovery_status, gmt_create, gmt_modified)"
                            + " VALUES ('tenant', 'workspace', 's1', 's1', 'MANAGED_SESSION', 'DRAINING', 'DELETED',"
                            + " 1, 1, 1, 1, 1, 'READY', 1, 1)");
                } else {
                    jdbc.update("INSERT INTO ma_session_head (tenant_id, harness_session_id, session_id, head_kind,"
                            + " phase, gmt_create, gmt_modified)"
                            + " VALUES ('tenant', 's1', 's1', 'HARNESS', 'DRAINING', 1, 1)");
                }

                // 3. Attach successor Session S2 to the same shared workspace binding.
                var rs2 = service.acquire("s2", "rs-2", "bootstrap").toCompletableFuture().join();
                assertEquals(binding.getBindingId(), rs2.getBindingId());

                // Negative check: while binding is still READY (non-draining), direct ack for deleted S1 must fail closed.
                var readyBinding = bindings.findById(binding.getBindingId());
                var v2Denied = assertThrows(RuntimeBrokerException.class, () -> transport.acknowledgeV2(
                        readyBinding.getLease(), rs1.getSession(), writeRef));
                assertEquals("workspace_close_identity_unverified", v2Denied.getCode());
                if (extensionProfile) {
                    var v4Denied = assertThrows(RuntimeBrokerException.class, () -> transport.acknowledgeV4(
                            readyBinding.getLease(), rs1.getSession(), readRef, settledResult, null));
                    assertEquals("workspace_close_identity_unverified", v4Denied.getCode());
                }
                assertTrue(acknowledged.isEmpty());

                // Wire real JdbcWorkspaceLifecycleStore to verify retired-workspace delete before and after retirement.
                @SuppressWarnings("unchecked")
                org.springframework.beans.factory.ObjectProvider<RuntimeBindingRepository> bindingProvider =
                        org.mockito.Mockito.mock(org.springframework.beans.factory.ObjectProvider.class);
                org.mockito.Mockito.when(bindingProvider.getIfAvailable()).thenReturn(bindings);
                var lifecycleStore = new com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceLifecycleStore(
                        jdbc, new com.fasterxml.jackson.databind.ObjectMapper(), bindingProvider);
                var properties = new com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties();
                properties.getHarness().setWorkspaceFilesEnabled(true);
                properties.getHarness().setWorkspaceShellEnabled(true);
                var agentStore = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(
                        jdbc, new com.fasterxml.jackson.databind.ObjectMapper(), clock, ignored -> {},
                        new com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry(jdbc),
                        properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules(), null, lifecycleStore);
                var retired = new com.alibaba.qwen.code.managedagent.contracts.session.SessionLifecycleStore.RetiredWorkspace(
                        "workspace", 1, "retire-op");
                int deleteProtocol = com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles
                        .lifecycleProtocol(toolProfile);

                // 4. Fence storage; before retirement completes, retired-workspace delete for S2 must refuse.
                var tx = new org.springframework.transaction.support.TransactionTemplate(manager);
                bindings.requestStorageFence("tenant", "workspace", "retire-op");
                var blockedDelete = assertThrows(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class,
                        () -> tx.execute(ignored -> agentStore.beginRetiredWorkspaceDelete("tenant", "s2", "owner",
                                "a".repeat(64), "delete-s2-before", "digest", true, deleteProtocol, retired)));
                assertEquals("workspace_close_identity_unverified", blockedDelete.getCode());

                // Per-Session lifecycle authority cannot retire or acknowledge a shared binding even when storage-fenced.
                var authority = new RuntimeLifecycleAuthority("delete-s1", 1);
                service.drainHarnessResources("tenant", "s1", authority, false).toCompletableFuture().join();
                assertEquals(RuntimeBindingRecord.State.READY, bindings.findById(binding.getBindingId()).getState());
                assertTrue(acknowledged.isEmpty());

                // A deleted member whose ma_session_head is still live (OPEN or ACTIVE) must still block retirement fail-closed.
                if (extensionProfile) {
                    jdbc.update("UPDATE ma_session_head SET state = 'ACTIVE'"
                            + " WHERE tenant_id = 'tenant' AND harness_session_id = 's1'");
                } else {
                    jdbc.update("UPDATE ma_session_head SET phase = 'OPEN'"
                            + " WHERE tenant_id = 'tenant' AND harness_session_id = 's1'");
                }
                var liveHeadFailure = assertThrows(CompletionException.class, () -> service.retireStorageBinding(
                        "tenant", "workspace", "retire-op", binding.getBindingId(), binding.getGeneration())
                        .toCompletableFuture().join());
                var liveHeadDenied = org.junit.jupiter.api.Assertions.assertInstanceOf(
                        RuntimeBrokerException.class, liveHeadFailure.getCause());
                assertEquals("workspace_close_identity_unverified", liveHeadDenied.getCode());
                assertTrue(acknowledged.isEmpty());
                assertNotNull(jdbc.queryForMap(
                        "SELECT holder_id FROM ma_storage_owner").get("holder_id"));
                if (extensionProfile) {
                    jdbc.update("UPDATE ma_session_head SET state = 'DELETED'"
                            + " WHERE tenant_id = 'tenant' AND harness_session_id = 's1'");
                } else {
                    jdbc.update("UPDATE ma_session_head SET phase = 'DRAINING'"
                            + " WHERE tenant_id = 'tenant' AND harness_session_id = 's1'");
                }

                // 5. Retire the shared workspace binding: acknowledges deleted S1's tools with no lifecycle authority,
                // stops worker, clears owner, releases binding.
                service.retireStorageBinding("tenant", "workspace", "retire-op",
                        binding.getBindingId(), binding.getGeneration()).toCompletableFuture().join();

                var released = bindings.findById(binding.getBindingId());
                assertEquals(RuntimeBindingRecord.State.RELEASED, released.getState());
                assertNotNull(released.getDrainReceipt());
                assertTrue(released.getDrainReceipt().matches(released));
                assertEquals(RuntimeSessionRecord.State.RELEASED, sessions.findById(scope, "rs-2").getState());
                assertTrue(acknowledged.contains("v2:s1:call-write"));
                assertTrue(acknowledged.contains(extensionProfile ? "v4:s1:call-read-v4" : "v2:s1:call-read"));
                assertEquals(2, ackAuthorities.size());
                assertTrue(ackAuthorities.stream().allMatch(java.util.Objects::isNull),
                        "Shared storage retirement never attaches a per-Session lifecycle authority");
                var ownerRow = jdbc.queryForMap(
                        "SELECT holder_id, binding_id, runtime_generation, runtime_session_id FROM ma_storage_owner");
                assertNull(ownerRow.get("holder_id"));
                assertNull(ownerRow.get("binding_id"));
                assertNull(ownerRow.get("runtime_generation"));
                assertNull(ownerRow.get("runtime_session_id"));

                // 6. Now retired-workspace delete for S2 succeeds.
                var deleteOp = tx.execute(ignored -> agentStore.beginRetiredWorkspaceDelete("tenant", "s2", "owner",
                        "a".repeat(64), "delete-s2", "digest", true, deleteProtocol, retired));
                assertNotNull(deleteOp.operation().operationId());
                assertEquals("DELETING", jdbc.queryForObject(
                        "SELECT status FROM ma_session WHERE tenant_id = 'tenant' AND session_id = 's2'", String.class));
            }
        }
    }

    @Test
    void sharedExternalRetirementAckWithLifecycleAuthorityFailsClosedWhileUnscopedRetirementSucceeds() {
        verifySharedExternalRetirementAckLifecycleAuthorityBoundary(newDataSource());
    }

    static void verifySharedExternalRetirementAckLifecycleAuthorityBoundary(DataSource source) {
        var clock = new MutableClock();
        ManagedSchema.initialize(source);
        DataSource clocked = fakeClockDataSource(source, clock);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "workspace");
        var bindings = new JdbcRuntimeBindingRepository(clocked, new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(clocked);
        var executions = new JdbcToolExecutionRepository(clocked);
        var jdbc = new ManagedSchemaJdbcTemplate(clocked);
        var manager = new DataSourceTransactionManager(clocked);
        var ownership = new JdbcWorkspaceExecutionStore(jdbc, manager);
        var admission = org.mockito.Mockito.mock(
                com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry.class);
        org.mockito.Mockito.when(admission.externalExecutionAllowed(org.mockito.ArgumentMatchers.any())).thenReturn(true);
        org.mockito.Mockito.when(admission.externalExtensionsAllowed(org.mockito.ArgumentMatchers.any())).thenReturn(true);
        org.springframework.test.util.ReflectionTestUtils.setField(ownership, "externalAdmission", admission);
        var registrations = new ExternalStorageRegistrationStore(jdbc, manager);
        registrations.registerExternalStorage("tenant", "register", new ExternalStorageRegistration(
                new ExternalStorageRegistration.ExternalStorageIdentity("provider", "physical", 1),
                new ExternalStorageRegistration.StorageAlias("workspace", "/alias/workspace", "/workspace")));
        byte[] actorKey = com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.actorKey("tenant", "owner");
        new ExternalWorkspaceMaterializationStore(jdbc, manager)
                .materialize("tenant", "workspace", "Name", "owner", "materialize", null);
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified, workspace_id,"
                + " workspace_generation, workspace_storage_id, cwd_relative, context_config_ref, context_revision,"
                + " workspace_config_ref, workspace_policy_ref, tool_profile, creator_actor_key)"
                + " VALUES ('tenant', 's1', 'qwen-code', 1, 1, 'workspace', 1, 'workspace', '.', ?, 1, ?, ?, ?, ?)",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF,
                com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles.SHELL, actorKey);
        var context = new ContextBinding("tenant", "workspace", 1, "workspace", ".",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        var resolver = org.mockito.Mockito.mock(
                com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeResolver.class);
        org.mockito.Mockito.when(resolver.savedBinding("s1")).thenReturn(context);
        org.mockito.Mockito.when(resolver.resolve("s1", null))
                .thenReturn(new com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeResolver.Resolved(context, scope));

        List<String> acknowledged = new ArrayList<>();
        WorkspacePhysicalTransport physical = org.mockito.Mockito.mock(WorkspacePhysicalTransport.class);
        org.mockito.Mockito.when(physical.attest(org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.any(),
                org.mockito.ArgumentMatchers.any())).thenAnswer(invocation -> {
            RuntimeLease lease = invocation.getArgument(0);
            RuntimeProvisionRequest req = invocation.getArgument(1);
            RuntimeProvisionSeed seed = invocation.getArgument(2);
            return CompletableFuture.completedFuture(new RuntimeAttestation(lease.getRuntimeInstanceId(),
                    seed.getGatewayIncarnation(), lease.getLeaseId(), lease.getEpoch(), req.getScope(),
                    seed.getProvisionRequestId(), req.getStorageId()));
        });
        org.mockito.Mockito.when(physical.installContext(org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.any(),
                org.mockito.ArgumentMatchers.anyString(), org.mockito.ArgumentMatchers.any()))
                .thenReturn(CompletableFuture.completedFuture(Map.of()));
        org.mockito.Mockito.when(physical.activateWorkspace(org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.any(),
                org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.anyBoolean()))
                .thenReturn(CompletableFuture.completedFuture(null));
        org.mockito.Mockito.when(physical.release(org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.any()))
                .thenReturn(CompletableFuture.completedFuture(true));
        org.mockito.Mockito.when(physical.acknowledgeV2(org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.any(),
                org.mockito.ArgumentMatchers.any())).thenAnswer(invocation -> {
            RuntimeSession rs = invocation.getArgument(1);
            assertNull(rs.getScope().getLifecycleAuthority());
            acknowledged.add("v2:" + rs.getHarnessSessionId());
            return CompletableFuture.completedFuture(null);
        });
        org.mockito.Mockito.when(physical.acknowledgeV4(org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.any(),
                org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.any(), org.mockito.ArgumentMatchers.any()))
                .thenAnswer(invocation -> {
            RuntimeSession rs = invocation.getArgument(1);
            assertNull(rs.getScope().getLifecycleAuthority());
            acknowledged.add("v4:" + rs.getHarnessSessionId());
            return CompletableFuture.completedFuture(null);
        });

        var transport = new com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeTransport(
                physical, resolver, ownership, bindings, sessions,
                ignored -> CompletableFuture.completedFuture(null));

        try (var bootIdentity = new ExternalWorkspaceProvisioner(new ExternalRuntimeClient() {
            public CompletionStage<Map<String, Object>> provision(Map<String, Object> ignored) {
                return CompletableFuture.failedFuture(new AssertionError("No remote provision"));
            }
            public CompletionStage<Map<String, Object>> observe(Map<String, Object> ignored) {
                return CompletableFuture.failedFuture(new AssertionError("No remote observe"));
            }
            public CompletionStage<Map<String, Object>> reattach(Map<String, Object> ignored) {
                return CompletableFuture.failedFuture(new AssertionError("No remote reattach"));
            }
        }, registrations, "provider", Duration.ofSeconds(5), EXTENSION_CACHE_DIRECTORY)) {
            RuntimeProvisioner rawProvider = new RuntimeProvisioner() {
                public String kind() { return ExternalWorkspaceProvisioner.KIND; }
                public RuntimeProvisionRequest createRequest(RuntimeScope selected, String isolation) {
                    return new RuntimeProvisionRequest(selected, isolation, kind(), "workspace");
                }
                public boolean supportsDrainedStop() { return true; }
                public boolean supportsDrainedStop(RuntimeBindingRecord binding) {
                    return bootIdentity.supportsDrainedStop(binding);
                }
                public RuntimeProvisioner drainProvisioner(RuntimeBindingRecord binding) {
                    return bootIdentity.drainProvisioner(binding) == null ? null : this;
                }
                public void reserveResource(RuntimeBindingRecord binding) {
                    bootIdentity.reserveResource(binding);
                }
                public boolean supportsStartupRecovery(RuntimeResourceHandle handle) { return handle != null; }
                public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
                    throw new AssertionError("Seed required");
                }
                public CompletionStage<RuntimeResourceHandle> ensureResource(RuntimeProvisionRequest request,
                        RuntimeProvisionSeed seed, RuntimeResourceHandle handle) {
                    return bootIdentity.ensureResource(request, seed, handle);
                }
                public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
                    return CompletableFuture.completedFuture(new RuntimeLease(seed.getProvisionalRuntimeId(),
                            URI.create("http://127.0.0.1:9999"), seed.getToken(), seed.getLeaseId(), seed.getEpoch()));
                }
                public CompletionStage<RuntimeObservation> reconcile(RuntimeProvisionRequest request,
                        RuntimeProvisionSeed seed, RuntimeResourceHandle handle, RuntimeLease previous) {
                    return CompletableFuture.completedFuture(RuntimeObservation.ready(handle, previous.getEndpoint(),
                            previous.getRuntimeInstanceId(), previous.getLeaseId(), previous.getEpoch()));
                }
                public CompletionStage<RuntimeDrainReceipt> stopDrained(RuntimeBindingRecord binding) {
                    return CompletableFuture.completedFuture(new RuntimeDrainReceipt(binding.getBindingId(),
                            binding.getGeneration(), binding.getProvisionSeed().getProvisionRequestId(),
                            binding.getResourceHandle(), clock.instant(), "developer-process-group", "process_group"));
                }
            };
            var provisioner = new com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeProvisioner(
                    rawProvider, resolver, ownership, bindings);
            try (var service = RuntimeBrokerTestAccess.service(
                    ignored -> CompletableFuture.completedFuture(scope),
                    provisioner, transport, bindings, sessions, executions, "broker",
                    Duration.ofMinutes(1), Duration.ofMinutes(1), clock,
                    () -> UUID.randomUUID().toString())) {
                var rs1 = service.acquire("s1", "rs-1", "bootstrap").toCompletableFuture().join();
                var binding = bindings.findById(rs1.getBindingId());
                Map<String, Object> v2Ref = Map.of("sessionId", "rs-1", "promptId", "turn-1", "callId", "call-v2",
                        "argsDigest", "sha256:" + DigestUtils.sha256Hex("v2"), "dispatchMode", "deferred");
                Map<String, Object> v4Ref = Map.of("sessionId", "rs-1", "promptId", "turn-1", "callId", "call-v4",
                        "argsDigest", "sha256:" + DigestUtils.sha256Hex("v4"),
                        "dispatchMode", "deferred", "resultProtocol", 4);
                Map<String, Object> settledResult = Map.of("executionStatus", "success", "responseParts", List.of());
                var v2Exec = bindings.admitExecution(sessions, executions, ToolExecutionRecord.prepared(
                        "exec-v2", "key-v2", binding.getBindingId(), binding.getGeneration(),
                        "s1", "rs-1", "turn-1", "call-v2", (String) v2Ref.get("argsDigest"), v2Ref));
                var v2Claim = executions.claimDispatch(v2Exec.getExecutionCallId(), "broker", Duration.ofMinutes(1));
                var v2Settled = executions.compareAndSet(v2Claim, v2Claim.withResult(settledResult, 1, clock.instant()),
                        "broker", v2Claim.getDispatchGeneration());
                var v4Exec = bindings.admitExecution(sessions, executions, ToolExecutionRecord.prepared(
                        "exec-v4", "key-v4", binding.getBindingId(), binding.getGeneration(),
                        "s1", "rs-1", "turn-1", "call-v4", (String) v4Ref.get("argsDigest"), v4Ref));
                var v4Claim = executions.claimDispatch(v4Exec.getExecutionCallId(), "broker", Duration.ofMinutes(1));
                var v4Settled = executions.compareAndSet(v4Claim, v4Claim.withResult(settledResult, 1, clock.instant()),
                        "broker", v4Claim.getDispatchGeneration());

                // Delete S1 cleanly with a reclaimed MANAGED_SESSION head, then fence and enter DRAINING with a live claim.
                assertTrue(service.release("s1", "rs-1").toCompletableFuture().join());
                jdbc.update("UPDATE ma_session SET status = 'DELETED', deleted_at = 1, retired_at = 1"
                        + " WHERE tenant_id = 'tenant' AND session_id = 's1'");
                jdbc.update("INSERT INTO ma_session_head (tenant_id, workspace_id, session_id, harness_session_id,"
                        + " head_kind, phase, state, writer_generation, journal_revision, committed_sequence,"
                        + " activation_epoch, compacted_through_revision, recovery_status, gmt_create, gmt_modified)"
                        + " VALUES ('tenant', 'workspace', 's1', 's1', 'MANAGED_SESSION', 'DRAINING', 'DELETED',"
                        + " 1, 1, 1, 1, 1, 'READY', 1, 1)");
                bindings.requestStorageFence("tenant", "workspace", "retire-op");
                var claimed = bindings.claimOperation(binding.getBindingId(), "broker", Duration.ofMinutes(1));
                var receipt = new RuntimeDrainReceipt(claimed.getBindingId(), claimed.getGeneration(),
                        claimed.getProvisionSeed().getProvisionRequestId(), claimed.getResourceHandle(),
                        clock.instant(), "developer-process-group", "process_group");
                var draining = bindings.compareAndSet(claimed, claimed.withDrainRequested(true, clock.instant())
                        .withState(RuntimeBindingRecord.State.DRAINING, claimed.getLease(), clock.instant())
                        .withDrainReceipt(receipt));
                assertNotNull(draining);

                // Driving RuntimeToolAcknowledgements with a per-Session lifecycle authority must fail closed on both v2 and v4.
                var authority = new RuntimeLifecycleAuthority("delete-s1", 1);
                var authorizedBinding = draining.withLifecycleAuthority(authority);
                var v2WithAuthority = assertThrows(RuntimeBrokerException.class, () ->
                        BrokerServiceTestAccess.acknowledgePersistedTools(sessions, transport, authorizedBinding, v2Settled));
                assertEquals("workspace_close_identity_unverified", v2WithAuthority.getCode());
                var v4WithAuthority = assertThrows(RuntimeBrokerException.class, () ->
                        BrokerServiceTestAccess.acknowledgePersistedTools(sessions, transport, authorizedBinding, v4Settled));
                assertEquals("workspace_close_identity_unverified", v4WithAuthority.getCode());
                assertTrue(acknowledged.isEmpty());

                // Driving releaseRetired with a per-Session lifecycle authority must also fail closed.
                var authorizedSession = new RuntimeSession("s1", "rs-1", "bootstrap",
                        scope.withLifecycleAuthority(authority));
                var releaseWithAuthority = assertThrows(RuntimeBrokerException.class, () ->
                        transport.releaseRetired(draining.getLease(), authorizedSession));
                assertEquals("workspace_close_identity_unverified", releaseWithAuthority.getCode());
                assertNotNull(jdbc.queryForMap("SELECT holder_id FROM ma_storage_owner").get("holder_id"));

                // The actual shared-storage retirement shape (authority == null) succeeds for both v2 and v4 and clears the holder.
                BrokerServiceTestAccess.acknowledgePersistedTools(sessions, transport, draining, v2Settled)
                        .toCompletableFuture().join();
                BrokerServiceTestAccess.acknowledgePersistedTools(sessions, transport, draining, v4Settled)
                        .toCompletableFuture().join();
                assertEquals(List.of("v2:s1", "v4:s1"), acknowledged);
                assertTrue(transport.releaseRetired(draining.getLease(), rs1.getSession())
                        .toCompletableFuture().join());
                assertNull(jdbc.queryForMap("SELECT holder_id FROM ma_storage_owner").get("holder_id"));
            }
        }
    }

    static void verifyStorageRetirementResumesOriginal(DataSource source) throws IOException {
        try (var fixture = new Fixture(source, "workspace")) {
            fixture.providerResponds(503);
            assertThrows(CompletionException.class, () ->
                    fixture.service.warm("harness").toCompletableFuture().join());
            var original = fixture.binding();
            assertNotNull(original.getResourceHandle());
            assertTrue(HarnessOwnership.sharesRuntimeSessions(original.getRequest()));
            fixture.events.clear();
            fixture.provisionedSeeds.clear();
            fixture.service.requestHarnessDrain("tenant", "harness");
            fixture.bindings.requestStorageFence("tenant", "workspace", "retire");
            fixture.drain();
            fixture.service.prepareHarnessResources("tenant", "harness", null).toCompletableFuture().join();
            fixture.service.drainHarnessResources("tenant", "harness", null, false).toCompletableFuture().join();
            assertTrue(fixture.events.isEmpty(), "Session cleanup cannot resume or stop a shared worker even with storage fenced");

            var unavailable = assertThrows(CompletionException.class, () -> fixture.retire(original));
            var providerFailure = (RuntimeBrokerException) unavailable.getCause();
            assertEquals("runtime_external_provider_failed", providerFailure.getCode());
            assertTrue(providerFailure.isRetryable());
            assertNull(fixture.binding().getDrainReceipt());
            fixture.providerClient = null;
            fixture.failAttestation = true;

            var error = assertThrows(CompletionException.class, () -> fixture.retire(original));
            assertEquals("workspace_close_identity_unverified", ((RuntimeBrokerException) error.getCause()).getCode());
            var pending = fixture.binding();
            assertEquals(RuntimeBindingRecord.State.PROVISIONING, pending.getState());
            assertEquals(original.getResourceHandle(), pending.getResourceHandle());
            assertEquals(List.of(original.getProvisionSeed(), original.getProvisionSeed()), fixture.provisionedSeeds);
            assertNull(pending.getLease());
            assertNull(pending.getOperationOwner());
            assertNull(pending.getDrainReceipt());
            assertNull(fixture.stopped);

            fixture.failAttestation = false;
            fixture.retire(original);
            var released = fixture.binding();
            assertEquals(RuntimeBindingRecord.State.RELEASED, released.getState());
            assertEquals(original.getResourceHandle(), released.getResourceHandle());
            assertEquals(List.of(original.getProvisionSeed(), original.getProvisionSeed(), original.getProvisionSeed()),
                    fixture.provisionedSeeds);
            assertTrue(released.getDrainReceipt().matches(released));
        }
    }

    @Test
    void actualHostedDeferredProducerRejectsNonFileBeforeDispatch() {
        try (var fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            String payload = "{\"toolName\":\"web_fetch\",\"input\":{\"url\":\"https://example.test\"}}";
            var prepared = fixture.prepare(payload);
            fixture.events.clear();
            var error = assertThrows(CompletionException.class, () -> fixture.service.startExecution("harness", "runtime",
                    prepared.getExecutionCallId(), payload).toCompletableFuture().join());
            var refusal = (RuntimeBrokerException) error.getCause();
            assertEquals(400, refusal.getStatusCode());
            assertEquals("runtime_payload_invalid", refusal.getCode());
            assertFalse(fixture.events.contains("execute"));
            assertFalse(fixture.events.contains("ack"));
            var settled = fixture.executions.findByExecutionCallId(prepared.getExecutionCallId());
            assertTrue(settled.isSettled());
            assertEquals("not_started", settled.getExecutionStatus());
            assertEquals("workspace_tool_unsupported", ((Map<?, ?>) settled.getResult().get("error")).get("type"));
            assertTrue(fixture.service.release("harness", "runtime").toCompletableFuture().join());
            fixture.service.requestHarnessDrain("tenant", "harness");
            fixture.drain();
            assertEquals(RuntimeSessionRecord.State.RELEASED, fixture.sessions.findById(fixture.scope, "runtime").getState());
            assertEquals(RuntimeBindingRecord.State.RELEASED, fixture.binding().getState());
            assertEquals(List.of("detach", "ack", "stop", "cleanup"), fixture.events);
        }
    }

    @Test
    void withdrawalAfterAuthorizationStillDrainsWithoutReplay() {
        try (var fixture = new Fixture()) {
            var target = new DeploymentEvidence.Scope("provider", "pool", "build", "policy", "trust");
            var evidence = fixture.service.requireDeploymentEvidence(target);
            evidence.replace(1, new DeploymentEvidence.Snapshot(target, Instant.MAX, Instant.MAX));
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            String payload = "{\"toolName\":\"write_file\",\"input\":{\"file_path\":\"note.txt\",\"content\":\"saved\"}}";
            var prepared = fixture.prepare(payload);
            fixture.onLeaseCheck = () -> {
                var current = fixture.executions.findByExecutionCallId(prepared.getExecutionCallId());
                if (current.getState() == ToolExecutionRecord.State.EXECUTING) {
                    evidence.replace(2, null);
                }
            };
            fixture.events.clear();
            fixture.service.startExecution("harness", "runtime", prepared.getExecutionCallId(), payload).toCompletableFuture().join();
            var settled = fixture.executions.findByExecutionCallId(prepared.getExecutionCallId());
            assertNotNull(settled.getAuthorizedDispatchGeneration());
            assertEquals("not_started", settled.getExecutionStatus());
            assertTrue(fixture.events.isEmpty());
            assertTrue(fixture.service.release("harness", "runtime").toCompletableFuture().join());
            fixture.service.requestHarnessDrain("tenant", "harness");
            fixture.drain();
            assertEquals(List.of("detach", "ack", "stop", "cleanup"), fixture.events);
            assertEquals(RuntimeBindingRecord.State.RELEASED, fixture.binding().getState());
        }
    }

    @Test
    void anAllowedPreparedExecutionStillBlocksReleaseAndDrain() {
        try (var fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            var prepared = fixture.prepare("{\"toolName\":\"read_file\",\"input\":{\"file_path\":\"note.txt\"}}");
            fixture.events.clear();
            var error = assertThrows(CompletionException.class,
                    () -> fixture.service.release("harness", "runtime").toCompletableFuture().join());
            assertEquals("runtime_session_busy", ((RuntimeBrokerException) error.getCause()).getCode());
            fixture.service.requestHarnessDrain("tenant", "harness");
            assertThrows(CompletionException.class, fixture::drain);
            assertEquals(ToolExecutionRecord.State.PREPARED,
                    fixture.executions.findByExecutionCallId(prepared.getExecutionCallId()).getState());
            assertTrue(fixture.events.isEmpty());
        }
    }

    @Test
    void restartLostWithCommittedReceiptDrainsPastTheStaleSessionAndReleases() {
        retryCommittedCleanup(true);
    }

    private static void fenceDrainedBindingLost(Fixture fixture) {
        // The broker restart fences the drained binding LOST (invalidateBinding)
        // while its committed stop receipt survives; the close must admit that
        // receipt instead of permanently refusing and fencing the storage holder.
        fixture.clock.now = fixture.clock.now.plusSeconds(120);
        var claim = fixture.bindings.claimOperation("binding", "broker", Duration.ofMinutes(1));
        assertNotNull(claim);
        var fenced = fixture.bindings.compareAndSet(claim, claim.withState(
                RuntimeBindingRecord.State.LOST, claim.getLease(), fixture.clock.instant()));
        assertNotNull(fenced);
        assertEquals(RuntimeBindingRecord.State.LOST, fixture.binding().getState());
    }

    @Test
    void restartLostLiveWorkerWithoutReceiptStopsForReceiptAndReleases() {
        try (var fixture = new Fixture()) {
            fixture.acquireAndExecute();
            fixture.service.close();
            // The restart clears the broker's placements and fences the
            // still-READY binding LOST (invalidateBinding) with no committed
            // stop receipt; the worker is alive and its Session row is active.
            var ready = fixture.bindings.findById("binding");
            assertEquals(RuntimeBindingRecord.State.READY, ready.getState());
            assertNull(ready.getDrainReceipt());
            // invalidateBinding claims the operation before fencing READY to LOST.
            var claim = fixture.bindings.claimOperation("binding", "broker", Duration.ofMinutes(1));
            assertNotNull(claim);
            var fenced = fixture.bindings.compareAndSet(claim, claim.withState(
                    RuntimeBindingRecord.State.LOST, claim.getLease(), fixture.clock.instant()));
            assertNotNull(fenced);
            fixture.bindings.releaseOperation(fenced.getBindingId(), "broker", fenced.getOperationGeneration());
            assertTrue(fixture.sessions.countActiveByBinding("binding", fenced.getGeneration()) > 0);
            fixture.service = fixture.newService();
            fixture.service.requestHarnessDrain("tenant", "harness");
            fixture.events.clear();
            // R2-1: the close must stop the live worker for a receipt instead of
            // refusing before the drain claim and fencing the storage holder.
            fixture.drain();
            assertTrue(fixture.events.contains("stop"), "The live worker is stopped for the receipt");
            assertTrue(fixture.events.contains("cleanup"), "The retired holder is released after the receipt");
            assertNotNull(fixture.binding().getDrainReceipt());
            assertEquals(RuntimeBindingRecord.State.RELEASED, fixture.binding().getState());
            assertEquals(RuntimeSessionRecord.State.RELEASED,
                    fixture.sessions.findById(fixture.scope, "runtime").getState());
        }
    }

    @Test
    void drainReleasesExternalPlacementSlotOnCompletedRetirement() {
        try (var fixture = new Fixture()) {
            fixture.acquireAndExecute();
            var activeRequest = fixture.binding().getRequest();
            for (int n = 1; n < 1024; n++) {
                fixture.bootIdentity.ensureResource(activeRequest,
                        RuntimeProvisionSeed.create("fill-binding-" + n, 1), null).toCompletableFuture().join();
            }
            var overflow = RuntimeProvisionSeed.create("overflow-binding", 1);
            var exhausted = (RuntimeBrokerException) assertThrows(CompletionException.class,
                    () -> fixture.bootIdentity.ensureResource(activeRequest, overflow, null)
                            .toCompletableFuture().join()).getCause();
            assertEquals("runtime_external_capacity", exhausted.getCode());

            fixture.service.requestHarnessDrain("tenant", "harness");
            fixture.drain();
            assertEquals(RuntimeBindingRecord.State.RELEASED, fixture.binding().getState());
            assertEquals(1, fixture.forgottenBindings.size());
            assertEquals(RuntimeBindingRecord.State.RELEASED, fixture.forgottenBindings.getFirst().getState());
            assertEquals(fixture.binding().getBindingId(), fixture.forgottenBindings.getFirst().getBindingId());

            // Drain freed the retired binding's slot in ExternalWorkspaceProvisioner without restarting.
            assertNotNull(fixture.bootIdentity.ensureResource(activeRequest, overflow, null)
                    .toCompletableFuture().join());
        }
    }

    /** One UUID-named database per H2 fixture, kept alive for the JVM. */
    private static JdbcDataSource newDataSource() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:external-drain-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        return source;
    }

    /** Serves database clock reads and mount lease comparisons from the mutable fixture clock. */
    private static DataSource fakeClockDataSource(DataSource delegate, Clock clock) {
        return (DataSource) Proxy.newProxyInstance(
                DataSource.class.getClassLoader(),
                new Class<?>[] {DataSource.class}, (proxy, method, args) -> {
            try {
                if (!method.getName().startsWith("getConnection")) {
                    return method.invoke(delegate, args);
                }
                Connection connection = (Connection) method.invoke(delegate, args);
                return Proxy.newProxyInstance(Connection.class.getClassLoader(),
                        new Class<?>[] {Connection.class}, (cp, cm, ca) -> {
                    try {
                        if (cm.getName().equals("prepareStatement") && ca[0] instanceof String sql) {
                            String replacement = RuntimeBrokerTestAccess.substituteRepositoryClock(sql, clock.instant());
                            if (!replacement.equals(sql)) {
                                Object[] rewritten = ca.clone();
                                rewritten[0] = replacement;
                                return cm.invoke(connection, rewritten);
                            }
                        }
                        return cm.invoke(connection, ca);
                    } catch (java.lang.reflect.InvocationTargetException error) {
                        throw error.getCause();
                    }
                });
            } catch (java.lang.reflect.InvocationTargetException error) {
                throw error.getCause();
            }
        });
    }

    private static final class MutableClock extends Clock {
        private Instant now = Instant.parse("2026-10-26T00:00:00Z");
        public ZoneId getZone() { return ZoneOffset.UTC; }
        public Clock withZone(ZoneId zone) { return this; }
        public Instant instant() { return now; }
    }

    private static final class Fixture implements AutoCloseable {
        private final MutableClock clock = new MutableClock();
        private final RuntimeScope scope;
        private final DataSource source;
        private int bindingCount;
        private final JdbcRuntimeBindingRepository bindings;
        private RuntimeBindingRepository repository;
        private final RuntimeLifecycleAuthority authority = new RuntimeLifecycleAuthority("close-operation", 1);
        private boolean lifecycleCurrent = true;
        private boolean expireAtCleanup;
        private RuntimeLifecycleAuthority cleanupAuthority;
        private CompletableFuture<Void> pendingAck;
        private CompletableFuture<RuntimeResourceHandle> pendingEnsure;
        private boolean failAttestation;
        private boolean mismatchedIncarnation;
        private volatile CompletableFuture<Void> pendingAttestation;
        private CompletableFuture<Void> attestationStarted = new CompletableFuture<>();
        private final List<RuntimeProvisionSeed> provisionedSeeds = new ArrayList<>();
        private RuntimeResourceHandle ensuredHandle;
        private final List<String> acquiredSessionIds = new ArrayList<>();
        private final List<RuntimeLease> acquiredLeases = new ArrayList<>();
        private RuntimeBindingRecord stopped;
        private final JdbcRuntimeSessionRepository sessions;
        private final JdbcToolExecutionRepository executions;
        private final ManagedSchemaJdbcTemplate jdbc;
        private final JdbcWorkspaceExecutionStore ownership;
        private final ContextBinding context = new ContextBinding("tenant", "workspace", 1, "workspace", ".",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        // The stopped-release ownership guard verifies the boot identity the real
        // provisioner derives from the registration, so the ensure step uses it.
        private final ExternalWorkspaceProvisioner bootIdentity;
        private final RuntimeProvisioner brokerProvisioner;
        private final List<String> events = new ArrayList<>();
        private final List<RuntimeBindingRecord> forgottenBindings = new ArrayList<>();
        private boolean failAck;
        private boolean failCleanup;
        private boolean recordForgetEvent;
        private boolean refuseDetach;
        private java.util.function.Consumer<RuntimeSession> onDetach = ignored -> {};
        private RuntimeObservation reconcileObservation;
        private Runnable onReconcile;
        private java.util.function.BiFunction<RuntimeSession, Map<String, Object>, CompletionStage<Object>> controlHandler;
        private final List<RuntimeSession> controlSessions = new ArrayList<>();
        private HttpServer providerServer;
        private ExternalHttpRuntimeClient providerClient;
        private CompletableFuture<RuntimeDrainReceipt> pendingStop;
        private CompletableFuture<RuntimeLease> pendingProvision;
        private Runnable onLeaseCheck = () -> { };
        private final RuntimeProvisioner provider = new RuntimeProvisioner() {
            public boolean isUsable(RuntimeLease lease) {
                onLeaseCheck.run();
                return RuntimeProvisioner.super.isUsable(lease);
            }
            public String kind() { return ExternalWorkspaceProvisioner.KIND; }
            public RuntimeProvisionRequest createRequest(RuntimeScope selected, String isolation) {
                return new RuntimeProvisionRequest(selected, isolation, kind(), "workspace");
            }
            public boolean supportsDrainedStop() { return true; }
            public boolean supportsDrainedStop(RuntimeBindingRecord binding) {
                return bootIdentity.supportsDrainedStop(binding);
            }
            public RuntimeProvisioner drainProvisioner(RuntimeBindingRecord binding) {
                return bootIdentity.drainProvisioner(binding) == null ? null : this;
            }
            public void reserveResource(RuntimeBindingRecord binding) {
                bootIdentity.reserveResource(binding);
            }
            public boolean supportsStartupRecovery(RuntimeResourceHandle handle) { return handle != null; }
            public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) { throw new AssertionError("Seed required"); }
            public CompletionStage<RuntimeResourceHandle> ensureResource(RuntimeProvisionRequest request,
                    RuntimeProvisionSeed seed, RuntimeResourceHandle handle) {
                events.add("ensure");
                if (pendingEnsure != null) return pendingEnsure;
                return bootIdentity.ensureResource(request, seed, handle).thenApply(resource -> {
                    ensuredHandle = resource;
                    return resource;
                });
            }
            public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
                events.add("provision");
                provisionedSeeds.add(seed);
                if (pendingProvision != null) {
                    return pendingProvision;
                }
                return providerClient == null ? CompletableFuture.completedFuture(lease(seed))
                        : providerClient.provision(Map.of("protocolVersion", 1,
                                "provisionRequestId", seed.getProvisionRequestId())).thenApply(ignored -> lease(seed));
            }
            public CompletionStage<RuntimeObservation> reconcile(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
                    RuntimeResourceHandle handle, RuntimeLease previous) {
                events.add("reconcile");
                if (onReconcile != null) {
                    onReconcile.run();
                }
                if (reconcileObservation != null) {
                    return CompletableFuture.completedFuture(reconcileObservation);
                }
                var lease = lease(seed);
                return CompletableFuture.completedFuture(RuntimeObservation.ready(handle, lease.getEndpoint(),
                        lease.getRuntimeInstanceId(), lease.getLeaseId(), lease.getEpoch()));
            }
            public CompletionStage<RuntimeDrainReceipt> stopDrained(RuntimeBindingRecord binding) {
                events.add("stop");
                stopped = binding;
                assertTrue(executions.findByIdempotencyKey("key") == null || events.contains("ack"));
                return pendingStop == null ? CompletableFuture.completedFuture(receipt(binding)) : pendingStop;
            }
            @Override
            public void forgetPlacement(RuntimeBindingRecord binding) {
                forgottenBindings.add(binding);
                if (recordForgetEvent) {
                    events.add("forget");
                }
                bootIdentity.forgetPlacement(binding);
            }
        };
        private final RuntimeTransport transport = new RuntimeTransport() {
            public CompletionStage<RuntimeAttestation> attest(RuntimeLease lease, RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
                events.add("attest");
                if (failAttestation) {
                    return CompletableFuture.failedFuture(new RuntimeBrokerException(422,
                            "runtime_broker_attestation_conflict", "Original worker was not attested", false));
                }
                var incarnation = mismatchedIncarnation ? "another-worker" : seed.getGatewayIncarnation();
                var attestation = new RuntimeAttestation(lease.getRuntimeInstanceId(), incarnation,
                        lease.getLeaseId(), lease.getEpoch(), request.getScope(), seed.getProvisionRequestId(), request.getStorageId());
                var pending = pendingAttestation;
                if (pending != null) {
                    attestationStarted.complete(null);
                    return pending.thenApply(ignored -> attestation);
                }
                return CompletableFuture.completedFuture(attestation);
            }
            public CompletionStage<Void> acquire(RuntimeLease lease, RuntimeSession session) {
                acquiredSessionIds.add(session.getRuntimeSessionId());
                acquiredLeases.add(lease);
                return CompletableFuture.completedFuture(null);
            }
            public CompletionStage<Boolean> release(RuntimeLease lease, RuntimeSession session) {
                events.add("detach");
                onDetach.accept(session);
                return refuseDetach ? CompletableFuture.failedFuture(new RuntimeBrokerException(503,
                        "managed_runtime_owner_hold_pending", "Original worker still holds resources", true))
                        : CompletableFuture.completedFuture(true);
            }
            public CompletionStage<Boolean> releaseRetired(RuntimeLease lease, RuntimeSession session) {
                cleanupAuthority = session.getScope().getLifecycleAuthority();
                var current = binding();
                assertNotNull(current.getDrainReceipt(), "Receipt must commit before physical cleanup");
                assertTrue(current.getDrainReceipt().matches(current));
                assertTrue(current.hasLiveOperationAt(clock.instant()));
                if (repository != bindings) {
                    if (expireAtCleanup) {
                        events.add("cleanup-check");
                        lifecycleCurrent = false;
                    }
                    requireLifecycle(session.getScope().getLifecycleAuthority());
                }
                events.add("cleanup");
                return failCleanup ? CompletableFuture.failedFuture(new IllegalStateException("Crash boundary after receipt"))
                        : CompletableFuture.completedFuture(true);
            }
            public CompletionStage<Object> control(RuntimeLease lease, RuntimeSession session, Map<String, Object> operation) {
                controlSessions.add(session);
                if (controlHandler == null) {
                    throw new AssertionError("No controls expected");
                }
                return controlHandler.apply(session, operation);
            }
            public CompletionStage<Map<String, Object>> execute(RuntimeLease lease, RuntimeSession session, Map<String, Object> reference) {
                throw new AssertionError("Use real deferred payload route");
            }
            public CompletionStage<Map<String, Object>> execute(RuntimeLease lease, RuntimeSession session,
                    Map<String, Object> reference, Map<String, Object> payload) {
                events.add("execute");
                return CompletableFuture.completedFuture(Map.of("executionStatus", "success", "responseParts", List.of()));
            }
            public CompletionStage<Map<String, Object>> cancel(RuntimeLease lease, RuntimeSession session, Map<String, Object> reference) {
                throw new AssertionError("No cancellation expected");
            }
            public CompletionStage<Void> acknowledgeV2(RuntimeLease lease, RuntimeSession session, Map<String, Object> reference) {
                var saved = executions.findByIdempotencyKey("key");
                assertTrue(saved.isSettled());
                assertEquals(saved.getReference(), reference);
                assertFalse(reference.containsKey("toolName"), "Hosted producer does not persist toolName in its reference");
                assertTrue(binding().hasSameLease(lease));
                if (repository != bindings) {
                    requireLifecycle(session.getScope().getLifecycleAuthority());
                }
                events.add("ack");
                if (pendingAck != null) {
                    return pendingAck;
                }
                return failAck ? CompletableFuture.failedFuture(new IllegalStateException("Lost ACK"))
                        : CompletableFuture.completedFuture(null);
            }
        };
        private RuntimeBrokerService service;

        Fixture() {
            this(newDataSource(), "session");
        }

        Fixture(DataSource source, String isolation) {
            this(source, isolation, null);
        }

        Fixture(DataSource source, String isolation, ExternalRuntimeClient client) {
            ManagedSchema.initialize(source);
            this.source = fakeClockDataSource(source, clock);
            scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                    WorkspaceExecutionProfile.CAPABILITY_DIGEST, isolation);
            bindings = new JdbcRuntimeBindingRepository(this.source, new AesGcmSecretProtector("test", new byte[32]),
                    () -> bindingCount++ == 0 ? "binding" : UUID.randomUUID().toString());
            repository = bindings;
            sessions = new JdbcRuntimeSessionRepository(this.source);
            var executionStore = new JdbcToolExecutionRepository(this.source);
            executions = client == null ? executionStore : spy(executionStore);
            jdbc = new ManagedSchemaJdbcTemplate(this.source);
            var manager = new DataSourceTransactionManager(this.source);
            ownership = new JdbcWorkspaceExecutionStore(jdbc, manager);
            var registrations = new ExternalStorageRegistrationStore(jdbc, manager);
            bootIdentity = new ExternalWorkspaceProvisioner(client == null ? new ExternalRuntimeClient() {
                public CompletionStage<Map<String, Object>> provision(Map<String, Object> ignored) {
                    return CompletableFuture.failedFuture(new AssertionError("No allocation in drain fixture"));
                }
                public CompletionStage<Map<String, Object>> observe(Map<String, Object> ignored) {
                    return CompletableFuture.failedFuture(new AssertionError("No observation in drain fixture"));
                }
                public CompletionStage<Map<String, Object>> reattach(Map<String, Object> ignored) {
                    return CompletableFuture.failedFuture(new AssertionError("No reattach in drain fixture"));
                }
            } : client, registrations, "provider", Duration.ofSeconds(5));
            brokerProvisioner = client == null ? provider : bootIdentity;

            // The control plane registers the EXTERNAL storage, materializes the
            // Workspace and pins the Session root before the broker may drain it;
            // the stopped-release ownership guards read exactly those rows.
            registrations.registerExternalStorage("tenant", "register",
                    new ExternalStorageRegistration(
                            new ExternalStorageRegistration.ExternalStorageIdentity("provider", "physical", 1),
                            new ExternalStorageRegistration.StorageAlias("workspace", "/alias/workspace", "/workspace")));
            new ExternalWorkspaceMaterializationStore(jdbc, manager)
                    .materialize("tenant", "workspace", "Name", "actor", "materialize", null);
            insertSession("harness");
            service = newService();
        }

        void insertSession(String harnessSessionId) {
            jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified, workspace_id,"
                    + " workspace_generation, workspace_storage_id, cwd_relative, context_config_ref, context_revision,"
                    + " workspace_config_ref, workspace_policy_ref, tool_profile, creator_actor_key)"
                    + " VALUES ('tenant', ?, 'qwen-code', 1, 1, 'workspace', 1, 'workspace', '.', ?, 1, ?, ?, ?, 'actor')",
                    harnessSessionId, WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, WorkspaceExecutionProfile.CONFIG_REF,
                    WorkspaceExecutionProfile.POLICY_REF, "hosted-workspace-external-files/1");
        }

        RuntimeBrokerService newService() {
            return newService(Duration.ofMinutes(1));
        }

        RuntimeBrokerService newService(Duration operationLease) {
            return newService(operationLease, "broker");
        }

        RuntimeBrokerService newService(Duration operationLease, String owner) {
            return RuntimeBrokerTestAccess.service(
                    new HarnessSessionResolver() {
                        public CompletionStage<RuntimeScope> resolve(String id) {
                            return CompletableFuture.completedFuture(scope);
                        }
                        public CompletionStage<RuntimeScope> resolve(String id, RuntimeLifecycleAuthority claim) {
                            bindings.requireHarnessAdmission(request(), scope, id, claim);
                            return CompletableFuture.completedFuture(scope.withLifecycleAuthority(claim));
                        }
                    }, brokerProvisioner, transport, repository, sessions, executions, owner,
                    operationLease, Duration.ofMinutes(1), clock,
                    () -> UUID.randomUUID().toString());
        }
        // Lifecycle authorization is an external repository boundary here; MySQL tests
        // separately prove its real row locks and that rejected cleanup retains H.
        void installLifecycleGate() {
            repository = (RuntimeBindingRepository) java.lang.reflect.Proxy.newProxyInstance(
                    RuntimeBindingRepository.class.getClassLoader(), new Class<?>[] {RuntimeBindingRepository.class},
                    (proxy, method, args) -> {
                        if (method.getName().equals("requireHarnessCleanup")) {
                            requireLifecycle((RuntimeLifecycleAuthority) args[args.length - 1]);
                            return null;
                        }
                        try {
                            Object result = method.invoke(bindings, args);
                            // JDBC reloading never returns request-scoped authority, including
                            // the binding returned by receipt CAS and periodic renewal.
                            return result instanceof RuntimeBindingRecord binding ? binding.withLifecycleAuthority(null) : result;
                        } catch (java.lang.reflect.InvocationTargetException failure) {
                            throw failure.getCause();
                        }
                    });
        }
        void requireLifecycle(RuntimeLifecycleAuthority supplied) {
            assertEquals(authority, supplied, "Explicit lifecycle authority must survive repository reloads");
            if (!lifecycleCurrent) {
                throw new RuntimeBrokerException(409, "runtime_admission_closed", "Lifecycle claim changed", false);
            }
        }
        void providerResponds(int status) throws IOException {
            providerServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            providerServer.createContext("/provision", exchange -> {
                exchange.getRequestBody().readAllBytes();
                byte[] body = "not-json".getBytes(StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(status, body.length);
                exchange.getResponseBody().write(body);
                exchange.close();
            });
            providerServer.start();
            providerClient = new ExternalHttpRuntimeClient(URI.create("http://127.0.0.1:" + providerServer.getAddress().getPort()),
                    "test-provider-token-1234", Duration.ofSeconds(5));
        }
        RuntimeProvisionRequest request() {
            return provider.createRequest(scope, "session".equals(scope.getIsolationClass()) ? "harness" : null);
        }
        RuntimeBindingRecord binding() { return bindings.findById("binding"); }

        RuntimeRecoveryEvidence evidence(RuntimeBindingRecord binding) {
            var seed = binding.getProvisionSeed();
            return new RuntimeRecoveryEvidence("journal-lost", RuntimeRecoveryEvidence.Fact.JOURNAL_LOST,
                    "operator-attested:original", clock.instant(), "original-host",
                    seed.getProvisionRequestId(), seed.getProvisionalRuntimeId(), seed.getGatewayIncarnation(),
                    seed.getLeaseId(), seed.getEpoch(), binding.getResourceHandle());
        }

        void setDrainRequested(boolean requested) {
            assertEquals(1, jdbc.update("UPDATE ma_runtime_binding SET is_drain_requested = ? WHERE binding_id = 'binding'",
                    requested));
        }
        RuntimeLease lease(RuntimeProvisionSeed seed) {
            return new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:9999"),
                    seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        }
        RuntimeDrainReceipt receipt(RuntimeBindingRecord binding) {
            return new RuntimeDrainReceipt(binding.getBindingId(), binding.getGeneration(),
                    binding.getProvisionSeed().getProvisionRequestId(), binding.getResourceHandle(), clock.instant());
        }
        ToolExecutionRecord prepare(String payload) {
            return service.prepareExecution("harness", "runtime", "key", Map.of("sessionId", "runtime", "promptId", "turn",
                    "callId", "call", "argsDigest", "sha256:" + DigestUtils.sha256Hex(payload)), null).toCompletableFuture().join();
        }
        void acquireAndExecute() {
            service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            // The control plane claims storage ownership for the admitted Session
            // before any tool runs; the drain's stopped release verifies that holder.
            ownership.claim(context, sessions.findById(scope, "runtime"), bindings.findById("binding"), bindings);
            String payload = "{\"toolName\":\"write_file\",\"input\":{\"file_path\":\"note.txt\",\"content\":\"saved\"}}";
            var prepared = prepare(payload);
            service.startExecution("harness", "runtime", prepared.getExecutionCallId(), payload).toCompletableFuture().join();
            assertTrue(executions.findByExecutionCallId(prepared.getExecutionCallId()).isSettled());
            assertTrue(events.contains("ack"));
        }
        void drain() { service.drainHarnessSession("tenant", "harness").toCompletableFuture().join(); }
        void retire(RuntimeBindingRecord binding) {
            service.retireStorageBinding("tenant", "workspace", "retire",
                    binding.getBindingId(), binding.getGeneration()).toCompletableFuture().join();
        }
        /**
         * The control plane's close operation holds a live lifecycle claim on the
         * harness head (AgentLifecycleOperations stamps operation id, generation
         * and lease); the broker drain must present the matching authority. The
         * broker-side requestHarnessDrain alone leaves the claim columns empty.
         */
        void claimLifecycle() {
            jdbc.update("UPDATE ma_session_head SET operation_id = ?, claim_generation = ?, claim_lease_until = ?"
                    + " WHERE tenant_id = ? AND harness_session_id = ?",
                    authority.operationId(), authority.claimGeneration(),
                    clock.instant().plus(Duration.ofDays(1)).toEpochMilli(),
                    "tenant", "harness");
        }
        public void close() {
            service.close();
            bootIdentity.close();
            if (providerServer != null) {
                providerServer.stop(0);
            }
        }
    }
}
