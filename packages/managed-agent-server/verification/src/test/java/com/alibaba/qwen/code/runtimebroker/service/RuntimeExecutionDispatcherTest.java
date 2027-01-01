package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationVerifier;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.SessionContext;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.slf4j.LoggerFactory;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.argThat;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class RuntimeExecutionDispatcherTest {
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void measuredAcknowledgementHonorsTheSessionOwnerOnSharedWorkspace(boolean foreignOwner) {
        var fixture = new Fixture();
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null, "local-process", "storage");
        when(fixture.binding.getRequest()).thenReturn(request);
        when(fixture.binding.getLease()).thenReturn(fixture.lease);
        when(fixture.binding.getBindingId()).thenReturn("binding");
        when(fixture.binding.getGeneration()).thenReturn(1L);
        var session = new RuntimeSession(foreignOwner ? "other-harness" : "harness", "runtime", "bootstrap", scope);
        when(fixture.sessions.findById(scope, "runtime")).thenReturn(new RuntimeSessionRecord(session,
                "binding", 1, RuntimeSessionRecord.State.READY, 0, Instant.now()));
        Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "turn", "callId", "call",
                "argsDigest", "sha256:" + "a".repeat(64), "resultProtocol", 4);
        var result = Map.<String, Object>of("executionStatus", "success", "responseParts", java.util.List.of());
        var execution = new ToolExecutionRecord("execution", "idempotency", "binding", 1,
                "harness", "runtime", "turn", "call", "sha256:" + "a".repeat(64), reference,
                ToolExecutionRecord.State.SETTLED, "success", result, 1, false, null, null, 0, 0, Instant.now());
        when(fixture.transport.acknowledgeV4(fixture.lease, session, reference, result, null))
                .thenReturn(CompletableFuture.completedFuture(null));
        var acknowledged = fixture.dispatcher.acknowledgePersistedTools(fixture.binding, execution).toCompletableFuture();
        if (foreignOwner) {
            var failure = assertThrows(java.util.concurrent.CompletionException.class, acknowledged::join);
            assertTrue(failure.getCause() instanceof RuntimeBrokerException);
            verify(fixture.transport, never()).acknowledgeV4(any(), any(), any(), any(), any());
        } else {
            acknowledged.join();
            verify(fixture.transport).acknowledgeV4(fixture.lease, session, reference, result, null);
        }
    }

    @Test
    @Timeout(15)
    void concurrentDispatchesShareReservationWhileClaimIsPending() throws Exception {
        var fixture = new Fixture();
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var failure = new AtomicReference<Throwable>();
        when(fixture.executions.claimDispatch("execution", "broker", Fixture.LEASE)).thenAnswer(call -> {
            entered.countDown();
            assertTrue(release.await(5, TimeUnit.SECONDS), "claim was not released");
            return fixture.prepared;
        });
        Thread first = Thread.ofPlatform().start(() -> {
            try {
                fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared);
            } catch (Throwable error) {
                failure.set(error);
            }
        });
        try {
            assertTrue(entered.await(5, TimeUnit.SECONDS), "dispatch never reached its claim");
            assertFalse(fixture.dispatcher.isInvoking("execution"));
            fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared);
            verify(fixture.executions).claimDispatch("execution", "broker", Fixture.LEASE);
            verify(fixture.transport, never()).execute(any(), any(), any());
            release.countDown();
            first.join(2000);
            assertFalse(first.isAlive());
            assertNull(failure.get());
            assertTrue(fixture.dispatcher.isInvoking("execution"));
            verify(fixture.transport).execute(fixture.lease, fixture.session, Fixture.REFERENCE);
        } finally {
            release.countDown();
            first.join(2000);
            fixture.answer.complete(Fixture.RESULT);
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void invocationMembershipIsRemovedBeforeOutcomePersistence(boolean failed) {
        var fixture = new Fixture();
        var invokingAtPersistence = new AtomicBoolean(true);
        if (failed) {
            doAnswer(call -> {
                invokingAtPersistence.set(fixture.dispatcher.isInvoking("execution"));
                return null;
            }).when(fixture.state).markUnknown(fixture.executing);
        } else {
            doAnswer(call -> {
                invokingAtPersistence.set(fixture.dispatcher.isInvoking("execution"));
                return true;
            }).when(fixture.state).settleExecution(fixture.executing, Fixture.RESULT);
        }
        fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared);
        assertTrue(fixture.dispatcher.isInvoking("execution"));
        if (failed) {
            fixture.answer.completeExceptionally(new IllegalStateException("worker unavailable"));
            verify(fixture.state).markUnknown(fixture.executing);
            verify(fixture.state, never()).settleExecution(any(), any());
        } else {
            fixture.answer.complete(Fixture.RESULT);
            verify(fixture.state).settleExecution(fixture.executing, Fixture.RESULT);
            verify(fixture.state).settleUnstartedBackgroundSiblings("execution", Fixture.RESULT);
            verify(fixture.state, never()).markUnknown(any());
        }
        assertFalse(invokingAtPersistence.get(), "persistence observed a completed invocation as running");
        assertFalse(fixture.dispatcher.isInvoking("execution"));
        verify(fixture.renewal).cancel(false);
    }

    @Test
    @Timeout(15)
    @SuppressWarnings("unchecked")
    void refusedSettleFailurePropagatesWithoutMarkingUnknown() throws Exception {
        var fixture = new Fixture();
        var target = new DeploymentEvidence.Scope("provider", "pool", "build", "policy", "trust");
        var evidence = new DeploymentEvidence(target, Clock.fixed(Instant.EPOCH, ZoneOffset.UTC));
        when(fixture.registry.deploymentEvidence()).thenReturn(evidence);
        var settleEntered = new CountDownLatch(1);
        var releaseSettle = new CountDownLatch(1);
        doAnswer(call -> {
            settleEntered.countDown();
            try {
                releaseSettle.await();
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
            throw new IllegalStateException("settle failed");
        }).when(fixture.state).settleExecution(any(), any());
        var field = RuntimeExecutionDispatcher.class.getDeclaredField("dispatches");
        field.setAccessible(true);
        var dispatches = (java.util.concurrent.ConcurrentMap<String, CompletableFuture<Void>>) field.get(
                fixture.dispatcher);
        Logger logger = (Logger) LoggerFactory.getLogger(RuntimeBrokerSupport.class);
        ListAppender<ILoggingEvent> logged = new ListAppender<>();
        logged.start();
        logger.addAppender(logged);
        var dispatchThread = new Thread(() -> fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared));
        try {
            dispatchThread.start();
            assertTrue(settleEntered.await(2, TimeUnit.SECONDS));
            var completed = dispatches.get("execution");
            assertNotNull(completed);
            releaseSettle.countDown();
            dispatchThread.join(2_000);
            assertFalse(dispatchThread.isAlive());
            assertThrows(java.util.concurrent.ExecutionException.class, () -> completed.get(1, TimeUnit.SECONDS));
        } finally {
            releaseSettle.countDown();
            dispatchThread.join(2_000);
            logger.detachAppender(logged);
            logged.stop();
        }
        verify(fixture.state).settleExecution(eq(fixture.executing), argThat(result ->
                "not_started".equals(result.get("executionStatus"))));
        verify(fixture.state, never()).markUnknown(any());
        verifyNoInteractions(fixture.transport);
        assertEquals(1, logged.list.size());
        assertTrue(logged.list.getFirst().getFormattedMessage()
                .contains("Failed to settle unstarted dispatch execution"));
    }

    @Test
    @Timeout(15)
    void nonRefusedSettleFailureStillMarksUnknown() {
        var fixture = new Fixture();
        doAnswer(call -> {
            throw new IllegalStateException("settle failed");
        }).when(fixture.state).settleExecution(any(), any());
        fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared);
        fixture.answer.complete(Fixture.RESULT);
        verify(fixture.state).settleExecution(fixture.executing, Fixture.RESULT);
        verify(fixture.state).markUnknown(fixture.executing);
        verify(fixture.state, never()).settleUnstartedBackgroundSiblings(any(), any());
    }

    @Test
    void synchronousClaimFailureReleasesReservationForRetry() {
        var fixture = new Fixture();
        when(fixture.executions.claimDispatch("execution", "broker", Fixture.LEASE))
                .thenThrow(new IllegalStateException("repository unavailable"))
                .thenReturn(fixture.prepared);
        var failure = assertThrows(RuntimeBrokerException.class,
                () -> fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared));
        assertEquals("runtime_execution_dispatch_failed", failure.getCode());
        assertFalse(fixture.dispatcher.isInvoking("execution"));
        fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared);
        verify(fixture.executions, times(2)).claimDispatch("execution", "broker", Fixture.LEASE);
        verify(fixture.transport).execute(fixture.lease, fixture.session, Fixture.REFERENCE);
        assertTrue(fixture.dispatcher.isInvoking("execution"));
        fixture.answer.complete(Fixture.RESULT);
    }

    @Test
    void cancellingReservationsKeepsPhysicalInvocationAndBorrowedResources() {
        var fixture = new Fixture();
        fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared);
        fixture.dispatcher.cancelPendingOperations();
        assertFalse(fixture.answer.isCancelled());
        assertTrue(fixture.dispatcher.isInvoking("execution"));
        assertFalse(fixture.closed.get());
        verify(fixture.scheduler, never()).shutdown();
        verify(fixture.scheduler, never()).shutdownNow();
        verify(fixture.renewalScheduler, never()).shutdown();
        verify(fixture.renewalScheduler, never()).shutdownNow();
        verify(fixture.provisioner, never()).close();
        fixture.answer.complete(Fixture.RESULT);
        assertFalse(fixture.dispatcher.isInvoking("execution"));
        verify(fixture.state).settleExecution(fixture.executing, Fixture.RESULT);
        verify(fixture.renewal).cancel(false);
    }

    @Test
    void workspaceSharedAcknowledgementToleratesANullIsolationKey() {
        // R1-25: a workspace-isolated binding carries a null isolationKey by
        // construction. The acknowledgement identity check must skip the
        // session-equality arm for shared bindings (ownership still rests on
        // belongsTo + bindingId + generation + scope) instead of throwing an
        // NPE before acknowledgeV2 ever runs.
        var fixture = new Fixture();
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null,
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                "workspace");
        when(fixture.binding.getRequest()).thenReturn(request);
        when(fixture.binding.getLease()).thenReturn(fixture.lease);
        when(fixture.binding.getBindingId()).thenReturn("binding");
        when(fixture.binding.getGeneration()).thenReturn(7L);
        when(fixture.session.getScope()).thenReturn(scope);
        var record = mock(com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord.class);
        when(record.getSession()).thenReturn(fixture.session);
        when(fixture.sessions.findById(scope, "runtime")).thenReturn(record);
        var execution = mock(ToolExecutionRecord.class);
        var reference = Map.<String, Object>of("sessionId", "runtime", "promptId", "prompt",
                "callId", "call", "argsDigest", "digest", "dispatchMode", "deferred");
        when(execution.isSettled()).thenReturn(true);
        when(execution.getResult()).thenReturn(Map.<String, Object>of("executionStatus", "success"));
        when(execution.getReference()).thenReturn(reference);
        when(execution.belongsTo(record)).thenReturn(true);
        when(execution.getBindingId()).thenReturn("binding");
        when(execution.getRuntimeGeneration()).thenReturn(7L);
        when(execution.getRuntimeSessionId()).thenReturn("runtime");
        when(execution.getHarnessSessionId()).thenReturn("harness");
        when(fixture.transport.acknowledgeV2(fixture.lease, fixture.session, reference))
                .thenReturn(CompletableFuture.completedFuture(null));

        fixture.dispatcher.acknowledgePersistedTools(fixture.binding, execution)
                .toCompletableFuture().join();

        verify(fixture.transport).acknowledgeV2(fixture.lease, fixture.session, reference);
    }

    @ParameterizedTest
    @ValueSource(strings = {WorkspaceExecutionProfile.CAPABILITY_DIGEST,
            WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST,
            ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST})
    void persistedLocalRefusalSkipsAckButIdenticalWorkerRefusalStillNeedsAck(String digest) {
        var fixture = new Fixture();
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace", digest, "session");
        var session = new RuntimeSession("harness", "runtime", "continuation", scope);
        when(fixture.binding.getRequest()).thenReturn(
                new RuntimeProvisionRequest(scope, "harness", "external-workspace", "workspace"));
        when(fixture.binding.getLease()).thenReturn(fixture.lease);
        when(fixture.binding.getBindingId()).thenReturn("binding");
        when(fixture.binding.getGeneration()).thenReturn(1L);
        when(fixture.sessions.findById(scope, "runtime")).thenReturn(new RuntimeSessionRecord(
                session, "binding", 1, RuntimeSessionRecord.State.READY, 1, Instant.now()));
        var reference = Map.<String, Object>of("sessionId", "runtime", "promptId", "turn",
                "callId", "call", "argsDigest", "digest", "dispatchMode", "deferred");
        var call = ToolExecutionRecord.prepared("execution", "key", "binding", 1,
                "harness", "runtime", "turn", "call", "digest", reference);
        var refusal = Map.<String, Object>of("executionStatus", "not_started", "responseParts", List.of(),
                "error", Map.of("type", "workspace_tool_unsupported", "message", "unsupported"));
        var local = new LinkedHashMap<>(refusal);
        local.put(ToolExecutionRecord.REFUSED_BEFORE_DISPATCH, true);
        var saved = call.withResult(JsonCodec.parseObject(JsonCodec.encode(local), "result"), 0, Instant.now());
        assertEquals(refusal, saved.resultForWire());
        fixture.dispatcher.acknowledgePersistedTools(fixture.binding, saved).toCompletableFuture().join();
        verifyNoInteractions(fixture.transport);

        fixture.dispatcher.acknowledgePersistedTools(fixture.binding, call.withResult(refusal, 0, Instant.now()))
                .toCompletableFuture().join();
        verify(fixture.transport).acknowledgeV2(fixture.lease, session, reference);
    }

    // R5-1/R1-10 second half: the drain's acknowledgement judged the Shell
    // placement by its publication type alone, so a deferred file Tool that
    // settled through the file arm could never be acknowledged or released.
    @Test
    void deferredFileToolAcknowledgementOnTheExternalShellPlacementReachesV2() {
        var fixture = new Fixture();
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST, "session");
        var request = new RuntimeProvisionRequest(scope, "harness", "external-workspace", "workspace");
        when(fixture.binding.getRequest()).thenReturn(request);
        when(fixture.binding.getLease()).thenReturn(fixture.lease);
        when(fixture.binding.getBindingId()).thenReturn("binding");
        when(fixture.binding.getGeneration()).thenReturn(7L);
        when(fixture.session.getScope()).thenReturn(scope);
        assertTrue(WorkspaceExecutionProfile.isExternalShellRequest(request),
                "The request must be an external Shell");
        var record = mock(com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord.class);
        when(record.getSession()).thenReturn(fixture.session);
        when(fixture.sessions.findById(scope, "runtime")).thenReturn(record);
        var execution = mock(ToolExecutionRecord.class);
        var reference = Map.<String, Object>of("sessionId", "runtime", "promptId", "prompt",
                "callId", "call", "argsDigest", "digest", "dispatchMode", "deferred");
        when(execution.isSettled()).thenReturn(true);
        when(execution.getResult()).thenReturn(Map.<String, Object>of("executionStatus", "success"));
        when(execution.getReference()).thenReturn(reference);
        when(execution.belongsTo(record)).thenReturn(true);
        when(execution.getBindingId()).thenReturn("binding");
        when(execution.getRuntimeGeneration()).thenReturn(7L);
        when(execution.getRuntimeSessionId()).thenReturn("runtime");
        when(execution.getHarnessSessionId()).thenReturn("harness");
        when(fixture.transport.acknowledgeV2(fixture.lease, fixture.session, reference))
                .thenReturn(CompletableFuture.completedFuture(null));

        fixture.dispatcher.acknowledgePersistedTools(fixture.binding, execution)
                .toCompletableFuture().join();

        verify(fixture.transport).acknowledgeV2(fixture.lease, fixture.session, reference);
    }

    @Test
    void settledExternalTerminalHoldDoesNotRequireAFileToolAcknowledgement() {
        var fixture = new Fixture();
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST, "session");
        var request = new RuntimeProvisionRequest(scope, "harness", "external-workspace", "workspace");
        when(fixture.binding.getRequest()).thenReturn(request);
        when(fixture.binding.getLease()).thenReturn(fixture.lease);
        when(fixture.binding.getBindingId()).thenReturn("binding");
        when(fixture.binding.getGeneration()).thenReturn(7L);
        var session = new RuntimeSession("harness", "runtime", "terminal", scope);
        var record = new RuntimeSessionRecord(session, "binding", 7, RuntimeSessionRecord.State.RELEASED, 0, Instant.now());
        when(fixture.sessions.findById(scope, "runtime")).thenReturn(record);
        String digest = "sha256:" + "a".repeat(64);
        var reference = Map.<String, Object>of("sessionId", "runtime", "promptId", "harness",
                "callId", "cmd-1", "argsDigest", digest, "dispatchMode", "web_terminal_process");
        var active = ToolExecutionRecord.prepared("hold:process", "hold:process", "binding", 7,
                "harness", "runtime", "harness", "cmd-1", digest, reference);
        var activeFailure = assertThrows(java.util.concurrent.CompletionException.class,
                () -> fixture.dispatcher.acknowledgePersistedTools(fixture.binding, active).toCompletableFuture().join());
        assertEquals("workspace_close_execution_unsettled", ((RuntimeBrokerException) activeFailure.getCause()).getCode());
        var settled = new ToolExecutionRecord("hold:process", "hold:process", "binding", 7,
                "harness", "runtime", "harness", "cmd-1", digest, reference,
                ToolExecutionRecord.State.SETTLED, "success", Map.of("executionStatus", "success", "responseParts", List.of()),
                1, false, null, null, 0, 0, Instant.now());
        fixture.dispatcher.acknowledgePersistedTools(fixture.binding, settled).toCompletableFuture().join();
        when(fixture.sessions.findById(scope, "runtime")).thenReturn(null);
        var foreignFailure = assertThrows(java.util.concurrent.CompletionException.class,
                () -> fixture.dispatcher.acknowledgePersistedTools(fixture.binding, settled).toCompletableFuture().join());
        assertEquals("workspace_close_identity_unverified", ((RuntimeBrokerException) foreignFailure.getCause()).getCode());
        verifyNoInteractions(fixture.transport);
    }

    @Test
    @Timeout(15)
    @SuppressWarnings("unchecked")
    void sharedDispatchWaitBacksOffAndAnswersConflictAtTheDeadline() throws Exception {
        var registry = mock(RuntimeBindingRegistry.class);
        var bindings = mock(RuntimeBindingRepository.class);
        var sessions = mock(RuntimeSessionRepository.class);
        var executions = mock(ToolExecutionRepository.class);
        var scheduler = mock(ScheduledExecutorService.class);
        var context = mock(SessionContext.class);
        var binding = mock(RuntimeBindingRecord.class);
        var session = mock(RuntimeSession.class);
        var prepared = mock(ToolExecutionRecord.class);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null,
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                "workspace");
        when(binding.getRequest()).thenReturn(request);
        when(context.binding()).thenReturn(binding);
        when(context.session()).thenReturn(session);
        when(session.getScope()).thenReturn(scope);
        when(session.getHarnessSessionId()).thenReturn("harness");
        when(prepared.getExecutionCallId()).thenReturn("execution");
        when(prepared.getState()).thenReturn(ToolExecutionRecord.State.PREPARED);
        when(prepared.sameIdentity(prepared)).thenReturn(true);
        when(prepared.getReference()).thenReturn(Map.of("sessionId", "runtime", "dispatchMode", "deferred"));
        when(executions.findByExecutionCallId("execution")).thenReturn(prepared);
        when(executions.claimValidatedDispatch(eq("execution"), eq("broker"), any(Duration.class), any()))
                .thenReturn(null);
        var now = new AtomicReference<>(Instant.parse("2026-11-01T00:00:00Z"));
        var clock = new Clock() {
            @Override
            public java.time.ZoneId getZone() {
                return ZoneOffset.UTC;
            }

            @Override
            public Clock withZone(java.time.ZoneId zone) {
                return this;
            }

            @Override
            public Instant instant() {
                return now.get();
            }
        };
        var delays = new java.util.ArrayList<Long>();
        var ticks = new java.util.ArrayList<Runnable>();
        when(scheduler.schedule(any(Runnable.class), anyLong(), eq(TimeUnit.MILLISECONDS))).thenAnswer(call -> {
            ticks.add(call.getArgument(0));
            delays.add(call.getArgument(1));
            return mock(ScheduledFuture.class);
        });
        var dispatcher = new RuntimeExecutionDispatcher(registry, mock(RuntimeExecutionState.class), bindings,
                sessions, executions, mock(RuntimeProvisioner.class), mock(RuntimeTransport.class),
                mock(RuntimePublicationVerifier.class), "broker", Duration.ofSeconds(60),
                Duration.ofSeconds(10), clock, scheduler, mock(ScheduledExecutorService.class),
                new AtomicBoolean());
        dispatcher.beginDispatch(context, prepared, Map.of("toolName", "read_file", "input", Map.of()), null,
                com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload.of("digest", "read_file"));
        var field = RuntimeExecutionDispatcher.class.getDeclaredField("dispatches");
        field.setAccessible(true);
        var dispatches = (java.util.concurrent.ConcurrentMap<String, CompletableFuture<Void>>) field.get(dispatcher);
        var queued = dispatches.get("execution");
        assertNotNull(queued);

        // The occupant never settles: the wait must back off instead of
        // hammering the coordination thread at a fixed interval.
        for (int index = 0; index < 8; index++) {
            assertFalse(queued.isDone());
            ticks.get(ticks.size() - 1).run();
        }
        assertEquals(250L, delays.get(0));
        assertEquals(100L, delays.get(1));
        assertEquals(200L, delays.get(2));
        assertEquals(400L, delays.get(3));
        assertEquals(2000L, delays.get(delays.size() - 1));
        assertFalse(queued.isDone());

        // Past the deadline the next tick answers a conflict instead of
        // rescheduling forever.
        now.set(now.get().plus(Duration.ofSeconds(11)));
        int scheduled = ticks.size();
        ticks.get(ticks.size() - 1).run();
        assertEquals(scheduled, ticks.size());
        var error = assertThrows(java.util.concurrent.ExecutionException.class,
                () -> queued.get(1, TimeUnit.SECONDS));
        assertTrue(error.getCause() instanceof RuntimeBrokerException);
        assertEquals("runtime_execution_conflict", ((RuntimeBrokerException) error.getCause()).getCode());
        // The dispatch future is write-only (consumed solely by
        // cancelPendingOperations), so the conflict above never reaches the
        // caller on its own. The refusal must also be written through the
        // record: the stranded PREPARED execution is settled not_started with a
        // dispatch_timeout error, so the record the caller polls carries the
        // refusal instead of hanging PREPARED with no dispatch owner.
        verify(executions).settlePrepared(eq(prepared), argThat(result ->
                "not_started".equals(result.get("executionStatus"))
                        && result.get("error") instanceof Map<?, ?> refusal
                        && "dispatch_timeout".equals(refusal.get("type"))),
                any(Instant.class));
    }

    @Test
    void anExceptionalSharedDispatchExitSettlesTheStrandedPreparedRecord() throws Exception {
        var registry = mock(RuntimeBindingRegistry.class);
        var bindings = mock(RuntimeBindingRepository.class);
        var sessions = mock(RuntimeSessionRepository.class);
        var executions = mock(ToolExecutionRepository.class);
        var scheduler = mock(ScheduledExecutorService.class);
        var context = mock(SessionContext.class);
        var binding = mock(RuntimeBindingRecord.class);
        var session = mock(RuntimeSession.class);
        var prepared = mock(ToolExecutionRecord.class);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null,
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                "workspace");
        when(binding.getRequest()).thenReturn(request);
        when(context.binding()).thenReturn(binding);
        when(context.session()).thenReturn(session);
        when(session.getScope()).thenReturn(scope);
        when(session.getHarnessSessionId()).thenReturn("harness");
        when(prepared.getExecutionCallId()).thenReturn("execution");
        when(prepared.getState()).thenReturn(ToolExecutionRecord.State.PREPARED);
        when(prepared.sameIdentity(prepared)).thenReturn(true);
        when(prepared.getReference()).thenReturn(Map.of("sessionId", "runtime", "dispatchMode", "deferred"));
        when(executions.findByExecutionCallId("execution")).thenReturn(prepared);
        var ticks = new java.util.ArrayList<Runnable>();
        when(scheduler.schedule(any(Runnable.class), anyLong(), eq(TimeUnit.MILLISECONDS))).thenAnswer(call -> {
            ticks.add(call.getArgument(0));
            return mock(ScheduledFuture.class);
        });
        var dispatcher = new RuntimeExecutionDispatcher(registry, mock(RuntimeExecutionState.class), bindings,
                sessions, executions, mock(RuntimeProvisioner.class), mock(RuntimeTransport.class),
                mock(RuntimePublicationVerifier.class), "broker", Duration.ofSeconds(60),
                Duration.ofSeconds(10), Clock.fixed(Instant.parse("2026-11-01T00:00:00Z"), ZoneOffset.UTC),
                scheduler, mock(ScheduledExecutorService.class), new AtomicBoolean());
        dispatcher.beginDispatch(context, prepared, Map.of("toolName", "read_file", "input", Map.of()), null,
                com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload.of("digest", "read_file"));
        var field = RuntimeExecutionDispatcher.class.getDeclaredField("dispatches");
        field.setAccessible(true);
        var dispatches = (java.util.concurrent.ConcurrentMap<String, CompletableFuture<Void>>) field.get(dispatcher);
        var queued = dispatches.get("execution");
        assertNotNull(queued);
        // The admission gate passes at beginDispatch and fails inside the
        // wait, so the exceptional exit under test is the tick's own.
        org.mockito.Mockito.doThrow(new RuntimeBrokerException(409,
                "runtime_binding_not_ready", "Binding is not ready.", false))
                .when(bindings).requireHarnessAdmission(eq(request), eq(scope),
                        eq("harness"), org.mockito.ArgumentMatchers.isNull());
        ticks.getFirst().run();
        var error = assertThrows(java.util.concurrent.ExecutionException.class,
                () -> queued.get(1, TimeUnit.SECONDS));
        assertEquals("runtime_binding_not_ready",
                ((RuntimeBrokerException) error.getCause()).getCode());
        // The write-only future never surfaces this refusal to the caller, so
        // the stranded PREPARED row must settle here — otherwise it hangs the
        // caller's poll and fences the binding's release forever.
        verify(executions).settlePrepared(eq(prepared), argThat(result ->
                "not_started".equals(result.get("executionStatus"))
                        && result.get("error") instanceof Map<?, ?> refusal
                        && "dispatch_failed".equals(refusal.get("type"))),
                any(Instant.class));
    }

    // A store read that fails while the shared dispatch waits is transient:
    // the claim is retried under the same deadline instead of settling the
    // PREPARED row, which would fail a dispatch another attempt can still
    // drive.
    @Test
    void aRetryableStoreFailureReschedulesTheWaitInsteadOfSettlingTheRecord()
            throws Exception {
        var registry = mock(RuntimeBindingRegistry.class);
        var bindings = mock(RuntimeBindingRepository.class);
        var sessions = mock(RuntimeSessionRepository.class);
        var executions = mock(ToolExecutionRepository.class);
        var scheduler = mock(ScheduledExecutorService.class);
        var context = mock(SessionContext.class);
        var binding = mock(RuntimeBindingRecord.class);
        var session = mock(RuntimeSession.class);
        var prepared = mock(ToolExecutionRecord.class);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null,
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                "workspace");
        when(binding.getRequest()).thenReturn(request);
        when(context.binding()).thenReturn(binding);
        when(context.session()).thenReturn(session);
        when(session.getScope()).thenReturn(scope);
        when(session.getHarnessSessionId()).thenReturn("harness");
        when(prepared.getExecutionCallId()).thenReturn("execution");
        when(prepared.getState()).thenReturn(ToolExecutionRecord.State.PREPARED);
        when(prepared.sameIdentity(prepared)).thenReturn(true);
        when(prepared.getReference()).thenReturn(Map.of("sessionId", "runtime", "dispatchMode", "deferred"));
        when(executions.findByExecutionCallId("execution")).thenReturn(prepared);
        var ticks = new java.util.ArrayList<Runnable>();
        when(scheduler.schedule(any(Runnable.class), anyLong(), eq(TimeUnit.MILLISECONDS))).thenAnswer(call -> {
            ticks.add(call.getArgument(0));
            return mock(ScheduledFuture.class);
        });
        var now = new AtomicReference<>(Instant.parse("2026-11-01T00:00:00Z"));
        var mutableClock = new Clock() {
            @Override
            public java.time.ZoneId getZone() {
                return ZoneOffset.UTC;
            }

            @Override
            public Clock withZone(java.time.ZoneId zone) {
                return this;
            }

            @Override
            public Instant instant() {
                return now.get();
            }
        };
        var dispatcher = new RuntimeExecutionDispatcher(registry, mock(RuntimeExecutionState.class), bindings,
                sessions, executions, mock(RuntimeProvisioner.class), mock(RuntimeTransport.class),
                mock(RuntimePublicationVerifier.class), "broker", Duration.ofSeconds(60),
                Duration.ofSeconds(10), mutableClock,
                scheduler, mock(ScheduledExecutorService.class), new AtomicBoolean());
        dispatcher.beginDispatch(context, prepared, Map.of("toolName", "read_file", "input", Map.of()), null,
                com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload.of("digest", "read_file"));
        var field = RuntimeExecutionDispatcher.class.getDeclaredField("dispatches");
        field.setAccessible(true);
        var dispatches = (java.util.concurrent.ConcurrentMap<String, CompletableFuture<Void>>) field.get(dispatcher);
        var queued = dispatches.get("execution");
        assertNotNull(queued);
        when(executions.claimValidatedDispatch(eq("execution"), eq("broker"),
                any(Duration.class), any())).thenThrow(new com.alibaba.qwen.code.runtimebroker.StoreFailureException(
                        "lock wait timeout exceeded",
                        new java.sql.SQLException("timeout")));
        ticks.getFirst().run();
        verify(executions, never()).settlePrepared(any(), any(), any());
        assertFalse(queued.isDone());
        assertEquals(2, ticks.size());
        // Still inside the same deadline: the next attempt retries too rather
        // than answering the caller a terminal failure.
        ticks.get(1).run();
        verify(executions, never()).settlePrepared(any(), any(), any());
        assertFalse(queued.isDone());
        assertEquals(3, ticks.size());
        // The deadline is the retry's ceiling too: once the window closes the
        // next tick stops retrying and answers the same timeout refusal the
        // occupied-slot path uses, settling the row it can no longer dispatch.
        now.set(now.get().plus(Duration.ofSeconds(11)));
        ticks.get(2).run();
        assertEquals(3, ticks.size());
        verify(executions).settlePrepared(eq(prepared), argThat(result ->
                "not_started".equals(result.get("executionStatus"))
                        && result.get("error") instanceof Map<?, ?> refusal
                        && "dispatch_timeout".equals(refusal.get("type"))),
                any(Instant.class));
        var error = assertThrows(java.util.concurrent.ExecutionException.class,
                () -> queued.get(1, TimeUnit.SECONDS));
        assertTrue(error.getCause() instanceof RuntimeBrokerException);
        assertEquals("runtime_execution_conflict",
                ((RuntimeBrokerException) error.getCause()).getCode());
        dispatcher.cancelPendingOperations();
        scheduler.shutdownNow();
    }

    // The wait's success exit: by the next tick another attempt already moved
    // the row out of PREPARED, so the wait completes instead of rescheduling
    // and deregisters its awaiting entry. Without it the caller's request
    // would hang until the deadline even though the slot is free.
    @Test
    @Timeout(15)
    @SuppressWarnings("unchecked")
    void aRowReleasedByAnotherAttemptCompletesTheWaitAndLeavesTheAwaitingSet()
            throws Exception {
        var registry = mock(RuntimeBindingRegistry.class);
        var bindings = mock(RuntimeBindingRepository.class);
        var sessions = mock(RuntimeSessionRepository.class);
        var executions = mock(ToolExecutionRepository.class);
        var scheduler = mock(ScheduledExecutorService.class);
        var context = mock(SessionContext.class);
        var binding = mock(RuntimeBindingRecord.class);
        var session = mock(RuntimeSession.class);
        var prepared = mock(ToolExecutionRecord.class);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null,
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                "workspace");
        when(binding.getRequest()).thenReturn(request);
        when(context.binding()).thenReturn(binding);
        when(context.session()).thenReturn(session);
        when(session.getScope()).thenReturn(scope);
        when(session.getHarnessSessionId()).thenReturn("harness");
        when(prepared.getExecutionCallId()).thenReturn("execution");
        when(prepared.getState()).thenReturn(ToolExecutionRecord.State.PREPARED);
        when(prepared.sameIdentity(prepared)).thenReturn(true);
        when(prepared.getReference()).thenReturn(Map.of("sessionId", "runtime", "dispatchMode", "deferred"));
        when(executions.findByExecutionCallId("execution")).thenReturn(prepared);
        var ticks = new java.util.ArrayList<Runnable>();
        when(scheduler.schedule(any(Runnable.class), anyLong(), eq(TimeUnit.MILLISECONDS))).thenAnswer(call -> {
            ticks.add(call.getArgument(0));
            return mock(ScheduledFuture.class);
        });
        var dispatcher = new RuntimeExecutionDispatcher(registry, mock(RuntimeExecutionState.class), bindings,
                sessions, executions, mock(RuntimeProvisioner.class), mock(RuntimeTransport.class),
                mock(RuntimePublicationVerifier.class), "broker", Duration.ofSeconds(60),
                Duration.ofSeconds(10), Clock.fixed(Instant.parse("2026-11-01T00:00:00Z"), ZoneOffset.UTC),
                scheduler, mock(ScheduledExecutorService.class), new AtomicBoolean());
        dispatcher.beginDispatch(context, prepared, Map.of("toolName", "read_file", "input", Map.of()), null,
                com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload.of("digest", "read_file"));
        var field = RuntimeExecutionDispatcher.class.getDeclaredField("dispatches");
        field.setAccessible(true);
        var dispatches = (java.util.concurrent.ConcurrentMap<String, CompletableFuture<Void>>) field.get(dispatcher);
        var queued = dispatches.get("execution");
        assertNotNull(queued);
        var waitField = RuntimeExecutionDispatcher.class.getDeclaredField("sharedDispatchWait");
        waitField.setAccessible(true);
        var awaitingField = SharedDispatchWait.class.getDeclaredField("awaiting");
        awaitingField.setAccessible(true);
        var awaiting = (java.util.Map<String, ?>) awaitingField.get(waitField.get(dispatcher));
        assertTrue(awaiting.containsKey("execution"));

        // Still occupied: another tick is scheduled and the caller keeps
        // waiting.
        ticks.getFirst().run();
        assertFalse(queued.isDone());
        assertTrue(awaiting.containsKey("execution"));
        assertEquals(2, ticks.size());

        // The occupant finishes elsewhere; the row is no longer PREPARED, so
        // this tick is the wait's successful exit.
        var released = mock(ToolExecutionRecord.class);
        when(released.getState()).thenReturn(ToolExecutionRecord.State.EXECUTING);
        when(executions.findByExecutionCallId("execution")).thenReturn(released);
        ticks.get(1).run();
        queued.get(1, TimeUnit.SECONDS);
        assertFalse(awaiting.containsKey("execution"));
        assertEquals(2, ticks.size());
        verify(executions, never()).settlePrepared(any(), any(), any());
    }

    @Test
    @Timeout(15)
    void dispatchWaitingForDeploymentGateStopsAfterAnotherBrokerFencesIt() throws Exception {
        var fixture = new Fixture();
        var target = new DeploymentEvidence.Scope("provider", "pool", "build", "policy", "trust");
        var evidence = org.mockito.Mockito.spy(new DeploymentEvidence(target,
                Clock.fixed(Instant.EPOCH, ZoneOffset.UTC)));
        evidence.replace(1, new DeploymentEvidence.Snapshot(target, Instant.MAX, Instant.MAX));
        when(fixture.registry.deploymentEvidence()).thenReturn(evidence);
        when(fixture.state.settleExecution(any(), any())).thenReturn(false);
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        doAnswer(call -> {
            entered.countDown();
            try {
                release.await();
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
            return call.callRealMethod();
        }).when(evidence).handoff(any());
        var failure = new AtomicReference<Throwable>();
        var dispatched = new Thread(() -> {
            try {
                fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared);
            } catch (Throwable throwable) {
                failure.set(throwable);
            }
        });
        try {
            dispatched.start();
            assertTrue(entered.await(2, TimeUnit.SECONDS));
            verify(fixture.renewalScheduler).scheduleWithFixedDelay(any(Runnable.class),
                    anyLong(), anyLong(), eq(TimeUnit.MILLISECONDS));
            when(fixture.executions.claimDispatch("execution", "broker", Fixture.LEASE)).thenReturn(null);
            release.countDown();
            dispatched.join(2_000);
            assertFalse(dispatched.isAlive());
            assertNull(failure.get());
        } finally {
            release.countDown();
            dispatched.join(2_000);
        }
        verify(fixture.transport, never()).execute(fixture.lease, fixture.session, Fixture.REFERENCE);
        verify(fixture.state).settleExecution(eq(fixture.executing), argThat(result ->
                "not_started".equals(result.get("executionStatus"))
                        && result.get("error") instanceof Map<?, ?> error
                        && "runtime_execution_conflict".equals(error.get("type"))));
        verify(fixture.state, never()).settleUnstartedBackgroundSiblings(any(), any());
        verify(fixture.state, never()).markUnknown(any());
        verify(fixture.renewal).cancel(false);
        verify(fixture.executions, never()).renewDispatch(any(), any(), anyLong(), any());
    }

    @Test
    void onlyAdmissionDenialDuringHandoffIsSettledNotStarted() {
        var fixture = new Fixture();
        var target = new DeploymentEvidence.Scope("provider", "pool", "build", "policy", "trust");
        var evidence = new DeploymentEvidence(target, Clock.fixed(Instant.EPOCH, ZoneOffset.UTC));
        evidence.replace(1, new DeploymentEvidence.Snapshot(target, Instant.MAX, Instant.MAX));
        when(fixture.registry.deploymentEvidence()).thenReturn(evidence);
        when(fixture.executions.claimDispatch("execution", "broker", Fixture.LEASE))
                .thenReturn(fixture.prepared)
                .thenThrow(new RuntimeBrokerException(503, "runtime_repository_unavailable",
                        "Repository unavailable", true));

        var failure = assertThrows(RuntimeBrokerException.class,
                () -> fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared));

        assertEquals("runtime_repository_unavailable", failure.getCode());
        verify(fixture.state, never()).settleExecution(any(), any());
        verify(fixture.state).markUnknown(fixture.executing);
        verifyNoInteractions(fixture.transport);
    }

    @Test
    void evidenceExpiresDuringDispatchClaimCheck() {
        var fixture = new Fixture();
        var target = new DeploymentEvidence.Scope("provider", "pool", "build", "policy", "trust");
        var clock = mock(Clock.class);
        var deadline = Instant.EPOCH.plusSeconds(1);
        when(clock.instant()).thenReturn(Instant.EPOCH);
        var evidence = new DeploymentEvidence(target, clock);
        evidence.replace(1, new DeploymentEvidence.Snapshot(target, deadline, Instant.MAX));
        when(fixture.registry.deploymentEvidence()).thenReturn(evidence);
        when(fixture.executing.sameIdentity(fixture.executing)).thenReturn(true);
        when(fixture.executing.sameAuthorization(fixture.executing)).thenReturn(true);
        when(fixture.executions.claimDispatch("execution", "broker", Fixture.LEASE))
                .thenReturn(fixture.prepared).thenAnswer(call -> {
                    when(clock.instant()).thenReturn(deadline);
                    return fixture.executing;
                });

        fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared);

        verifyNoInteractions(fixture.transport);
        verify(fixture.state).settleExecution(eq(fixture.executing), argThat(result ->
                "not_started".equals(result.get("executionStatus"))
                        && result.get("error") instanceof Map<?, ?> error
                        && "runtime_deployment_evidence_required".equals(error.get("type"))));
        verify(fixture.renewal).cancel(false);
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    @Timeout(15)
    void cancellationOrCloseWhileWaitingForDeploymentGateSettlesNotStarted(boolean close) throws Exception {
        var fixture = new Fixture();
        var target = new DeploymentEvidence.Scope("provider", "pool", "build", "policy", "trust");
        var evidence = org.mockito.Mockito.spy(new DeploymentEvidence(target,
                Clock.fixed(Instant.EPOCH, ZoneOffset.UTC)));
        evidence.replace(1, new DeploymentEvidence.Snapshot(target, Instant.MAX, Instant.MAX));
        when(fixture.registry.deploymentEvidence()).thenReturn(evidence);
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        doAnswer(call -> {
            entered.countDown();
            try {
                release.await();
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
            return call.callRealMethod();
        }).when(evidence).handoff(any());
        var current = mock(ToolExecutionRecord.class);
        when(current.getExecutionCallId()).thenReturn("execution");
        when(current.getState()).thenReturn(close ? ToolExecutionRecord.State.EXECUTING
                : ToolExecutionRecord.State.CANCEL_REQUESTED);
        when(current.sameIdentity(fixture.executing)).thenReturn(true);
        when(current.sameAuthorization(fixture.executing)).thenReturn(true);
        when(current.getDispatchOwner()).thenReturn("broker");
        when(current.getDispatchGeneration()).thenReturn(7L);
        var failure = new AtomicReference<Throwable>();
        var dispatched = new Thread(() -> {
            try {
                fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared);
            } catch (Throwable throwable) {
                failure.set(throwable);
            }
        });
        try {
            dispatched.start();
            assertTrue(entered.await(2, TimeUnit.SECONDS));
            when(fixture.executions.claimDispatch("execution", "broker", Fixture.LEASE)).thenReturn(current);
            when(fixture.executions.findByExecutionCallId("execution")).thenReturn(current);
            if (close) {
                fixture.closed.set(true);
                fixture.dispatcher.cancelPendingOperations();
            }
            release.countDown();
            dispatched.join(2_000);
            assertFalse(dispatched.isAlive());
            assertNull(failure.get());
        } finally {
            release.countDown();
            dispatched.join(2_000);
        }
        verify(fixture.state).settleExecution(eq(fixture.executing), argThat(result ->
                "not_started".equals(result.get("executionStatus"))
                        && result.get("error") instanceof Map<?, ?> error
                        && "runtime_execution_conflict".equals(error.get("type"))));
        verify(fixture.state, never()).markUnknown(any());
        verify(fixture.transport, never()).execute(fixture.lease, fixture.session, Fixture.REFERENCE);
        verify(fixture.renewal).cancel(false);
        verify(fixture.executions, never()).renewDispatch(any(), any(), anyLong(), any());
    }

    // R5-2: a claim this wait committed, whose dispatch then failed retryably
    // before the row reached EXECUTING, leaves a DISPATCHING row owned by this
    // broker. The next tick must re-drive it: completing the wait there would
    // report a call that never ran as successful.
    @ParameterizedTest
    @CsvSource({"false,provision", "true,provision", "false,retry", "false,denied"})
    @Timeout(15)
    @SuppressWarnings("unchecked")
    void aClaimWhoseDispatchFailedRetryablyIsRedrivenInsteadOfCompleted(boolean withdraw, String fault)
            throws Exception {
        var registry = mock(RuntimeBindingRegistry.class);
        var target = new DeploymentEvidence.Scope("provider", "pool", "build", "policy", "trust");
        var evidence = new DeploymentEvidence(target, Clock.fixed(Instant.EPOCH, ZoneOffset.UTC));
        evidence.replace(1, new DeploymentEvidence.Snapshot(target, Instant.MAX, Instant.MAX));
        when(registry.deploymentEvidence()).thenReturn(evidence);
        var bindings = mock(RuntimeBindingRepository.class);
        var sessions = mock(RuntimeSessionRepository.class);
        var executions = mock(ToolExecutionRepository.class);
        var scheduler = mock(ScheduledExecutorService.class);
        var context = mock(SessionContext.class);
        var binding = mock(RuntimeBindingRecord.class);
        var session = mock(RuntimeSession.class);
        var prepared = mock(ToolExecutionRecord.class);
        var claimed = mock(ToolExecutionRecord.class);
        var executing = mock(ToolExecutionRecord.class);
        var provisioner = mock(RuntimeProvisioner.class);
        var transport = mock(RuntimeTransport.class);
        var state = mock(RuntimeExecutionState.class);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null,
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                "workspace");
        when(binding.getRequest()).thenReturn(request);
        when(binding.getBindingId()).thenReturn("binding");
        when(binding.getGeneration()).thenReturn(1L);
        when(context.binding()).thenReturn(binding);
        when(context.session()).thenReturn(session);
        when(context.lease()).thenReturn(mock(RuntimeLease.class));
        when(session.getScope()).thenReturn(scope);
        when(session.getHarnessSessionId()).thenReturn("harness");
        when(prepared.getExecutionCallId()).thenReturn("execution");
        when(prepared.getState()).thenReturn(ToolExecutionRecord.State.PREPARED);
        when(prepared.sameIdentity(prepared)).thenReturn(true);
        when(prepared.getReference()).thenReturn(Map.of("sessionId", "runtime", "dispatchMode", "deferred"));
        when(claimed.getExecutionCallId()).thenReturn("execution");
        when(claimed.getState()).thenReturn(ToolExecutionRecord.State.DISPATCHING);
        when(claimed.getDispatchOwner()).thenReturn("broker");
        when(claimed.getDispatchGeneration()).thenReturn(7L);
        when(claimed.getReference()).thenReturn(Map.of("sessionId", "runtime"));
        when(claimed.sameIdentity(prepared)).thenReturn(true);
        when(claimed.isCancelRequested()).thenReturn(false);
        when(executing.getExecutionCallId()).thenReturn("execution");
        when(executing.getState()).thenReturn(ToolExecutionRecord.State.EXECUTING);
        when(executing.getDispatchOwner()).thenReturn("broker");
        when(executing.getDispatchGeneration()).thenReturn(7L);
        when(executing.getReference()).thenReturn(Map.of("sessionId", "runtime"));
        when(executing.sameIdentity(any())).thenReturn(true);
        when(executing.sameAuthorization(any())).thenReturn(true);
        // First the slot is occupied; the first tick takes it and its dispatch
        // fails retryably; the next tick re-reads the DISPATCHING row.
        var reads = when(executions.findByExecutionCallId("execution"));
        if (!"provision".equals(fault)) {
            reads.thenReturn(prepared, claimed, claimed, executing);
        } else {
            reads.thenReturn(prepared, claimed, executing, claimed);
        }
        when(executions.claimDispatch("execution", "broker", Duration.ofSeconds(60))).thenReturn(executing);
        when(executions.claimValidatedDispatch(eq("execution"), eq("broker"), any(Duration.class), any()))
                .thenReturn(null, claimed);
        var transientFailure = new com.alibaba.qwen.code.runtimebroker.StoreFailureException(
                "connection reset", new java.sql.SQLException("reset"));
        var authorize = when(bindings.authorizeDispatch(sessions, executions, claimed, "broker", 7L));
        if (!"provision".equals(fault)) {
            if ("denied".equals(fault)) {
                authorize.thenThrow(new RuntimeBrokerException(409, "runtime_admission_closed", "closed", false));
            } else {
                authorize.thenThrow(transientFailure).thenReturn(executing);
            }
            when(provisioner.isUsable(any())).thenReturn(true);
        } else {
            authorize.thenReturn(executing);
            org.mockito.Mockito.doThrow(transientFailure).doReturn(true).when(provisioner).isUsable(any());
        }
        Map<String, Object> result = Map.of("executionStatus", "success");
        Map<String, Object> payload = Map.of("toolName", "read_file", "input", Map.of());
        when(transport.execute(any(), any(), any(), eq(payload)))
                .thenReturn(CompletableFuture.completedFuture(result));
        var ticks = new java.util.ArrayList<Runnable>();
        when(scheduler.schedule(any(Runnable.class), anyLong(), eq(TimeUnit.MILLISECONDS))).thenAnswer(call -> {
            ticks.add(call.getArgument(0));
            return mock(ScheduledFuture.class);
        });
        var renewalScheduler = mock(ScheduledExecutorService.class);
        when(renewalScheduler.scheduleWithFixedDelay(any(Runnable.class), anyLong(), anyLong(),
                eq(TimeUnit.MILLISECONDS))).thenReturn(mock(ScheduledFuture.class));
        var dispatcher = new RuntimeExecutionDispatcher(registry, state, bindings,
                sessions, executions, provisioner, transport,
                mock(RuntimePublicationVerifier.class), "broker", Duration.ofSeconds(60),
                Duration.ofSeconds(10), Clock.fixed(Instant.parse("2026-11-01T00:00:00Z"), ZoneOffset.UTC),
                scheduler, renewalScheduler, new AtomicBoolean());
        dispatcher.beginDispatch(context, prepared, payload, null,
                com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload.of("digest", "read_file"));
        var field = RuntimeExecutionDispatcher.class.getDeclaredField("dispatches");
        field.setAccessible(true);
        var dispatches = (java.util.concurrent.ConcurrentMap<String, CompletableFuture<Void>>) field.get(dispatcher);
        var queued = dispatches.get("execution");
        assertNotNull(queued);

        // Tick 1 claims, then the dispatch fails retryably: the row stays
        // DISPATCHING under this broker and the wait reschedules.
        ticks.getFirst().run();
        if ("denied".equals(fault)) {
            assertTrue(queued.isCompletedExceptionally());
            assertEquals(1, ticks.size());
            verifyNoInteractions(transport);
            verify(state).settleFailedReadClaim(eq(claimed), any());
            return;
        }
        assertFalse(queued.isDone());
        assertEquals(2, ticks.size());

        verify(bindings).authorizeDispatch(sessions, executions, claimed, "broker", 7L);
        verify(state, never()).settleFailedReadClaim(any(), any());
        verifyNoInteractions(transport);

        // Tick 2 re-reads the claim this wait owns and drives it, instead of
        // treating "not PREPARED" as another attempt's success.
        if (withdraw) {
            evidence.replace(2, null);
        }
        ticks.get(1).run();
        queued.get(1, TimeUnit.SECONDS);
        verify(bindings, times(2)).authorizeDispatch(sessions, executions, claimed, "broker", 7L);
        if (withdraw) {
            verifyNoInteractions(transport);
            verify(state).settleExecution(eq(executing), argThat(r -> "not_started".equals(r.get("executionStatus"))));
        } else {
            verify(transport).execute(any(), any(), any(), eq(payload));
            verify(state).settleExecution(executing, result);
        }
        verify(state, never()).markUnknown(any());
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void aClosingBrokerSettlesTheStrandedPreparedRecord(boolean alreadyClosed) {
        var registry = mock(RuntimeBindingRegistry.class);
        var bindings = mock(RuntimeBindingRepository.class);
        var sessions = mock(RuntimeSessionRepository.class);
        var executions = mock(ToolExecutionRepository.class);
        var scheduler = mock(ScheduledExecutorService.class);
        if (!alreadyClosed) {
            when(scheduler.schedule(any(Runnable.class), anyLong(), eq(TimeUnit.MILLISECONDS)))
                    .thenThrow(new RejectedExecutionException());
        }
        var context = mock(SessionContext.class);
        var binding = mock(RuntimeBindingRecord.class);
        var session = mock(RuntimeSession.class);
        var prepared = mock(ToolExecutionRecord.class);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null,
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                "workspace");
        when(binding.getRequest()).thenReturn(request);
        when(context.binding()).thenReturn(binding);
        when(context.session()).thenReturn(session);
        when(session.getScope()).thenReturn(scope);
        when(session.getHarnessSessionId()).thenReturn("harness");
        when(prepared.getExecutionCallId()).thenReturn("execution");
        when(prepared.getState()).thenReturn(ToolExecutionRecord.State.PREPARED);
        when(prepared.sameIdentity(prepared)).thenReturn(true);
        when(prepared.getReference()).thenReturn(Map.of("sessionId", "runtime", "dispatchMode", "deferred"));
        when(executions.findByExecutionCallId("execution")).thenReturn(prepared);
        when(executions.claimValidatedDispatch(eq("execution"), eq("broker"), any(Duration.class), any()))
                .thenReturn(null);
        var dispatcher = new RuntimeExecutionDispatcher(registry, mock(RuntimeExecutionState.class), bindings,
                sessions, executions, mock(RuntimeProvisioner.class), mock(RuntimeTransport.class),
                mock(RuntimePublicationVerifier.class), "broker", Duration.ofSeconds(60),
                Duration.ofSeconds(10), Clock.fixed(Instant.parse("2026-11-01T00:00:00Z"), ZoneOffset.UTC),
                scheduler, mock(ScheduledExecutorService.class), new AtomicBoolean(alreadyClosed));
        var failure = assertThrows(RuntimeBrokerException.class, () -> dispatcher.beginDispatch(
                context, prepared, Map.of("toolName", "read_file", "input", Map.of()), null,
                com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload.of("digest", "read_file")));
        if (alreadyClosed) {
            assertEquals("runtime_admission_closed", failure.getCode());
            verify(scheduler, never()).schedule(any(Runnable.class), anyLong(), eq(TimeUnit.MILLISECONDS));
        } else {
            assertEquals("runtime_execution_dispatch_failed", failure.getCode());
            assertTrue(failure.getCause() instanceof RejectedExecutionException);
        }
        verify(executions).settlePrepared(eq(prepared), argThat(result ->
                "not_started".equals(result.get("executionStatus"))
                        && result.get("error") instanceof Map<?, ?> refusal
                        && "dispatch_failed".equals(refusal.get("type"))),
                any(Instant.class));
    }

    // R4-6 second exit: the schedule is accepted, then close() shuts the
    // executor down and discards the queued tick. The wait must still settle
    // its PREPARED row and end, or the row stays active forever.
    @Test
    void aShutdownAfterTheInitialScheduleSettlesTheStrandedPreparedRecord() throws Exception {
        var registry = mock(RuntimeBindingRegistry.class);
        var bindings = mock(RuntimeBindingRepository.class);
        var sessions = mock(RuntimeSessionRepository.class);
        var executions = mock(ToolExecutionRepository.class);
        var scheduler = new java.util.concurrent.ScheduledThreadPoolExecutor(1);
        var context = mock(SessionContext.class);
        var binding = mock(RuntimeBindingRecord.class);
        var session = mock(RuntimeSession.class);
        var prepared = mock(ToolExecutionRecord.class);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null,
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                "workspace");
        when(binding.getRequest()).thenReturn(request);
        when(context.binding()).thenReturn(binding);
        when(context.session()).thenReturn(session);
        when(session.getScope()).thenReturn(scope);
        when(session.getHarnessSessionId()).thenReturn("harness");
        when(prepared.getExecutionCallId()).thenReturn("execution");
        when(prepared.getState()).thenReturn(ToolExecutionRecord.State.PREPARED);
        when(prepared.sameIdentity(prepared)).thenReturn(true);
        when(prepared.getReference()).thenReturn(Map.of("sessionId", "runtime", "dispatchMode", "deferred"));
        when(executions.findByExecutionCallId("execution")).thenReturn(prepared);
        when(executions.claimValidatedDispatch(eq("execution"), eq("broker"), any(Duration.class), any()))
                .thenReturn(null);
        var dispatcher = new RuntimeExecutionDispatcher(registry, mock(RuntimeExecutionState.class), bindings,
                sessions, executions, mock(RuntimeProvisioner.class), mock(RuntimeTransport.class),
                mock(RuntimePublicationVerifier.class), "broker", Duration.ofSeconds(60),
                Duration.ofSeconds(10), Clock.fixed(Instant.parse("2026-11-01T00:00:00Z"), ZoneOffset.UTC),
                scheduler, mock(ScheduledExecutorService.class), new AtomicBoolean());
        dispatcher.beginDispatch(context, prepared, Map.of("toolName", "read_file", "input", Map.of()), null,
                com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload.of("digest", "read_file"));
        // close(): the dispatch wait is settled and ended before the executor
        // discards the queued tick.
        dispatcher.cancelPendingOperations();
        scheduler.shutdownNow();
        verify(executions).settlePrepared(eq(prepared), argThat(result ->
                "not_started".equals(result.get("executionStatus"))
                        && result.get("error") instanceof Map<?, ?> refusal
                        && "dispatch_failed".equals(refusal.get("type"))),
                any(Instant.class));
        var field = RuntimeExecutionDispatcher.class.getDeclaredField("dispatches");
        field.setAccessible(true);
        var dispatches = (java.util.concurrent.ConcurrentMap<String, CompletableFuture<Void>>) field.get(dispatcher);
        assertTrue(dispatches.isEmpty());
    }

    // R5-1 third exit: close() sets closed, sweeps awaiting, then shuts the
    // executor down. A wait that registers after that sweep would have its
    // first tick discarded unrun, so it must refuse and settle its PREPARED
    // row itself.
    @Test
    void aWaitRegisteredAfterTheCloseSweepSettlesItsPreparedRecord() throws Exception {
        var registry = mock(RuntimeBindingRegistry.class);
        var bindings = mock(RuntimeBindingRepository.class);
        var sessions = mock(RuntimeSessionRepository.class);
        var executions = mock(ToolExecutionRepository.class);
        var scheduler = new java.util.concurrent.ScheduledThreadPoolExecutor(1);
        var context = mock(SessionContext.class);
        var binding = mock(RuntimeBindingRecord.class);
        var session = mock(RuntimeSession.class);
        var prepared = mock(ToolExecutionRecord.class);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null,
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                "workspace");
        when(binding.getRequest()).thenReturn(request);
        when(context.binding()).thenReturn(binding);
        when(context.session()).thenReturn(session);
        when(session.getScope()).thenReturn(scope);
        when(session.getHarnessSessionId()).thenReturn("harness");
        when(prepared.getExecutionCallId()).thenReturn("execution");
        when(prepared.getState()).thenReturn(ToolExecutionRecord.State.PREPARED);
        when(prepared.sameIdentity(prepared)).thenReturn(true);
        when(prepared.getReference()).thenReturn(Map.of("sessionId", "runtime", "dispatchMode", "deferred"));
        when(executions.findByExecutionCallId("execution")).thenReturn(prepared);
        when(executions.claimValidatedDispatch(eq("execution"), eq("broker"), any(Duration.class), any()))
                .thenReturn(null);
        var closed = new AtomicBoolean();
        var dispatcher = new RuntimeExecutionDispatcher(registry, mock(RuntimeExecutionState.class), bindings,
                sessions, executions, mock(RuntimeProvisioner.class), mock(RuntimeTransport.class),
                mock(RuntimePublicationVerifier.class), "broker", Duration.ofSeconds(60),
                Duration.ofSeconds(10), Clock.fixed(Instant.parse("2026-11-01T00:00:00Z"), ZoneOffset.UTC),
                scheduler, mock(ScheduledExecutorService.class), closed);
        // close(): the flag is set, the sweep finds nothing registered, and the
        // executor goes down - all before this dispatch registers its wait.
        closed.set(true);
        dispatcher.cancelPendingOperations();
        scheduler.shutdownNow();
        var refused = assertThrows(com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException.class,
                () -> dispatcher.beginDispatch(context, prepared,
                        Map.of("toolName", "read_file", "input", Map.of()), null,
                        com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload.of("digest", "read_file")));
        assertEquals("runtime_admission_closed", refused.getCode());
        verify(executions).settlePrepared(eq(prepared), argThat(result ->
                "not_started".equals(result.get("executionStatus"))
                        && result.get("error") instanceof Map<?, ?> refusal
                        && "dispatch_failed".equals(refusal.get("type"))),
                any(Instant.class));
        var dispatchField = RuntimeExecutionDispatcher.class.getDeclaredField("dispatches");
        dispatchField.setAccessible(true);
        var dispatches = (java.util.concurrent.ConcurrentMap<String, CompletableFuture<Void>>)
                dispatchField.get(dispatcher);
        assertTrue(dispatches.isEmpty());
        var waitField = RuntimeExecutionDispatcher.class.getDeclaredField("sharedDispatchWait");
        waitField.setAccessible(true);
        var awaitingField = SharedDispatchWait.class.getDeclaredField("awaiting");
        awaitingField.setAccessible(true);
        var awaiting = (java.util.Map<String, ?>) awaitingField.get(waitField.get(dispatcher));
        assertTrue(awaiting.isEmpty());
    }

    @Test
    @Timeout(15)
    @SuppressWarnings("unchecked")
    void unresolvedUnknownOccupantFailsFastInsteadOfWaitingForTheResultWindow() throws Exception {
        var registry = mock(RuntimeBindingRegistry.class);
        var state = mock(RuntimeExecutionState.class);
        var bindings = mock(RuntimeBindingRepository.class);
        var sessions = mock(RuntimeSessionRepository.class);
        var executions = mock(ToolExecutionRepository.class);
        var scheduler = mock(ScheduledExecutorService.class);
        var context = mock(SessionContext.class);
        var binding = mock(RuntimeBindingRecord.class);
        var session = mock(RuntimeSession.class);
        var prepared = mock(ToolExecutionRecord.class);
        var unknownBlocker = mock(ToolExecutionRecord.class);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null,
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                "workspace");
        when(binding.getBindingId()).thenReturn("binding-1");
        when(binding.getGeneration()).thenReturn(1L);
        when(binding.getRequest()).thenReturn(request);
        when(context.binding()).thenReturn(binding);
        when(context.session()).thenReturn(session);
        when(session.getScope()).thenReturn(scope);
        when(session.getHarnessSessionId()).thenReturn("harness");
        when(prepared.getExecutionCallId()).thenReturn("execution");
        when(prepared.getState()).thenReturn(ToolExecutionRecord.State.PREPARED);
        when(prepared.sameIdentity(prepared)).thenReturn(true);
        when(prepared.getReference()).thenReturn(Map.of("sessionId", "runtime", "dispatchMode", "deferred"));
        when(unknownBlocker.getExecutionCallId()).thenReturn("stale-unknown");
        when(unknownBlocker.getState()).thenReturn(ToolExecutionRecord.State.UNKNOWN);
        when(unknownBlocker.isTerminal()).thenReturn(false);
        when(executions.findByExecutionCallId("execution")).thenReturn(prepared);
        when(executions.findByExecutionCallId("stale-unknown")).thenReturn(unknownBlocker);
        when(executions.claimValidatedDispatch(eq("execution"), eq("broker"), any(Duration.class), any()))
                .thenReturn(null);
        when(executions.findSharedSlotBlocker("binding-1", 1L, "execution", true))
                .thenReturn(unknownBlocker);
        var ticks = new java.util.ArrayList<Runnable>();
        when(scheduler.schedule(any(Runnable.class), anyLong(), eq(TimeUnit.MILLISECONDS))).thenAnswer(call -> {
            ticks.add(call.getArgument(0));
            return mock(ScheduledFuture.class);
        });
        var dispatcher = new RuntimeExecutionDispatcher(registry, state, bindings,
                sessions, executions, mock(RuntimeProvisioner.class), mock(RuntimeTransport.class),
                mock(RuntimePublicationVerifier.class), "broker", Duration.ofSeconds(60),
                Duration.ofMinutes(30), Clock.fixed(Instant.parse("2026-11-01T00:00:00Z"), ZoneOffset.UTC),
                scheduler, directScheduler(), new AtomicBoolean());
        var reconcileAttempts = new java.util.concurrent.atomic.AtomicInteger();
        dispatcher.setSharedSlotOccupantReconciler(occupant -> {
            reconcileAttempts.incrementAndGet();
            return CompletableFuture.failedFuture(new RuntimeBrokerException(409,
                    "workspace_close_identity_unverified", "capture fenced", false));
        });
        dispatcher.beginDispatch(context, prepared, Map.of("toolName", "read_file", "input", Map.of()), null,
                com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload.of("digest", "read_file"));
        var field = RuntimeExecutionDispatcher.class.getDeclaredField("dispatches");
        field.setAccessible(true);
        var dispatches = (java.util.concurrent.ConcurrentMap<String, CompletableFuture<Void>>) field.get(dispatcher);
        var queued = dispatches.get("execution");
        assertNotNull(queued);
        ticks.getFirst().run();
        assertEquals(1, reconcileAttempts.get());
        // The watchdog is armed before the reconcile now, then cancelled when
        // the (failed) reconcile completes, so it still occupies one slot.
        assertEquals(2, ticks.size());
        verify(executions).settlePrepared(eq(prepared), argThat(result ->
                "not_started".equals(result.get("executionStatus"))
                        && !result.containsKey("capture")
                        && result.get("error") instanceof Map<?, ?> refusal
                        && "dispatch_blocked".equals(refusal.get("type"))
                        && String.valueOf(refusal.get("message")).contains("stale-unknown")),
                any(Instant.class));
        var error = assertThrows(java.util.concurrent.ExecutionException.class,
                () -> queued.get(1, TimeUnit.SECONDS));
        assertTrue(error.getCause() instanceof RuntimeBrokerException);
        assertEquals("runtime_execution_conflict",
                ((RuntimeBrokerException) error.getCause()).getCode());
    }

    @Test
    @Timeout(15)
    @SuppressWarnings("unchecked")
    void deferredV3DispatchBlockedIncludesNullCaptureForUnstartedPublicationSettlement() throws Exception {
        var registry = mock(RuntimeBindingRegistry.class);
        var state = mock(RuntimeExecutionState.class);
        var bindings = mock(RuntimeBindingRepository.class);
        var sessions = mock(RuntimeSessionRepository.class);
        var executions = mock(ToolExecutionRepository.class);
        var scheduler = mock(ScheduledExecutorService.class);
        var context = mock(SessionContext.class);
        var binding = mock(RuntimeBindingRecord.class);
        var session = mock(RuntimeSession.class);
        var prepared = mock(ToolExecutionRecord.class);
        var unknownBlocker = mock(ToolExecutionRecord.class);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null,
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                "workspace");
        when(binding.getBindingId()).thenReturn("binding-1");
        when(binding.getGeneration()).thenReturn(1L);
        when(binding.getRequest()).thenReturn(request);
        when(context.binding()).thenReturn(binding);
        when(context.session()).thenReturn(session);
        when(session.getScope()).thenReturn(scope);
        when(session.getHarnessSessionId()).thenReturn("harness");
        when(prepared.getExecutionCallId()).thenReturn("execution-v3");
        when(prepared.getState()).thenReturn(ToolExecutionRecord.State.PREPARED);
        when(prepared.sameIdentity(prepared)).thenReturn(true);
        when(prepared.getReference()).thenReturn(Map.of(
                "sessionId", "runtime",
                "dispatchMode", "deferred_v3",
                "publicationId", "pub-1"));
        when(unknownBlocker.getExecutionCallId()).thenReturn("stale-unknown");
        when(unknownBlocker.getState()).thenReturn(ToolExecutionRecord.State.UNKNOWN);
        when(unknownBlocker.isTerminal()).thenReturn(false);
        when(executions.findByExecutionCallId("execution-v3")).thenReturn(prepared);
        when(executions.findByExecutionCallId("stale-unknown")).thenReturn(unknownBlocker);
        when(executions.claimValidatedDispatch(eq("execution-v3"), eq("broker"), any(Duration.class), any()))
                .thenReturn(null);
        when(executions.findSharedSlotBlocker("binding-1", 1L, "execution-v3", false))
                .thenReturn(unknownBlocker);
        var ticks = new java.util.ArrayList<Runnable>();
        when(scheduler.schedule(any(Runnable.class), anyLong(), eq(TimeUnit.MILLISECONDS))).thenAnswer(call -> {
            ticks.add(call.getArgument(0));
            return mock(ScheduledFuture.class);
        });
        var dispatcher = new RuntimeExecutionDispatcher(registry, state, bindings,
                sessions, executions, mock(RuntimeProvisioner.class), mock(RuntimeTransport.class),
                mock(RuntimePublicationVerifier.class), "broker", Duration.ofSeconds(60),
                Duration.ofMinutes(30), Clock.fixed(Instant.parse("2026-11-01T00:00:00Z"), ZoneOffset.UTC),
                scheduler, directScheduler(), new AtomicBoolean());
        dispatcher.setSharedSlotOccupantReconciler(occupant -> CompletableFuture.completedFuture(occupant));
        dispatcher.beginDispatch(context, prepared, Map.of("toolName", "run_shell_command", "input", Map.of()), null,
                com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload.of("digest", "run_shell_command"));
        var field = RuntimeExecutionDispatcher.class.getDeclaredField("dispatches");
        field.setAccessible(true);
        var dispatches = (java.util.concurrent.ConcurrentMap<String, CompletableFuture<Void>>) field.get(dispatcher);
        var queued = dispatches.get("execution-v3");
        assertNotNull(queued);
        ticks.getFirst().run();
        verify(executions).settlePrepared(eq(prepared), argThat(result ->
                "not_started".equals(result.get("executionStatus"))
                        && result.containsKey("capture")
                        && result.get("capture") == null
                        && result.get("error") instanceof Map<?, ?> refusal
                        && "dispatch_blocked".equals(refusal.get("type"))),
                any(Instant.class));
        assertThrows(java.util.concurrent.ExecutionException.class,
                () -> queued.get(1, TimeUnit.SECONDS));
    }

    @Test
    @Timeout(15)
    @SuppressWarnings("unchecked")
    void reconciledUnknownOccupantUnblocksSharedDispatchImmediately() throws Exception {
        var registry = mock(RuntimeBindingRegistry.class);
        var state = mock(RuntimeExecutionState.class);
        var bindings = mock(RuntimeBindingRepository.class);
        var sessions = mock(RuntimeSessionRepository.class);
        var executions = mock(ToolExecutionRepository.class);
        var scheduler = mock(ScheduledExecutorService.class);
        var context = mock(SessionContext.class);
        var binding = mock(RuntimeBindingRecord.class);
        var session = mock(RuntimeSession.class);
        var prepared = mock(ToolExecutionRecord.class);
        var unknownBlocker = mock(ToolExecutionRecord.class);
        var settledBlocker = mock(ToolExecutionRecord.class);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null,
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                "workspace");
        when(binding.getBindingId()).thenReturn("binding-1");
        when(binding.getGeneration()).thenReturn(1L);
        when(binding.getRequest()).thenReturn(request);
        when(context.binding()).thenReturn(binding);
        when(context.session()).thenReturn(session);
        when(session.getScope()).thenReturn(scope);
        when(session.getHarnessSessionId()).thenReturn("harness");
        when(prepared.getExecutionCallId()).thenReturn("execution");
        when(prepared.getState()).thenReturn(ToolExecutionRecord.State.PREPARED);
        when(prepared.sameIdentity(prepared)).thenReturn(true);
        when(prepared.getReference()).thenReturn(Map.of("sessionId", "runtime", "dispatchMode", "deferred"));
        when(unknownBlocker.getExecutionCallId()).thenReturn("recoverable-unknown");
        when(unknownBlocker.getState()).thenReturn(ToolExecutionRecord.State.UNKNOWN);
        when(settledBlocker.isTerminal()).thenReturn(true);
        when(executions.findByExecutionCallId("execution")).thenReturn(prepared);
        when(executions.claimValidatedDispatch(eq("execution"), eq("broker"), any(Duration.class), any()))
                .thenReturn(null);
        when(executions.findSharedSlotBlocker("binding-1", 1L, "execution", true))
                .thenReturn(unknownBlocker);
        var ticks = new java.util.ArrayList<Runnable>();
        var delays = new java.util.ArrayList<Long>();
        var futures = new java.util.ArrayList<ScheduledFuture<?>>();
        when(scheduler.schedule(any(Runnable.class), anyLong(), eq(TimeUnit.MILLISECONDS))).thenAnswer(call -> {
            ticks.add(call.getArgument(0));
            delays.add(call.getArgument(1));
            ScheduledFuture<?> future = mock(ScheduledFuture.class);
            futures.add(future);
            return future;
        });
        var dispatcher = new RuntimeExecutionDispatcher(registry, state, bindings,
                sessions, executions, mock(RuntimeProvisioner.class), mock(RuntimeTransport.class),
                mock(RuntimePublicationVerifier.class), "broker", Duration.ofSeconds(60),
                Duration.ofMinutes(30), Clock.fixed(Instant.parse("2026-11-01T00:00:00Z"), ZoneOffset.UTC),
                scheduler, directScheduler(), new AtomicBoolean());
        dispatcher.setSharedSlotOccupantReconciler(
                occupant -> CompletableFuture.completedFuture(settledBlocker));
        dispatcher.beginDispatch(context, prepared, Map.of("toolName", "read_file", "input", Map.of()), null,
                com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload.of("digest", "read_file"));
        var field = RuntimeExecutionDispatcher.class.getDeclaredField("dispatches");
        field.setAccessible(true);
        var dispatches = (java.util.concurrent.ConcurrentMap<String, CompletableFuture<Void>>) field.get(dispatcher);
        var queued = dispatches.get("execution");
        assertNotNull(queued);
        // First tick arms the watchdog, reconciles the UNKNOWN occupant,
        // cancels the watchdog, and immediately schedules a retry (0ms).
        ticks.getFirst().run();
        assertEquals(3, ticks.size());
        assertEquals(0L, delays.get(2));
        verify(futures.get(1)).cancel(false);
        verify(executions, never()).settlePrepared(any(), any(), any());
        // Next tick (the 0ms retry) sees the execution already claimed/moved
        // out of PREPARED and completes.
        var claimed = mock(ToolExecutionRecord.class);
        when(claimed.getState()).thenReturn(ToolExecutionRecord.State.EXECUTING);
        when(executions.findByExecutionCallId("execution")).thenReturn(claimed);
        ticks.get(2).run();
        queued.get(1, TimeUnit.SECONDS);
    }

    @Test
    @Timeout(15)
    @SuppressWarnings("unchecked")
    void lapsedExecutingOccupantIsFencedAndThenFailsFastWhenUnresolved() throws Exception {
        var registry = mock(RuntimeBindingRegistry.class);
        var state = mock(RuntimeExecutionState.class);
        var bindings = mock(RuntimeBindingRepository.class);
        var sessions = mock(RuntimeSessionRepository.class);
        var executions = mock(ToolExecutionRepository.class);
        var scheduler = mock(ScheduledExecutorService.class);
        var context = mock(SessionContext.class);
        var binding = mock(RuntimeBindingRecord.class);
        var session = mock(RuntimeSession.class);
        var prepared = mock(ToolExecutionRecord.class);
        var lapsedExecuting = mock(ToolExecutionRecord.class);
        var fencedUnknown = mock(ToolExecutionRecord.class);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null,
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                "workspace");
        Instant now = Instant.parse("2026-11-01T00:05:00Z");
        when(binding.getBindingId()).thenReturn("binding-1");
        when(binding.getGeneration()).thenReturn(1L);
        when(binding.getRequest()).thenReturn(request);
        when(context.binding()).thenReturn(binding);
        when(context.session()).thenReturn(session);
        when(session.getScope()).thenReturn(scope);
        when(session.getHarnessSessionId()).thenReturn("harness");
        when(prepared.getExecutionCallId()).thenReturn("execution");
        when(prepared.getState()).thenReturn(ToolExecutionRecord.State.PREPARED);
        when(prepared.sameIdentity(prepared)).thenReturn(true);
        when(prepared.getReference()).thenReturn(Map.of("sessionId", "runtime", "dispatchMode", "deferred"));
        when(lapsedExecuting.getExecutionCallId()).thenReturn("lapsed-exec");
        when(lapsedExecuting.getState()).thenReturn(ToolExecutionRecord.State.EXECUTING);
        when(lapsedExecuting.getDispatchLeaseUntil()).thenReturn(now.minusSeconds(30));
        when(fencedUnknown.getExecutionCallId()).thenReturn("lapsed-exec");
        when(fencedUnknown.getState()).thenReturn(ToolExecutionRecord.State.UNKNOWN);
        when(fencedUnknown.isTerminal()).thenReturn(false);
        when(state.fenceLapsedClaim(lapsedExecuting)).thenReturn(fencedUnknown);
        when(executions.findByExecutionCallId("execution")).thenReturn(prepared);
        when(executions.findByExecutionCallId("lapsed-exec")).thenReturn(fencedUnknown);
        when(executions.claimValidatedDispatch(eq("execution"), eq("broker"), any(Duration.class), any()))
                .thenReturn(null);
        when(executions.findSharedSlotBlocker("binding-1", 1L, "execution", true))
                .thenReturn(lapsedExecuting, fencedUnknown);
        var ticks = new java.util.ArrayList<Runnable>();
        when(scheduler.schedule(any(Runnable.class), anyLong(), eq(TimeUnit.MILLISECONDS))).thenAnswer(call -> {
            ticks.add(call.getArgument(0));
            return mock(ScheduledFuture.class);
        });
        var dispatcher = new RuntimeExecutionDispatcher(registry, state, bindings,
                sessions, executions, mock(RuntimeProvisioner.class), mock(RuntimeTransport.class),
                mock(RuntimePublicationVerifier.class), "broker", Duration.ofSeconds(60),
                Duration.ofMinutes(30), Clock.fixed(now, ZoneOffset.UTC),
                scheduler, directScheduler(), new AtomicBoolean());
        dispatcher.setSharedSlotOccupantReconciler(
                occupant -> CompletableFuture.completedFuture(fencedUnknown));
        dispatcher.beginDispatch(context, prepared, Map.of("toolName", "read_file", "input", Map.of()), null,
                com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload.of("digest", "read_file"));
        var field = RuntimeExecutionDispatcher.class.getDeclaredField("dispatches");
        field.setAccessible(true);
        var dispatches = (java.util.concurrent.ConcurrentMap<String, CompletableFuture<Void>>) field.get(dispatcher);
        var queued = dispatches.get("execution");
        assertNotNull(queued);
        // Tick 1 fences the lapsed EXECUTING claim and schedules immediate retry.
        ticks.getFirst().run();
        verify(state).fenceLapsedClaim(lapsedExecuting);
        assertEquals(2, ticks.size());
        // Tick 2 observes UNKNOWN, reconciles once (unresolved), and fails fast.
        ticks.get(1).run();
        verify(executions).settlePrepared(eq(prepared), argThat(result ->
                "not_started".equals(result.get("executionStatus"))
                        && result.get("error") instanceof Map<?, ?> refusal
                        && "dispatch_blocked".equals(refusal.get("type"))),
                any(Instant.class));
        assertThrows(java.util.concurrent.ExecutionException.class,
                () -> queued.get(1, TimeUnit.SECONDS));
    }

    @Test
    @Timeout(15)
    @SuppressWarnings("unchecked")
    void neverCompletingReconcileStillAnswersDispatchTimeoutAtTheWindow() throws Exception {
        var registry = mock(RuntimeBindingRegistry.class);
        var state = mock(RuntimeExecutionState.class);
        var bindings = mock(RuntimeBindingRepository.class);
        var sessions = mock(RuntimeSessionRepository.class);
        var executions = mock(ToolExecutionRepository.class);
        var scheduler = mock(ScheduledExecutorService.class);
        var context = mock(SessionContext.class);
        var binding = mock(RuntimeBindingRecord.class);
        var session = mock(RuntimeSession.class);
        var prepared = mock(ToolExecutionRecord.class);
        var unknownBlocker = mock(ToolExecutionRecord.class);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null,
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                "workspace");
        when(binding.getBindingId()).thenReturn("binding-1");
        when(binding.getGeneration()).thenReturn(1L);
        when(binding.getRequest()).thenReturn(request);
        when(context.binding()).thenReturn(binding);
        when(context.session()).thenReturn(session);
        when(session.getScope()).thenReturn(scope);
        when(session.getHarnessSessionId()).thenReturn("harness");
        when(prepared.getExecutionCallId()).thenReturn("execution");
        when(prepared.getState()).thenReturn(ToolExecutionRecord.State.PREPARED);
        when(prepared.sameIdentity(prepared)).thenReturn(true);
        when(prepared.getReference()).thenReturn(Map.of("sessionId", "runtime", "dispatchMode", "deferred"));
        when(unknownBlocker.getExecutionCallId()).thenReturn("stale-unknown");
        when(unknownBlocker.getState()).thenReturn(ToolExecutionRecord.State.UNKNOWN);
        when(unknownBlocker.isTerminal()).thenReturn(false);
        when(executions.findByExecutionCallId("execution")).thenReturn(prepared);
        when(executions.findByExecutionCallId("stale-unknown")).thenReturn(unknownBlocker);
        when(executions.claimValidatedDispatch(eq("execution"), eq("broker"), any(Duration.class), any()))
                .thenReturn(null);
        when(executions.findSharedSlotBlocker("binding-1", 1L, "execution", true))
                .thenReturn(unknownBlocker);
        var now = new AtomicReference<>(Instant.parse("2026-11-01T00:00:00Z"));
        var clock = new Clock() {
            @Override
            public java.time.ZoneId getZone() {
                return ZoneOffset.UTC;
            }

            @Override
            public Clock withZone(java.time.ZoneId zone) {
                return this;
            }

            @Override
            public Instant instant() {
                return now.get();
            }
        };
        var tasks = new java.util.ArrayList<Runnable>();
        when(scheduler.schedule(any(Runnable.class), anyLong(), eq(TimeUnit.MILLISECONDS))).thenAnswer(call -> {
            tasks.add(call.getArgument(0));
            return mock(ScheduledFuture.class);
        });
        var dispatcher = new RuntimeExecutionDispatcher(registry, state, bindings,
                sessions, executions, mock(RuntimeProvisioner.class), mock(RuntimeTransport.class),
                mock(RuntimePublicationVerifier.class), "broker", Duration.ofSeconds(60),
                Duration.ofSeconds(10), clock, scheduler, directScheduler(),
                new AtomicBoolean());
        // A reconcile that never completes: the watchdogs below must still
        // bound the wait at the result window instead of hanging past it.
        dispatcher.setSharedSlotOccupantReconciler(occupant -> new CompletableFuture<>());
        dispatcher.beginDispatch(context, prepared, Map.of("toolName", "read_file", "input", Map.of()), null,
                com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload.of("digest", "read_file"));
        var field = RuntimeExecutionDispatcher.class.getDeclaredField("dispatches");
        field.setAccessible(true);
        var dispatches = (java.util.concurrent.ConcurrentMap<String, CompletableFuture<Void>>) field.get(dispatcher);
        var queued = dispatches.get("execution");
        assertNotNull(queued);

        // The first task is the dispatch tick: it reconciles the UNKNOWN
        // occupant, arms the deadline watchdog, and the wait stays pending.
        tasks.getFirst().run();
        assertEquals(2, tasks.size());
        assertFalse(queued.isDone());

        // The reconcile never completes, so only the watchdog can settle the
        // wait: past the result window it writes dispatch_timeout, exactly
        // like the tick's own deadline branch.
        now.set(now.get().plus(Duration.ofSeconds(11)));
        tasks.get(1).run();
        verify(executions).settlePrepared(eq(prepared), argThat(result ->
                "not_started".equals(result.get("executionStatus"))
                        && result.get("error") instanceof Map<?, ?> refusal
                        && "dispatch_timeout".equals(refusal.get("type"))),
                any(Instant.class));
        var error = assertThrows(java.util.concurrent.ExecutionException.class,
                () -> queued.get(1, TimeUnit.SECONDS));
        assertTrue(error.getCause() instanceof RuntimeBrokerException);
        assertEquals("runtime_execution_conflict",
                ((RuntimeBrokerException) error.getCause()).getCode());
    }

    @Test
    @Timeout(15)
    @SuppressWarnings("unchecked")
    void aSynchronousBlockingReconcileIsStillBoundedByTheDeadlineWatchdog() throws Exception {
        var registry = mock(RuntimeBindingRegistry.class);
        var state = mock(RuntimeExecutionState.class);
        var bindings = mock(RuntimeBindingRepository.class);
        var sessions = mock(RuntimeSessionRepository.class);
        var executions = mock(ToolExecutionRepository.class);
        var context = mock(SessionContext.class);
        var binding = mock(RuntimeBindingRecord.class);
        var session = mock(RuntimeSession.class);
        var prepared = mock(ToolExecutionRecord.class);
        var unknownBlocker = mock(ToolExecutionRecord.class);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null,
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                "workspace");
        when(binding.getBindingId()).thenReturn("binding-1");
        when(binding.getGeneration()).thenReturn(1L);
        when(binding.getRequest()).thenReturn(request);
        when(context.binding()).thenReturn(binding);
        when(context.session()).thenReturn(session);
        when(session.getScope()).thenReturn(scope);
        when(session.getHarnessSessionId()).thenReturn("harness");
        when(prepared.getExecutionCallId()).thenReturn("execution");
        when(prepared.getState()).thenReturn(ToolExecutionRecord.State.PREPARED);
        when(prepared.sameIdentity(prepared)).thenReturn(true);
        when(prepared.getReference()).thenReturn(Map.of("sessionId", "runtime", "dispatchMode", "deferred"));
        when(unknownBlocker.getExecutionCallId()).thenReturn("stale-unknown");
        when(unknownBlocker.getState()).thenReturn(ToolExecutionRecord.State.UNKNOWN);
        when(unknownBlocker.isTerminal()).thenReturn(false);
        when(executions.findByExecutionCallId("execution")).thenReturn(prepared);
        when(executions.claimValidatedDispatch(eq("execution"), eq("broker"), any(Duration.class), any()))
                .thenReturn(null);
        when(executions.findSharedSlotBlocker("binding-1", 1L, "execution", true))
                .thenReturn(unknownBlocker);
        // Real single-threaded coordinators: the watchdog must still settle the
        // wait on the coordination thread while the reconcile stays blocked on
        // its own executor thread.
        var scheduler = Executors.newSingleThreadScheduledExecutor();
        var reconcileExecutor = Executors.newSingleThreadScheduledExecutor();
        var release = new CountDownLatch(1);
        try {
            var dispatcher = new RuntimeExecutionDispatcher(registry, state, bindings,
                    sessions, executions, mock(RuntimeProvisioner.class), mock(RuntimeTransport.class),
                    mock(RuntimePublicationVerifier.class), "broker", Duration.ofSeconds(60),
                    Duration.ofMillis(250), Clock.fixed(Instant.parse("2026-11-01T00:00:00Z"), ZoneOffset.UTC),
                    scheduler, reconcileExecutor, new AtomicBoolean());
            var entered = new CountDownLatch(1);
            dispatcher.setSharedSlotOccupantReconciler(occupant -> {
                entered.countDown();
                try {
                    release.await();
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
                return CompletableFuture.completedFuture(null);
            });
            dispatcher.beginDispatch(context, prepared, Map.of("toolName", "read_file", "input", Map.of()), null,
                    com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload.of("digest", "read_file"));
            var field = RuntimeExecutionDispatcher.class.getDeclaredField("dispatches");
            field.setAccessible(true);
            var dispatches = (java.util.concurrent.ConcurrentMap<String, CompletableFuture<Void>>) field.get(dispatcher);
            var queued = dispatches.get("execution");
            assertNotNull(queued);

            assertTrue(entered.await(5, TimeUnit.SECONDS), "reconcile was never entered");
            var error = assertThrows(java.util.concurrent.ExecutionException.class,
                    () -> queued.get(5, TimeUnit.SECONDS));
            assertTrue(error.getCause() instanceof RuntimeBrokerException);
            assertEquals("runtime_execution_conflict",
                    ((RuntimeBrokerException) error.getCause()).getCode());
            verify(executions).settlePrepared(eq(prepared), argThat(result ->
                    "not_started".equals(result.get("executionStatus"))
                            && result.get("error") instanceof Map<?, ?> refusal
                            && "dispatch_timeout".equals(refusal.get("type"))),
                    any(Instant.class));
            assertEquals(1, release.getCount(),
                    "reconcile must still be blocked when the watchdog settled the wait");
        } finally {
            release.countDown();
            scheduler.shutdownNow();
            reconcileExecutor.shutdownNow();
        }
    }

    @Test
    @Timeout(15)
    @SuppressWarnings("unchecked")
    void aBlockingReconcileCompletionCallbackKeepsTheWatchdogArmed() throws Exception {
        var registry = mock(RuntimeBindingRegistry.class);
        var state = mock(RuntimeExecutionState.class);
        var bindings = mock(RuntimeBindingRepository.class);
        var sessions = mock(RuntimeSessionRepository.class);
        var executions = mock(ToolExecutionRepository.class);
        var context = mock(SessionContext.class);
        var binding = mock(RuntimeBindingRecord.class);
        var session = mock(RuntimeSession.class);
        var prepared = mock(ToolExecutionRecord.class);
        var unknownBlocker = mock(ToolExecutionRecord.class);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null,
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                "workspace");
        when(binding.getBindingId()).thenReturn("binding-1");
        when(binding.getGeneration()).thenReturn(1L);
        when(binding.getRequest()).thenReturn(request);
        when(context.binding()).thenReturn(binding);
        when(context.session()).thenReturn(session);
        when(session.getScope()).thenReturn(scope);
        when(session.getHarnessSessionId()).thenReturn("harness");
        when(prepared.getExecutionCallId()).thenReturn("execution");
        when(prepared.getState()).thenReturn(ToolExecutionRecord.State.PREPARED);
        when(prepared.sameIdentity(prepared)).thenReturn(true);
        when(prepared.getReference()).thenReturn(Map.of("sessionId", "runtime", "dispatchMode", "deferred"));
        when(unknownBlocker.getExecutionCallId()).thenReturn("stale-unknown");
        when(unknownBlocker.getState()).thenReturn(ToolExecutionRecord.State.UNKNOWN);
        when(unknownBlocker.isTerminal()).thenReturn(false);
        when(executions.findByExecutionCallId("execution")).thenReturn(prepared);
        when(executions.claimValidatedDispatch(eq("execution"), eq("broker"), any(Duration.class), any()))
                .thenReturn(null);
        when(executions.findSharedSlotBlocker("binding-1", 1L, "execution", true))
                .thenReturn(unknownBlocker);
        // Real single-threaded coordinators: the completion callback blocks on
        // its own executor thread, so the coordination thread must stay free to
        // run the watchdog at the result window.
        var scheduler = Executors.newSingleThreadScheduledExecutor();
        var reconcileExecutor = Executors.newSingleThreadScheduledExecutor();
        var releaseRead = new CountDownLatch(1);
        try {
            var dispatcher = new RuntimeExecutionDispatcher(registry, state, bindings,
                    sessions, executions, mock(RuntimeProvisioner.class), mock(RuntimeTransport.class),
                    mock(RuntimePublicationVerifier.class), "broker", Duration.ofSeconds(60),
                    Duration.ofMillis(250), Clock.fixed(Instant.parse("2026-11-01T00:00:00Z"), ZoneOffset.UTC),
                    scheduler, reconcileExecutor, new AtomicBoolean());
            dispatcher.setSharedSlotOccupantReconciler(
                    occupant -> CompletableFuture.completedFuture(null));
            var reReadEntered = new CountDownLatch(1);
            when(executions.findByExecutionCallId("stale-unknown")).thenAnswer(call -> {
                reReadEntered.countDown();
                releaseRead.await();
                return unknownBlocker;
            });
            dispatcher.beginDispatch(context, prepared, Map.of("toolName", "read_file", "input", Map.of()), null,
                    com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload.of("digest", "read_file"));
            var field = RuntimeExecutionDispatcher.class.getDeclaredField("dispatches");
            field.setAccessible(true);
            var dispatches = (java.util.concurrent.ConcurrentMap<String, CompletableFuture<Void>>) field.get(dispatcher);
            var queued = dispatches.get("execution");
            assertNotNull(queued);

            assertTrue(reReadEntered.await(5, TimeUnit.SECONDS), "blocker re-read was never entered");
            var error = assertThrows(java.util.concurrent.ExecutionException.class,
                    () -> queued.get(5, TimeUnit.SECONDS));
            assertTrue(error.getCause() instanceof RuntimeBrokerException);
            assertEquals("runtime_execution_conflict",
                    ((RuntimeBrokerException) error.getCause()).getCode());
            verify(executions).settlePrepared(eq(prepared), argThat(result ->
                    "not_started".equals(result.get("executionStatus"))
                            && result.get("error") instanceof Map<?, ?> refusal
                            && "dispatch_timeout".equals(refusal.get("type"))),
                    any(Instant.class));
            assertEquals(1, releaseRead.getCount(),
                    "completion callback must still be blocked when the watchdog settled the wait");
        } finally {
            releaseRead.countDown();
            scheduler.shutdownNow();
            reconcileExecutor.shutdownNow();
        }
    }

    /**
     * A {@link ScheduledExecutorService} whose {@code execute} runs the task
     * synchronously, so a reconcile offloaded onto it still settles inline
     * like the pre-offload code. Used where the reconcile completes at once
     * and the test drives the coordination scheduler by hand.
     */
    private static ScheduledExecutorService directScheduler() {
        ScheduledExecutorService executor = mock(ScheduledExecutorService.class);
        doAnswer(invocation -> {
            ((Runnable) invocation.getArgument(0)).run();
            return null;
        }).when(executor).execute(any(Runnable.class));
        return executor;
    }

    private static final class Fixture {
        private static final Duration LEASE = Duration.ofSeconds(60);
        private static final Map<String, Object> REFERENCE = Map.of("sessionId", "runtime");
        private static final Map<String, Object> RESULT = Map.of("executionStatus", "success");

        private final RuntimeExecutionState state = mock(RuntimeExecutionState.class);
        private final RuntimeBindingRegistry registry = mock(RuntimeBindingRegistry.class);
        private final RuntimeBindingRepository bindings = mock(RuntimeBindingRepository.class);
        private final ToolExecutionRepository executions = mock(ToolExecutionRepository.class);
        private final RuntimeProvisioner provisioner = mock(RuntimeProvisioner.class);
        private final RuntimeTransport transport = mock(RuntimeTransport.class);
        private final RuntimeSessionRepository sessions = mock(RuntimeSessionRepository.class);
        private final RuntimeBindingRecord binding = mock(RuntimeBindingRecord.class);
        private final ScheduledExecutorService scheduler = mock(ScheduledExecutorService.class);
        private final ScheduledExecutorService renewalScheduler = mock(ScheduledExecutorService.class);
        private final ScheduledFuture<?> renewal = mock(ScheduledFuture.class);
        private final RuntimePublicationVerifier verifier = mock(RuntimePublicationVerifier.class);
        private final AtomicBoolean closed = new AtomicBoolean();
        private final SessionContext context = mock(SessionContext.class);
        private final RuntimeSession session = mock(RuntimeSession.class);
        private final RuntimeLease lease = mock(RuntimeLease.class);
        private final ToolExecutionRecord prepared = mock(ToolExecutionRecord.class);
        private final ToolExecutionRecord executing = mock(ToolExecutionRecord.class);
        private final CompletableFuture<Map<String, Object>> answer = new CompletableFuture<>();
        private final RuntimeExecutionDispatcher dispatcher;

        private Fixture() {
            var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                    WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
            when(binding.getRequest()).thenReturn(new RuntimeProvisionRequest(scope, "harness", "local"));
            when(context.binding()).thenReturn(binding);
            when(context.session()).thenReturn(session);
            when(context.lease()).thenReturn(lease);
            when(session.getScope()).thenReturn(scope);
            when(session.getHarnessSessionId()).thenReturn("harness");
            for (var record : new ToolExecutionRecord[] {prepared, executing}) {
                when(record.getExecutionCallId()).thenReturn("execution");
                when(record.getReference()).thenReturn(REFERENCE);
                when(record.getDispatchOwner()).thenReturn("broker");
                when(record.getDispatchGeneration()).thenReturn(7L);
            }
            when(prepared.getState()).thenReturn(ToolExecutionRecord.State.DISPATCHING);
            when(executing.getState()).thenReturn(ToolExecutionRecord.State.EXECUTING);
            when(executions.claimDispatch("execution", "broker", LEASE)).thenReturn(prepared);
            when(bindings.authorizeDispatch(sessions, executions, prepared, "broker", 7L)).thenReturn(executing);
            when(provisioner.isUsable(lease)).thenReturn(true);
            when(state.settleExecution(any(), any())).thenReturn(true);
            when(transport.execute(lease, session, REFERENCE)).thenReturn(answer);
            when(renewalScheduler.scheduleWithFixedDelay(any(Runnable.class), anyLong(), anyLong(),
                    eq(TimeUnit.MILLISECONDS))).thenAnswer(call -> renewal);
            dispatcher = new RuntimeExecutionDispatcher(registry, state, bindings, sessions, executions,
                    provisioner, transport, verifier, "broker", LEASE,
                    Duration.ofMinutes(30), Clock.fixed(Instant.parse("2026-11-01T00:00:00Z"), ZoneOffset.UTC),
                    scheduler, renewalScheduler, closed);
        }
    }

    @Test
    void anExternalShellDispatchPassesTheFilesGate() {
        dispatchExternalShell(Map.of("command", "printf hi"));
    }

    @Test
    void anExplicitForegroundMarkerDoesNotRefuseTheExternalShellDispatch() {
        // The control plane validates `is_background` as any boolean and keeps
        // the key, so a foreground command can carry an explicit `false`.
        // Judging the key's presence settled a runnable command as
        // workspace_tool_unsupported instead of dispatching it.
        dispatchExternalShell(Map.of("command", "pwd", "is_background", false));
    }

    @Test
    void externalShellWithoutPublicationIsRejectedByTheShellGate() {
        var fixture = new Fixture();
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST, "session");
        when(fixture.binding.getRequest()).thenReturn(
                new RuntimeProvisionRequest(scope, "harness", "external-workspace", "workspace"));
        when(fixture.prepared.getReference()).thenReturn(Map.of("sessionId", "runtime", "promptId", "turn",
                "callId", "call", "argsDigest", "sha256:" + "a".repeat(64), "dispatchMode", "deferred_v3",
                "publicationId", "pub-1", "payloadDigest", "sha256:" + "b".repeat(64)));
        Map<String, Object> payload = Map.of("toolName", "run_shell_command",
                "input", Map.of("command", "printf hi"));

        var refused = assertThrows(RuntimeBrokerException.class,
                () -> fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared, payload, null));

        assertEquals("runtime_payload_invalid", refused.getCode());
        assertTrue(refused.getMessage().startsWith("External Shell requires"), refused.getMessage());
        verifyNoInteractions(fixture.transport);
    }

    private void dispatchExternalShell(Map<String, Object> input) {
        var fixture = new Fixture();
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST, "session");
        var request = new RuntimeProvisionRequest(scope, "harness", "external-workspace", "workspace");
        when(fixture.binding.getRequest()).thenReturn(request);
        when(fixture.binding.getBindingId()).thenReturn("binding");
        when(fixture.binding.getGeneration()).thenReturn(1L);
        when(fixture.prepared.isCancelRequested()).thenReturn(false);
        // The test premise: the placement is admitted as an external Shell.
        assertTrue(WorkspaceExecutionProfile.isExternalWorkspaceRequest(request),
                "The request must be an external Workspace");
        assertTrue(WorkspaceExecutionProfile.isExternalShellRequest(request),
                "The request must be an external Shell");
        Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "turn",
                "callId", "call", "argsDigest", "sha256:" + "a".repeat(64),
                "dispatchMode", "deferred_v3", "publicationId", "pub-1", "payloadDigest", "sha256:" + "b".repeat(64));
        when(fixture.prepared.getReference()).thenReturn(reference);
        Map<String, Object> payload = Map.of("toolName", "run_shell_command",
                "input", input);
        var grant = new com.alibaba.qwen.code.runtimebroker.RuntimePublicationGrant(
                "pub-1", "token", "http://127.0.0.1:1",
                Map.of("sessionKey", Map.of("tenantId", "tenant", "sessionId", "runtime"),
                        "turnId", "turn", "executionCallId", "execution", "bindingGeneration", 1L),
                System.currentTimeMillis() + 60_000);
        var producer = mock(com.alibaba.qwen.code.runtimebroker.spi.ExternalShellPublication.class);
        when(fixture.verifier.externalShell()).thenReturn(producer);
        when(producer.begin(eq(fixture.lease), eq(fixture.binding), eq(fixture.executing), eq(grant)))
                .thenReturn(CompletableFuture.completedFuture("shell-channel"));
        when(fixture.executing.getReference()).thenReturn(reference);
        Map<String, Object> result = Map.of("executionStatus", "not_started");
        when(fixture.transport.executeV3(eq(fixture.lease), eq(fixture.session), eq(reference),
                eq(payload), any())).thenReturn(CompletableFuture.completedFuture(Map.of("state", "settled", "result", result)));

        fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared, payload, grant);

        verify(fixture.transport).executeV3(eq(fixture.lease), eq(fixture.session), eq(reference), eq(payload), any());
        verify(fixture.state).settleExecution(fixture.executing, result);
    }

    @Test
    void externalExtensionMcpPayloadPassesAdmissionAndDispatch() {
        var fixture = new Fixture();
        var scope = externalExtensionScope();
        var request = new RuntimeProvisionRequest(scope, null, "external-workspace", "workspace");
        when(fixture.binding.getRequest()).thenReturn(request);
        when(fixture.binding.getBindingId()).thenReturn("binding");
        when(fixture.binding.getGeneration()).thenReturn(1L);
        when(fixture.session.getScope()).thenReturn(scope);
        assertTrue(WorkspaceExecutionProfile.isExternalWorkspaceExecutionRequest(request));
        Map<String, Object> payload = Map.of("toolName", "managed_mcp_call",
                "input", Map.of("kind", "mcp-invoke", "serverId", "extension-server",
                        "request", Map.of("kind", "tool_call", "name", "lookup", "arguments", Map.of())));
        byte[] bytes = JsonCodec.encode(payload);
        String digest = "sha256:" + DigestUtils.sha256Hex(bytes);
        Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "turn",
                "callId", "call", "argsDigest", digest, "dispatchMode", "deferred");
        when(fixture.prepared.getRequestDigest()).thenReturn(digest);
        when(fixture.prepared.getReference()).thenReturn(reference);
        when(fixture.executing.getReference()).thenReturn(reference);
        Map<String, Object> result = Map.of("executionStatus", "success", "responseParts", List.of());
        when(fixture.transport.execute(fixture.lease, fixture.session, reference, payload))
                .thenReturn(CompletableFuture.completedFuture(result));

        var admitted = new RuntimeDispatchPayloadAdmission(fixture.verifier, fixture.executions,
                mock(ExternalBackgroundRuns.class), Clock.systemUTC())
                .admit(fixture.context, fixture.prepared, false, new String(bytes, StandardCharsets.UTF_8));
        when(fixture.executions.claimValidatedDispatch("execution", "broker", Fixture.LEASE, admitted.verified()))
                .thenReturn(fixture.prepared);
        fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared, admitted.payload(), null, admitted.verified());

        verify(fixture.transport).execute(fixture.lease, fixture.session, reference, payload);
        verify(fixture.state).settleExecution(fixture.executing, result);
    }

    @Test
    void externalExtensionPublicationDoesNotRequireAFileAcknowledgementDuringDrain() {
        var fixture = new Fixture();
        var request = new RuntimeProvisionRequest(externalExtensionScope(), null, "external-workspace", "workspace");
        when(fixture.binding.getRequest()).thenReturn(request);
        String digest = "sha256:" + "a".repeat(64);
        Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "turn",
                "callId", "call", "argsDigest", digest, "payloadDigest", digest, "dispatchMode", "deferred_v3");
        Map<String, Object> result = Map.of("executionStatus", "success", "responseParts", List.of());
        var execution = new ToolExecutionRecord("execution", "idempotency", "binding", 1,
                "harness", "runtime", "turn", "call", digest, reference,
                ToolExecutionRecord.State.SETTLED, "success", result, 1, false, null, null, 0, 0, Instant.now());

        fixture.dispatcher.acknowledgePersistedTools(fixture.binding, execution).toCompletableFuture().join();

        verifyNoInteractions(fixture.transport);
    }

    private static RuntimeScope externalExtensionScope() {
        return new RuntimeScope("tenant", "workspace", "1", "/workspace",
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "workspace");
    }

    // R5-1/R1-10: the external Shell profile advertises the file Tools as well
    // as the foreground Shell. Those calls are ordinary Tool v2 reservations
    // (deferred, no grant), so the Shell lane must not demand a publication
    // for them; refusing here made every advertised file Tool unusable.
    @ParameterizedTest
    @ValueSource(strings = {"read_file", "grep_search"})
    @Timeout(15)
    void aDeferredFileToolDispatchesOnTheExternalShellPlacement(String toolName) {
        var fixture = new Fixture();
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST, "session");
        var request = new RuntimeProvisionRequest(scope, "harness", "external-workspace", "workspace");
        when(fixture.binding.getRequest()).thenReturn(request);
        when(fixture.binding.getBindingId()).thenReturn("binding");
        when(fixture.binding.getGeneration()).thenReturn(1L);
        when(fixture.prepared.isCancelRequested()).thenReturn(false);
        assertTrue(WorkspaceExecutionProfile.isExternalShellRequest(request),
                "The request must be an external Shell");
        Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "turn",
                "callId", "call", "argsDigest", "sha256:" + "a".repeat(64),
                "dispatchMode", "deferred");
        when(fixture.prepared.getReference()).thenReturn(reference);
        when(fixture.executing.getReference()).thenReturn(reference);
        Map<String, Object> payload = Map.of("toolName", toolName,
                "input", "grep_search".equals(toolName)
                        ? Map.of("pattern", "needle")
                        : Map.of("absolute_path", "/workspace/witness"));
        Map<String, Object> result = Map.of("executionStatus", "success",
                "responseParts", List.of());
        when(fixture.transport.execute(eq(fixture.lease), eq(fixture.session), eq(reference),
                eq(payload))).thenReturn(CompletableFuture.completedFuture(result));

        fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared, payload);

        verify(fixture.transport).execute(eq(fixture.lease), eq(fixture.session), eq(reference),
                eq(payload));
        verify(fixture.state).settleExecution(fixture.executing, result);
        verify(fixture.state, never()).markUnknown(any());
    }

    @Test
    void grepSearchAdmitsExternalFilesAndSettlesUnstartedReadOnAuthorizationFailure() {
        var fixture = new Fixture();
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        var request = new RuntimeProvisionRequest(scope, "harness", "external-workspace", "workspace");
        when(fixture.binding.getRequest()).thenReturn(request);
        when(fixture.binding.getBindingId()).thenReturn("binding");
        when(fixture.binding.getGeneration()).thenReturn(1L);
        when(fixture.prepared.isCancelRequested()).thenReturn(false);
        Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "turn",
                "callId", "call", "argsDigest", "sha256:" + "a".repeat(64), "dispatchMode", "deferred");
        when(fixture.prepared.getReference()).thenReturn(reference);

        Map<String, Object> unknown = Map.of("toolName", "unknown_tool", "input", Map.of());
        RuntimeBrokerException rejected = assertThrows(RuntimeBrokerException.class,
                () -> fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared, unknown));
        assertEquals("runtime_payload_invalid", rejected.getCode());

        var verifiedGrep = com.alibaba.qwen.code.runtimebroker.VerifiedDispatchPayload.of("digest", "grep_search");
        assertTrue(verifiedGrep.readOnly());
        Map<String, Object> grep = Map.of("toolName", "grep_search", "input", Map.of("pattern", "needle"));
        var denied = new RuntimeBrokerException(409, "runtime_admission_closed", "closed", false);
        when(fixture.bindings.authorizeDispatch(eq(fixture.sessions), eq(fixture.executions),
                eq(fixture.prepared), eq("broker"), eq(7L))).thenThrow(denied);
        assertThrows(RuntimeBrokerException.class,
                () -> fixture.dispatcher.beginDispatch(fixture.context, fixture.prepared, grep, null, verifiedGrep));
        verify(fixture.state).settleFailedReadClaim(fixture.prepared, denied);
        verifyNoInteractions(fixture.transport);
    }
}
