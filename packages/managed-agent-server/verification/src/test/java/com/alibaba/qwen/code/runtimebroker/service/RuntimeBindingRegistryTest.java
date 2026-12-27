package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.BindingContext;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.SessionContext;
import org.junit.jupiter.api.Test;

import java.net.URI;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.inOrder;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.verifyNoMoreInteractions;
import static org.mockito.Mockito.when;

class RuntimeBindingRegistryTest {
    private static final Instant NOW = Instant.parse("2026-10-31T00:00:00Z");
    private static final Duration LEASE_DURATION = Duration.ofSeconds(30);
    private static final RuntimeProvisionRequest REQUEST = new RuntimeProvisionRequest(
            new RuntimeScope("tenant", "workspace", "generation", "/cwd", "digest", "session"), "harness");
    private static final RuntimeLease LEASE = new RuntimeLease("runtime", URI.create("http://127.0.0.1:1"),
            "token", "lease", 1);

    private final RuntimeBindingRepository bindings = mock(RuntimeBindingRepository.class);
    private final RuntimeProvisioner provisioner = mock(RuntimeProvisioner.class);
    private final RuntimeBindingRegistry registry = new RuntimeBindingRegistry(bindings, provisioner,
            mock(com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository.class),
            mock(com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver.class), "broker", LEASE_DURATION, Clock.fixed(NOW, ZoneOffset.UTC));

    @Test
    void shutdownFreesOnlyOpenObservationClaimsAndStopsAtAnUnreachableDatabase() {
        registry.trackObservationClaim(claim("finished"));
        registry.releaseOperationQuietly("finished", 3);
        registry.trackObservationClaim(claim("changing"));
        registry.untrackObservationClaim("changing");
        registry.trackObservationClaim(claim("one"));
        registry.trackObservationClaim(claim("two"));
        clearInvocations(bindings);

        registry.releaseObservationClaims();
        verify(bindings).releaseOperation("one", "broker", 3);
        verify(bindings).releaseOperation("two", "broker", 3);
        verifyNoMoreInteractions(bindings);

        when(bindings.releaseOperation(any(), any(), anyLong())).thenThrow(new IllegalStateException("database"));
        clearInvocations(bindings);
        assertDoesNotThrow(registry::releaseObservationClaims);
        verify(bindings).releaseOperation(any(), eq("broker"), eq(3L));
    }

    private static RuntimeBindingRecord claim(String bindingId) {
        var claimed = mock(RuntimeBindingRecord.class);
        when(claimed.getBindingId()).thenReturn(bindingId);
        when(claimed.getOperationGeneration()).thenReturn(3L);
        return claimed;
    }

    @Test
    void privateWarmFallbackRequiresTheOnlyTurnAndTheOriginalBindingGeneration() {
        var first = binding(1, RuntimeBindingRecord.State.READY, LEASE);
        when(bindings.findByHarnessSession("tenant", "harness", null, 2)).thenReturn(java.util.List.of(first));
        assertSame(first, registry.findChildDispatchBinding("tenant", "harness", "original", true, false, true));
        assertNull(registry.findChildDispatchBinding("tenant", "harness", "original", true, false, false));
        when(bindings.findByHarnessSession("tenant", "harness", null, 2))
                .thenReturn(java.util.List.of(binding(2, RuntimeBindingRecord.State.READY, LEASE)));
        assertNull(registry.findChildDispatchBinding("tenant", "harness", "original", true, true, true));
        when(bindings.findByHarnessSession("tenant", "harness", null, 2))
                .thenReturn(java.util.List.of(binding(1, RuntimeBindingRecord.State.FAILED, LEASE)));
        assertNull(registry.findChildDispatchBinding("tenant", "harness", "original", true, true, true));
        when(bindings.findByHarnessSession("tenant", "harness", null, 2))
                .thenReturn(java.util.List.of(binding(1, RuntimeBindingRecord.State.PROVISIONING, LEASE)));
        assertNull(registry.findChildDispatchBinding("tenant", "harness", "original", true, true, true));
        var blockedUnattested = binding(1, RuntimeBindingRecord.State.RECOVERY_BLOCKED, null);
        when(bindings.findByHarnessSession("tenant", "harness", null, 2))
                .thenReturn(java.util.List.of(blockedUnattested));
        assertNull(registry.findChildDispatchBinding("tenant", "harness", "original", true, true, true));
        var blockedOnceLive = binding(1, RuntimeBindingRecord.State.RECOVERY_BLOCKED, LEASE);
        when(bindings.findByHarnessSession("tenant", "harness", null, 2))
                .thenReturn(java.util.List.of(blockedOnceLive));
        assertSame(blockedOnceLive,
                registry.findChildDispatchBinding("tenant", "harness", "original", true, true, true));
    }

    @Test
    void sharedWorkerNeedsTheOriginalDispatchedPromptMemberEvenAfterRelease() {
        var members = mock(RuntimeSessionRepository.class);
        var lookup = new RuntimeBindingRegistry(bindings, provisioner, members, null, "broker", LEASE_DURATION,
                Clock.fixed(NOW, ZoneOffset.UTC));
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace", WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var request = new RuntimeProvisionRequest(scope, null, "local-process", "storage");
        var binding = sharedBinding(request, 7);
        when(bindings.findById("shared")).thenReturn(binding);
        var released = new RuntimeSessionRecord(new RuntimeSession("child", "prompt", "bootstrap", scope), "shared", 7,
                RuntimeSessionRecord.State.RELEASED, 2, NOW);
        when(members.findHistorical("tenant", "child", "prompt")).thenReturn(released);
        assertNull(lookup.findChildDispatchBinding("tenant", "sibling", "prompt", true, true, true));
        assertNull(lookup.findChildDispatchBinding("tenant", "child", "other-prompt", true, true, true));
        assertNull(lookup.findChildDispatchBinding("tenant", "child", "prompt", false, true, true));
        assertSame(binding, lookup.findChildDispatchBinding("tenant", "child", "prompt", true, false, true));
        assertSame(binding, lookup.findChildDispatchBinding("tenant", "child", "prompt", true, true, true));
        when(bindings.findById("shared")).thenReturn(sharedBinding(request, 8));
        assertThrows(RuntimeBrokerException.class, () -> lookup.findChildDispatchBinding("tenant", "child", "prompt", true, true, true));
    }

    @Test
    void dispatchRejectsMismatchedHistoricalMemberIdentity() {
        var members = mock(RuntimeSessionRepository.class);
        var lookup = new RuntimeBindingRegistry(bindings, provisioner, members, null, "broker", LEASE_DURATION,
                Clock.fixed(NOW, ZoneOffset.UTC));
        var scope = REQUEST.getScope();
        var original = binding(1, RuntimeBindingRecord.State.READY, LEASE);
        when(bindings.findById("binding")).thenReturn(original);
        for (var session : List.of(
                new RuntimeSession("other", "prompt", "bootstrap", scope),
                new RuntimeSession("harness", "other", "bootstrap", scope),
                new RuntimeSession("harness", "prompt", "continuation", scope),
                new RuntimeSession("harness", "prompt", "bootstrap",
                        new RuntimeScope("tenant", "other", "generation", "/cwd", "digest", "session")))) {
            when(members.findHistorical("tenant", "harness", "prompt")).thenReturn(
                    new RuntimeSessionRecord(session, "binding", 1, RuntimeSessionRecord.State.RELEASED, 2, NOW));
            assertEquals("runtime_session_conflict", assertThrows(RuntimeBrokerException.class,
                    () -> lookup.findChildDispatchBinding("tenant", "harness", "prompt", true, true, true)).getCode());
        }
        var session = new RuntimeSession("harness", "prompt", "bootstrap", scope);
        for (var state : List.of(RuntimeSessionRecord.State.ACQUIRING, RuntimeSessionRecord.State.FAILED)) {
            when(members.findHistorical("tenant", "harness", "prompt")).thenReturn(
                    new RuntimeSessionRecord(session, "binding", 1, state, 2, NOW));
            assertNull(lookup.findChildDispatchBinding("tenant", "harness", "prompt", true, true, true));
        }
        var member = new RuntimeSessionRecord(session, "binding", 1, RuntimeSessionRecord.State.RELEASED, 2, NOW);
        when(members.findHistorical("tenant", "harness", "prompt")).thenReturn(member);
        assertSame(original, lookup.findChildDispatchBinding("tenant", "harness", "prompt", true, true, true));
        when(members.findHistorical("foreign", "harness", "prompt")).thenReturn(member);
        assertEquals("runtime_session_conflict", assertThrows(RuntimeBrokerException.class,
                () -> lookup.findChildDispatchBinding("foreign", "harness", "prompt", true, true, true)).getCode());
        var otherOwner = new RuntimeBindingRecord("binding", new RuntimeProvisionRequest(scope, "other"), 1,
                RuntimeBindingRecord.State.READY, LEASE, false, "broker", NOW.plus(LEASE_DURATION), 9, 1, NOW, NOW);
        when(bindings.findById("binding")).thenReturn(otherOwner);
        assertEquals("runtime_session_conflict", assertThrows(RuntimeBrokerException.class,
                () -> lookup.findChildDispatchBinding("tenant", "harness", "prompt", true, true, true)).getCode());
        when(bindings.findById("binding")).thenReturn(sharedBinding(REQUEST, 1));
        assertEquals("runtime_session_conflict", assertThrows(RuntimeBrokerException.class,
                () -> lookup.findChildDispatchBinding("tenant", "harness", "prompt", true, true, true)).getCode());
    }

    @Test
    void recordedDispatchRequiresTheTenantsSharedGeneration() {
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace", WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var shared = sharedBinding(new RuntimeProvisionRequest(scope, null, "local-process", "storage"), 7);
        when(bindings.findById("shared")).thenReturn(shared);
        when(bindings.findById("binding")).thenReturn(binding(7, RuntimeBindingRecord.State.READY, LEASE));
        assertSame(shared, registry.recordedChildDispatchBinding("tenant", "shared", 7));
        assertEquals("runtime_binding_changed", assertThrows(RuntimeBrokerException.class,
                () -> registry.recordedChildDispatchBinding("tenant", "missing", 7)).getCode());
        assertEquals("runtime_binding_changed", assertThrows(RuntimeBrokerException.class,
                () -> registry.recordedChildDispatchBinding("foreign", "shared", 7)).getCode());
        assertEquals("runtime_binding_changed", assertThrows(RuntimeBrokerException.class,
                () -> registry.recordedChildDispatchBinding("tenant", "shared", 8)).getCode());
        assertEquals("runtime_binding_changed", assertThrows(RuntimeBrokerException.class,
                () -> registry.recordedChildDispatchBinding("tenant", "binding", 7)).getCode());
    }

    private static RuntimeBindingRecord sharedBinding(RuntimeProvisionRequest request, long generation) {
        var seed = RuntimeProvisionSeed.create("shared", generation);
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), LEASE.getEndpoint(), seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        var handle = new RuntimeResourceHandle(request.getProvisionerKind(), 1, Map.of("worker", "fixture"));
        return new RuntimeBindingRecord("shared", request, seed, generation, RuntimeBindingRecord.State.READY, lease, handle,
                1, false, "broker", NOW.plus(LEASE_DURATION), 9, 1, NOW, NOW, NOW);
    }

    @Test
    void routingRequiresTheExactLocallyAttestedGenerationAndLease() {
        RuntimeBindingRecord original = binding(7, RuntimeBindingRecord.State.READY, LEASE);
        assertNull(registry.matchingLiveBinding(original));
        registry.registerBinding(original, LEASE);
        assertSame(LEASE, registry.requireLiveBinding(original).lease());
        for (RuntimeLease changed : List.of(
                new RuntimeLease("other", LEASE.getEndpoint(), "token", "lease", 1),
                new RuntimeLease("runtime", URI.create("http://127.0.0.1:2"), "token", "lease", 1),
                new RuntimeLease("runtime", LEASE.getEndpoint(), "other", "lease", 1),
                new RuntimeLease("runtime", LEASE.getEndpoint(), "token", "other", 1),
                new RuntimeLease("runtime", LEASE.getEndpoint(), "token", "lease", 2))) {
            RuntimeBrokerException failure = assertThrows(RuntimeBrokerException.class,
                    () -> registry.requireLiveBinding(binding(7, RuntimeBindingRecord.State.READY, changed)));
            assertEquals("runtime_reconciliation_required", failure.getCode());
            assertTrue(failure.isRetryable());
        }
        assertFalse(registry.isLiveBinding(binding(8, RuntimeBindingRecord.State.READY, LEASE)));
        assertFalse(registry.isLiveBinding(binding(7, RuntimeBindingRecord.State.READY, null)));
        registry.registerBinding(binding(8, RuntimeBindingRecord.State.READY, LEASE), LEASE);
        assertFalse(registry.isLiveBinding(original));
        verifyNoInteractions(bindings, provisioner);
    }

    @Test
    void executionEligibilityUsesTheOriginalPersistedGeneration() {
        ToolExecutionRecord execution = mock(ToolExecutionRecord.class);
        when(execution.getBindingId()).thenReturn("binding");
        when(execution.getRuntimeGeneration()).thenReturn(7L);
        for (RuntimeBindingRecord.State state : RuntimeBindingRecord.State.values()) {
            when(bindings.findById("binding")).thenReturn(binding(7, state, LEASE));
            if (state == RuntimeBindingRecord.State.READY || state == RuntimeBindingRecord.State.DRAINING) {
                assertDoesNotThrow(() -> registry.requireAnswerableBinding(execution));
            } else {
                assertEvidenceUnavailable(execution);
            }
        }
        when(bindings.findById("binding")).thenReturn(binding(8, RuntimeBindingRecord.State.READY, LEASE));
        assertEvidenceUnavailable(execution);
        when(bindings.findById("binding")).thenReturn(null);
        assertEvidenceUnavailable(execution);
        verifyNoInteractions(provisioner);
    }

    @Test
    void invalidationRevokesTheRouteBeforeClaimingAndReleasesItsExactClaimAfterAWriteFailure() {
        RuntimeBindingRecord original = binding(7, RuntimeBindingRecord.State.READY, LEASE);
        registry.registerBinding(original, LEASE);
        when(bindings.claimOperation("binding", "broker", LEASE_DURATION)).thenAnswer(call -> {
            assertFalse(registry.hasBinding("binding"));
            return original;
        });
        IllegalStateException outage = new IllegalStateException("repository unavailable");
        when(bindings.compareAndSet(eq(original), any())).thenAnswer(call -> {
            RuntimeBindingRecord lost = call.getArgument(1);
            assertEquals(RuntimeBindingRecord.State.LOST, lost.getState());
            assertEquals(original.getGeneration(), lost.getGeneration());
            assertSame(LEASE, lost.getLease());
            throw outage;
        });
        assertSame(outage, assertThrows(IllegalStateException.class, () -> registry.invalidateBinding(original)));
        assertFalse(registry.hasBinding("binding"));
        var order = inOrder(bindings);
        order.verify(bindings).claimOperation("binding", "broker", LEASE_DURATION);
        order.verify(bindings).compareAndSet(eq(original), any());
        order.verify(bindings).releaseOperation("binding", "broker", original.getOperationGeneration());
        order.verifyNoMoreInteractions();
        verifyNoInteractions(provisioner);
    }

    @Test
    void aLostClaimStillRevokesTheLocalRouteWithoutReleasingOtherResources() {
        RuntimeBindingRecord original = binding(7, RuntimeBindingRecord.State.READY, LEASE);
        registry.registerBinding(original, LEASE);
        registry.invalidateBinding(original);
        assertFalse(registry.hasBinding("binding"));
        var order = inOrder(bindings);
        order.verify(bindings).claimOperation("binding", "broker", LEASE_DURATION);
        order.verifyNoMoreInteractions();
        verifyNoInteractions(provisioner);
    }

    @Test
    void lateOperationCleanupCannotRemoveReplacementReservations() {
        var firstBinding = new CompletableFuture<BindingContext>();
        var nextBinding = new CompletableFuture<BindingContext>();
        assertNull(registry.reserveBinding("binding", firstBinding));
        assertSame(firstBinding, registry.reserveBinding("binding", nextBinding));
        registry.finishBindingOperation("binding", firstBinding);
        assertNull(registry.reserveBinding("binding", nextBinding));
        registry.finishBindingOperation("binding", firstBinding);
        assertSame(nextBinding, registry.bindingOperation("binding"));

        var firstSession = new CompletableFuture<SessionContext>();
        var nextSession = new CompletableFuture<SessionContext>();
        assertNull(registry.registerSession("session", firstSession));
        assertSame(firstSession, registry.registerSession("session", nextSession));
        registry.removeSession("session", firstSession);
        assertNull(registry.registerSession("session", nextSession));
        registry.removeSession("session", firstSession);
        assertSame(nextSession, registry.session("session"));

        registry.cancelPendingOperations();
        assertTrue(nextBinding.isCancelled());
        assertTrue(nextSession.isCancelled());
        assertFalse(firstBinding.isCancelled());
        assertFalse(firstSession.isCancelled());
        verifyNoInteractions(bindings, provisioner);
    }

    private void assertEvidenceUnavailable(ToolExecutionRecord execution) {
        RuntimeBrokerException failure = assertThrows(RuntimeBrokerException.class,
                () -> registry.requireAnswerableBinding(execution));
        assertEquals("runtime_execution_evidence_unavailable", failure.getCode());
        assertEquals(409, failure.getStatusCode());
        assertFalse(failure.isRetryable());
    }

    private static RuntimeBindingRecord binding(long generation, RuntimeBindingRecord.State state, RuntimeLease lease) {
        return new RuntimeBindingRecord("binding", REQUEST, generation, state, lease,
                false, "broker", NOW.plus(LEASE_DURATION), 9, 1, NOW, NOW);
    }
}
