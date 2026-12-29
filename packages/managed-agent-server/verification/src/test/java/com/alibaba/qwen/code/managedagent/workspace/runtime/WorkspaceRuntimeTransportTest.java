package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationGrant;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.io.IOException;
import java.net.ConnectException;
import java.net.URI;
import java.net.http.HttpConnectTimeoutException;
import java.net.http.HttpTimeoutException;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.assertj.core.api.InstanceOfAssertFactories.MAP;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.same;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.inOrder;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.verifyNoMoreInteractions;
import static org.mockito.Mockito.when;

class WorkspaceRuntimeTransportTest {
    @Test
    void ordinaryExecutionKeepsItsRecordedSessionAcrossMeasurementFlagChangesButRejectsChangedScope() throws Exception {
        for (String recordedProfile : List.of(WorkspaceExecutionProfile.CAPABILITY_DIGEST,
                WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST)) {
            var fixture = sshAcquisitionFixture(recordedProfile);
            var original = fixture.session().getScope();
            var binding = fixture.resolver().savedBinding(fixture.session().getHarnessSessionId());
            String desiredProfile = WorkspaceExecutionProfile.CAPABILITY_DIGEST.equals(recordedProfile)
                    ? WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST : WorkspaceExecutionProfile.CAPABILITY_DIGEST;
            var desired = new RuntimeScope(original.getTenantId(), original.getWorkspaceId(), original.getWorkspaceGeneration(),
                    original.getCanonicalCwd(), desiredProfile, original.getIsolationClass());
            when(fixture.resolver().resolve(fixture.session().getHarnessSessionId(), null))
                    .thenReturn(new WorkspaceRuntimeResolver.Resolved(binding, desired));
            Map<String, Object> reference = Map.of("callId", "original-file-call", "toolName", "read_file",
                    "input", Map.of("file_path", "fixture.txt"));
            Map<String, Object> result = Map.of("executionStatus", "success", "responseParts", List.of());
            when(fixture.http().execute(fixture.lease(), fixture.session(), reference))
                    .thenReturn(CompletableFuture.completedFuture(result));

            assertThat(fixture.transport().execute(fixture.lease(), fixture.session(), reference)
                    .toCompletableFuture().join()).isEqualTo(result);
            assertThat(fixture.session().getScope()).isSameAs(original);
            assertThat(fixture.session().getScope().getCapabilityDigest()).isEqualTo(recordedProfile);
            verify(fixture.http()).execute(same(fixture.lease()), same(fixture.session()), same(reference));
            verify(fixture.sessions()).findById(original, fixture.session().getRuntimeSessionId());
            verify(fixture.ownership()).assertHeld(binding, fixture.record());

            for (var changed : List.of(
                    new RuntimeScope("other-tenant", original.getWorkspaceId(), original.getWorkspaceGeneration(),
                            original.getCanonicalCwd(), desiredProfile, original.getIsolationClass()),
                    new RuntimeScope(original.getTenantId(), "other-workspace", original.getWorkspaceGeneration(),
                            original.getCanonicalCwd(), desiredProfile, original.getIsolationClass()),
                    new RuntimeScope(original.getTenantId(), original.getWorkspaceId(), "other-generation",
                            original.getCanonicalCwd(), desiredProfile, original.getIsolationClass()),
                    new RuntimeScope(original.getTenantId(), original.getWorkspaceId(), original.getWorkspaceGeneration(),
                            original.getCanonicalCwd() + "/other", desiredProfile, original.getIsolationClass()),
                    new RuntimeScope(original.getTenantId(), original.getWorkspaceId(), original.getWorkspaceGeneration(),
                            original.getCanonicalCwd(), desiredProfile, "workspace"))) {
                when(fixture.resolver().resolve(fixture.session().getHarnessSessionId(), null))
                        .thenReturn(new WorkspaceRuntimeResolver.Resolved(binding, changed));
                assertThat(fixture.transport().execute(fixture.lease(), fixture.session(), reference)
                        .toCompletableFuture().join()).containsEntry("executionStatus", "not_started")
                        .containsEntry("error", Map.of("type", "workspace_unavailable",
                                "message", "Workspace execution was refused before dispatch."));
            }
            verifyNoMoreInteractions(fixture.http());
        }
    }

    @Test
    void invalidRemoteCwdIsRejectedBeforeClaimingStorageOrInstallingContext() throws Exception {
        var fixture = sshAcquisitionFixture();
        var binding = fixture.resolver().savedBinding(fixture.session().getHarnessSessionId());
        doThrow(WorkspaceExecutionStore.unavailable()).when(fixture.resolver())
                .verifyInstallable(binding, binding.getCwdRelative());
        unavailable(() -> fixture.transport().acquire(fixture.lease(), fixture.session()));
        verifyNoInteractions(fixture.ownership(), fixture.http());
    }

    @Test
    void sshPreflightVerdictsTranslateToTheDefiniteRefusalContract() throws Exception {
        var fixture = sshAcquisitionFixture();
        var binding = fixture.resolver().savedBinding(fixture.session().getHarnessSessionId());
        for (String verdict : new String[] {"ssh_runtime_state_unavailable", "ssh_runtime_identity_conflict"}) {
            doThrow(new RuntimeBrokerException(409, verdict, "SSH preflight refused the directory.", false))
                    .when(fixture.resolver()).verifyInstallable(binding, binding.getCwdRelative());
            assertThatThrownBy(() -> fixture.transport().acquire(fixture.lease(), fixture.session()))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                        assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                        assertThat(error.getCause()).isInstanceOfSatisfying(RuntimeBrokerException.class,
                                cause -> assertThat(cause.getCode()).isEqualTo(verdict));
                    });
            verify(fixture.ownership(), never()).claim(any(), any());
            verifyNoInteractions(fixture.http());
        }
    }

    @Test
    void remotePreflightPrecedesClaimButAnUncertainInstallStillRetainsOwnership() throws Exception {
        var fixture = sshAcquisitionFixture();
        var binding = fixture.resolver().savedBinding(fixture.session().getHarnessSessionId());
        when(fixture.http().installContext(any(), any(), any(), any()))
                .thenReturn(CompletableFuture.failedFuture(new IllegalStateException("Response lost")));
        assertThatThrownBy(() -> fixture.transport().acquire(fixture.lease(), fixture.session()).toCompletableFuture().join())
                .hasCauseInstanceOf(RuntimeBrokerException.class)
                .cause().extracting(error -> ((RuntimeBrokerException) error).getCode())
                .isEqualTo("runtime_session_acquire_failed");
        var order = inOrder(fixture.resolver(), fixture.ownership(), fixture.http());
        order.verify(fixture.resolver()).verifyInstallable(binding, binding.getCwdRelative());
        order.verify(fixture.ownership()).claim(binding, fixture.record());
        order.verify(fixture.http()).installContext(any(), any(), any(), any());
        verify(fixture.ownership(), never()).release(any(), any());
    }

    @Test
    void v2AcknowledgementUsesTheReleasedOriginalSshSessionWithoutReclaimingStorage() throws Exception {
        var fixture = fixture();
        var original = fixture.runtime();
        var oldScope = fixture.session().getScope();
        var scope = new RuntimeScope(oldScope.getTenantId(), oldScope.getWorkspaceId(), oldScope.getWorkspaceGeneration(),
                oldScope.getCanonicalCwd(), oldScope.getCapabilityDigest(), "session");
        var session = new RuntimeSession(fixture.session().getHarnessSessionId(), fixture.session().getRuntimeSessionId(),
                fixture.session().getTurnKind(), scope);
        var request = new RuntimeProvisionRequest(scope, session.getHarnessSessionId(), "ssh-process", original.getRequest().getStorageId());
        var runtime = new RuntimeBindingRecord(original.getBindingId(), request, original.getProvisionSeed(), original.getGeneration(),
                RuntimeBindingRecord.State.DRAINING, original.getLease(), new RuntimeResourceHandle("ssh-process", 1, Map.of("fixture", true)),
                3, true, null, null, 0, 1, null, Instant.now(), Instant.now());
        var record = new RuntimeSessionRecord(session, runtime.getBindingId(), runtime.getGeneration(),
                RuntimeSessionRecord.State.RELEASED, 1, Instant.now());
        when(fixture.bindings().findById(runtime.getBindingId())).thenReturn(runtime);
        when(fixture.sessions().findById(scope, session.getRuntimeSessionId())).thenReturn(record);
        when(fixture.http().acknowledgeV2(any(), any(), any())).thenReturn(CompletableFuture.completedFuture(null));
        Map<String, Object> reference = Map.of("callId", "file-call");
        fixture.transport().acknowledgeV2(fixture.lease(), session, reference).toCompletableFuture().join();
        verify(fixture.http()).acknowledgeV2(fixture.lease(), session, reference);
        verify(fixture.resolver(), never()).resolve(any(), any());
        verifyNoInteractions(fixture.ownership());
        var crossed = new RuntimeLease("other", fixture.lease().getEndpoint(), fixture.lease().getToken(),
                fixture.lease().getLeaseId(), fixture.lease().getEpoch());
        unavailable(() -> fixture.transport().acknowledgeV2(crossed, session, reference));
    }

    @Test
    void dedicatedWorkspaceExemptionDoesNotOpenTheExistingGenericRoutes() throws Exception {
        var fixture = fixture();
        when(fixture.resolver().resolve(any(), any())).thenThrow(WorkspaceExecutionStore.unavailable());
        Map<String, Object> reference = Map.of("runtimeProtocol", 3, "callId", "original");
        unavailable(() -> fixture.transport().statusV3(fixture.lease(), fixture.session(), reference, 0));
        unavailable(() -> fixture.transport().cancelV3(fixture.lease(), fixture.session(), reference));
        unavailable(() -> fixture.transport().acknowledgeV3(fixture.lease(), fixture.session(), reference, Map.of()));
        unavailable(() -> fixture.transport().acknowledge(fixture.lease(), fixture.session(), reference, Map.of()));
        unavailable(() -> fixture.transport().status(fixture.lease(), fixture.session(), reference, 0));
        unavailable(() -> fixture.transport().acquire(fixture.lease(), fixture.session()));
        verifyNoInteractions(fixture.http(), fixture.ownership());
    }

    @Test
    void sharedLocalBindingAnswersEachRuntimeSessionForItsOwnHarnessSession() {
        var scope = new RuntimeScope("tenant", "workspace", "7", "/workspace", WorkspaceExecutionProfile.CAPABILITY_DIGEST,
                "workspace");
        var seed = new RuntimeProvisionSeed("provision", "binding-a", "incarnation", "lease", 1, "token");
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:1"), seed.getToken(),
                seed.getLeaseId(), seed.getEpoch());
        var runtime = new RuntimeBindingRecord("binding-a", new RuntimeProvisionRequest(scope, null, "local-process", "storage"),
                seed, 1, RuntimeBindingRecord.State.READY, lease, new RuntimeResourceHandle("local-process", 2, Map.of("fixture", "shared")),
                3, false, null, null, 0, 1, null, Instant.now(), Instant.now());
        var bindings = mock(RuntimeBindingRepository.class);
        when(bindings.findById("binding-a")).thenReturn(runtime);
        var sessions = mock(RuntimeSessionRepository.class);
        var http = mock(HttpRuntimeTransport.class);
        var transport = new WorkspaceRuntimeTransport(http, mock(JdbcWorkspaceExecutionStore.class), bindings, sessions,
                harness -> new ContextBinding("tenant", "workspace", 7, "storage", ".", "config", 1));
        for (String harness : new String[] {"harness-a", "harness-b"}) {
            var session = new RuntimeSession(harness, harness + "-turn", "continuation", scope);
            when(sessions.findById(scope, session.getRuntimeSessionId())).thenReturn(
                    new RuntimeSessionRecord(session, "binding-a", 1, RuntimeSessionRecord.State.RELEASING, 1, Instant.now()));
            assertThat(transport.release(lease, session).toCompletableFuture().join()).isTrue();
        }
        unavailable(() -> transport.release(lease, new RuntimeSession("harness-b", "harness-a-turn", "continuation", scope)));
        verifyNoInteractions(http);
    }

    @Test
    void confinedSessionsRefusePublisherChangesBeforeContactingTheWorker() {
        var scope = new RuntimeScope("tenant", "workspace", "7", "/workspace",
                WorkspaceExecutionProfile.PRIVATE_ROOT_CAPABILITY_DIGEST, "session");
        var session = new RuntimeSession("harness", "turn", "continuation", scope);
        var lease = new RuntimeLease("runtime", URI.create("http://127.0.0.1:1"), "token", "lease", 1);
        var http = mock(HttpRuntimeTransport.class);
        var ownership = mock(JdbcWorkspaceExecutionStore.class);
        var bindings = mock(RuntimeBindingRepository.class);
        var sessions = mock(RuntimeSessionRepository.class);
        var transport = new WorkspaceRuntimeTransport(http, ownership, bindings, sessions, ignored -> null);

        assertThatThrownBy(() -> transport.installPublisher(lease, session, Map.of(), 1L))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("managed_runtime_confinement_denied"));
        assertThatThrownBy(() -> transport.detachPublisher(lease, session, 1L))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("managed_runtime_confinement_denied"));
        verifyNoInteractions(http, ownership, bindings, sessions);
    }

    @Test
    void confinedReleaseNeedsPhysicalProofOnlyWhenAnInstallationCanStillBeOwed() {
        var scope = new RuntimeScope("tenant", "workspace", "7", "/workspace",
                WorkspaceExecutionProfile.PRIVATE_ROOT_CAPABILITY_DIGEST, "session");
        var session = new RuntimeSession("harness", "turn", "continuation", scope);
        var seed = new RuntimeProvisionSeed("provision", "binding-a", "incarnation", "lease", 1, "token");
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:1"), seed.getToken(),
                seed.getLeaseId(), seed.getEpoch());
        var request = new RuntimeProvisionRequest(scope, "harness", "local-process", "storage");
        var runtime = new RuntimeBindingRecord("binding-a", request, seed, 1, RuntimeBindingRecord.State.READY,
                lease, new RuntimeResourceHandle("local-process", 3, Map.of("fixture", "confined")),
                3, false, null, null, 0, 1, null, Instant.now(), Instant.now());
        var record = new RuntimeSessionRecord(session, "binding-a", 1, RuntimeSessionRecord.State.RELEASING, 1, Instant.now());
        var context = new ContextBinding("tenant", "workspace", 7, "storage", ".", "config", 1);
        var bindings = mock(RuntimeBindingRepository.class);
        when(bindings.findById("binding-a")).thenReturn(runtime);
        var sessions = mock(RuntimeSessionRepository.class);
        when(sessions.findById(scope, session.getRuntimeSessionId())).thenReturn(record);
        var http = mock(HttpRuntimeTransport.class);
        var ownership = mock(JdbcWorkspaceExecutionStore.class);
        var transport = new WorkspaceRuntimeTransport(http, ownership, bindings, sessions, ignored -> context);
        var refusal = new RuntimeBrokerException(409, "workspace_writer_unproven", "Original worker is not alone", false);
        var proof = new CompletableFuture<Void>();
        var evidence = List.of(CompletableFuture.<Void>failedFuture(refusal), proof).iterator();
        transport.configureConfinedHandback(original -> {
            assertThat(original).isSameAs(runtime);
            return evidence.next();
        });

        assertThat(transport.release(lease, session).toCompletableFuture().join()).isTrue();
        verifyNoInteractions(http);

        when(ownership.isHeld(context, record)).thenReturn(true);
        when(http.activateWorkspace(runtime, record, context, false)).thenReturn(CompletableFuture.completedFuture(null));
        assertThatThrownBy(() -> transport.release(lease, session).toCompletableFuture().join()).hasCause(refusal);
        verify(http).activateWorkspace(runtime, record, context, false);
        verify(ownership, never()).releaseConfined(context, record, runtime);

        var heldRelease = transport.release(lease, session).toCompletableFuture();
        assertThat(heldRelease).isNotDone();
        verify(ownership, never()).releaseConfined(context, record, runtime);
        proof.complete(null);
        assertThat(heldRelease.join()).isTrue();
        verify(ownership).releaseConfined(context, record, runtime);
    }

    @Test
    void releaseRetiredClearsTheHolderWithAMatchingReceipt() throws Exception {
        var fixture = sshAcquisitionFixture();
        var runtime = fixture.runtime();
        var receipt = new RuntimeDrainReceipt(runtime.getBindingId(), runtime.getGeneration(),
                runtime.getProvisionSeed().getProvisionRequestId(), runtime.getResourceHandle(), Instant.now());
        var draining = runtime.withDrainRequested(true, Instant.now())
                .withState(RuntimeBindingRecord.State.DRAINING, runtime.getLease(), Instant.now())
                .withDrainReceipt(receipt);
        when(fixture.bindings().findById(runtime.getBindingId())).thenReturn(draining);

        assertThat(fixture.transport().releaseRetired(fixture.lease(), fixture.session())
                .toCompletableFuture().join()).isTrue();
        verify(fixture.ownership()).release(any(), any());
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void cgroupRetirementClearsTheSessionMemberOnlyWithItsStopReceipt(boolean confined) throws Exception {
        var fixture = sshAcquisitionFixture(confined ? WorkspaceExecutionProfile.PRIVATE_ROOT_CAPABILITY_DIGEST
                : WorkspaceExecutionProfile.CAPABILITY_DIGEST);
        var runtime = fixture.runtime();
        var request = new RuntimeProvisionRequest(runtime.getRequest().getScope(), fixture.session().getHarnessSessionId(),
                "local-process", runtime.getRequest().getStorageId());
        var handle = new RuntimeResourceHandle("local-process", 3, Map.of("fixture", "cgroup"));
        var draining = new RuntimeBindingRecord(runtime.getBindingId(), request, runtime.getProvisionSeed(),
                runtime.getGeneration(), RuntimeBindingRecord.State.DRAINING, fixture.lease(), handle,
                3, true, null, null, 0, 1, null, Instant.now(), Instant.now());
        var retired = fixture.record().withState(RuntimeSessionRecord.State.RELEASED, Instant.now());
        var binding = fixture.resolver().savedBinding(fixture.session().getHarnessSessionId());
        when(fixture.sessions().findById(fixture.session().getScope(), fixture.session().getRuntimeSessionId()))
                .thenReturn(retired);
        when(fixture.bindings().findById(runtime.getBindingId())).thenReturn(draining);

        assertThat(fixture.transport().releaseRetired(fixture.lease(), fixture.session())
                .toCompletableFuture().join()).isFalse();
        verify(fixture.ownership(), never()).release(any(), any());

        var receipt = new RuntimeDrainReceipt(runtime.getBindingId(), runtime.getGeneration(),
                runtime.getProvisionSeed().getProvisionRequestId(), handle, Instant.now());
        var stopped = draining.withDrainReceipt(receipt);
        when(fixture.bindings().findById(runtime.getBindingId())).thenReturn(stopped);
        when(fixture.sessions().findById(fixture.session().getScope(), fixture.session().getRuntimeSessionId()))
                .thenReturn(fixture.record(), retired);
        assertThat(fixture.transport().releaseRetired(fixture.lease(), fixture.session())
                .toCompletableFuture().join()).isFalse();
        verify(fixture.ownership(), never()).release(any(), any());

        when(fixture.ownership().hasHolder(stopped)).thenReturn(true);
        assertThat(fixture.transport().releaseRetired(fixture.lease(), fixture.session())
                .toCompletableFuture().join()).isTrue();
        verify(fixture.ownership()).release(binding, retired);
        verifyNoInteractions(fixture.http());
    }

    @Test
    void releaseRetiredRefusesWithoutAPersistedReceipt() throws Exception {
        var fixture = sshAcquisitionFixture();
        var runtime = fixture.runtime();
        var draining = runtime.withDrainRequested(true, Instant.now())
                .withState(RuntimeBindingRecord.State.DRAINING, runtime.getLease(), Instant.now());
        when(fixture.bindings().findById(runtime.getBindingId())).thenReturn(draining);
        when(fixture.ownership().isHeld(any(), any())).thenReturn(true);

        assertThat(fixture.transport().releaseRetired(fixture.lease(), fixture.session())
                .toCompletableFuture().join()).isFalse();
        verify(fixture.ownership(), never()).release(any(), any());
    }

    @Test
    void externalVerifierRunsBeforeClaimAndAfterActivationAndReclaim() throws Exception {
        var events = new java.util.ArrayList<String>();
        var activation = new CompletableFuture<Void>();
        var fixture = externalFixture(runtime -> {
            events.add("verify");
            return CompletableFuture.completedFuture(null);
        });
        org.mockito.Mockito.doAnswer(invocation -> {
            events.add("claim");
            return null;
        }).when(fixture.ownership()).claim(any(), any(), any(), any());
        org.mockito.Mockito.doAnswer(invocation -> {
            events.add("assertHeld");
            return null;
        }).when(fixture.ownership()).assertHeld(any(), any(), any(), any(), org.mockito.ArgumentMatchers.eq(true));
        when(fixture.http().installContext(any(), any(), any(), any())).thenAnswer(invocation -> {
            events.add("install");
            return CompletableFuture.completedFuture(Map.of());
        });
        when(fixture.http().activateWorkspace(any(), any(), any(), org.mockito.ArgumentMatchers.eq(true)))
                .thenAnswer(invocation -> {
                    events.add("activate");
                    return activation;
                });
        var acquired = fixture.transport().acquire(fixture.lease(), fixture.session()).toCompletableFuture();
        assertThat(acquired).isNotDone();
        assertThat(events).containsExactly("verify", "claim", "install", "activate");
        activation.complete(null);
        acquired.join();
        assertThat(events).containsExactly("verify", "claim", "install", "activate", "verify", "assertHeld");
        events.clear();
        fixture.transport().reclaimMount(fixture.lease(), fixture.session()).toCompletableFuture().join();
        assertThat(events).containsExactly("verify", "claim", "install", "activate", "assertHeld");
        verify(fixture.resolver(), never()).verifyInstallable(any(), any());
    }

    @Test
    void externalPreclaimFailureOwnsNothingAndRestartReleaseStillDetachesWithoutMembership() throws Exception {
        var fixture = externalFixture(runtime -> CompletableFuture.failedFuture(com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore.unavailable()));
        assertThatThrownBy(() -> fixture.transport().acquire(fixture.lease(), fixture.session()).toCompletableFuture().join())
                .hasCauseInstanceOf(RuntimeBrokerException.class);
        verify(fixture.ownership()).requireExternalExecution(any());
        verify(fixture.ownership(), never()).claim(any(), any(), any(), any());
        verifyNoInteractions(fixture.http());
        when(fixture.sessions().findById(fixture.session().getScope(), fixture.session().getRuntimeSessionId()))
                .thenReturn(fixture.record().withState(RuntimeSessionRecord.State.RELEASING, Instant.now()));
        when(fixture.http().release(any(), any())).thenReturn(CompletableFuture.completedFuture(true));
        when(fixture.http().activateWorkspace(any(), any(), any(), org.mockito.ArgumentMatchers.eq(false)))
                .thenReturn(CompletableFuture.completedFuture(null));
        assertThat(fixture.transport().release(fixture.lease(), fixture.session()).toCompletableFuture().join()).isTrue();
        verify(fixture.http()).release(fixture.lease(), fixture.session());
        verify(fixture.ownership()).release(any(), any(), any(), any());
        when(fixture.sessions().findById(fixture.session().getScope(), fixture.session().getRuntimeSessionId()))
                .thenReturn(fixture.record().withState(RuntimeSessionRecord.State.RELEASED, Instant.now()));
        when(fixture.http().acknowledgeV2(any(), any(), any())).thenReturn(CompletableFuture.completedFuture(null));
        fixture.transport().acknowledgeV2(fixture.lease(), fixture.session(), Map.of("callId", "original")).toCompletableFuture().join();
        verify(fixture.ownership()).assertOriginalExternal(any(), any(), any(), any());
        verify(fixture.http()).acknowledgeV2(fixture.lease(), fixture.session(), Map.of("callId", "original"));
    }

    @Test
    void recoveryReclaimsAnOrdinaryLocalMountDuringPrivateRootOptIn() throws Exception {
        var fixture = fixture("local-process");
        var session = fixture.session();
        var scope = session.getScope();
        var binding = fixture.resolver().savedBinding(session.getHarnessSessionId());
        when(fixture.resolver().privateRootEnabled()).thenReturn(true);
        when(fixture.resolver().resolve(session.getHarnessSessionId(), null))
                .thenThrow(WorkspaceExecutionProfile.confinementDenied());

        assertThatThrownBy(() -> fixture.transport().reclaimMount(fixture.lease(), session))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error ->
                        assertThat(error.getCode()).isEqualTo("managed_runtime_confinement_denied"));
        verifyNoInteractions(fixture.ownership());

        fixture.transport().reclaimRecoveryMount(fixture.lease(), session).toCompletableFuture().join();
        var order = inOrder(fixture.resolver(), fixture.ownership());
        order.verify(fixture.resolver()).requireMountCurrent(scope, binding.getStorageId());
        order.verify(fixture.ownership()).claim(binding, fixture.record());
        verifyNoInteractions(fixture.http());
    }

    @Test
    void ordinaryRecoveryKeepsOwnershipUnchangedWhenTheOriginalMountCannotBeVerified() throws Exception {
        var fixture = fixture("local-process");
        var session = fixture.session();
        var binding = fixture.resolver().savedBinding(session.getHarnessSessionId());
        when(fixture.resolver().privateRootEnabled()).thenReturn(true);
        doThrow(com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore.unavailable())
                .when(fixture.resolver()).requireMountCurrent(session.getScope(), binding.getStorageId());

        unavailable(() -> fixture.transport().reclaimRecoveryMount(fixture.lease(), session));
        verifyNoInteractions(fixture.ownership(), fixture.http());
    }

    @Test
    void externalReclaimRefusesUnavailableRegistrationBeforeClaimingStorage() throws Exception {
        var fixture = externalFixture(runtime -> CompletableFuture.completedFuture(null));
        doThrow(com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore.unavailable()).when(fixture.ownership()).requireExternalExecution(any());
        unavailable(() -> fixture.transport().reclaimMount(fixture.lease(), fixture.session()));
        verify(fixture.ownership(), never()).claim(any(), any(), any(), any());
        verifyNoInteractions(fixture.http());
    }

    @Test
    void externalLifecycleReclaimPropagatesAuthorityAndSkipsClaimWhenAlreadyHeld() throws Exception {
        var authority = new com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority("close-op", 3);
        var verified = new java.util.concurrent.atomic.AtomicInteger();
        var fixture = externalFixture(runtime -> {
            verified.incrementAndGet();
            return CompletableFuture.completedFuture(null);
        }, ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "session");
        var scopeWithAuthority = fixture.session().getScope().withLifecycleAuthority(authority);
        var lifecycleSession = new RuntimeSession(fixture.session().getHarnessSessionId(),
                fixture.session().getRuntimeSessionId(), fixture.session().getTurnKind(), scopeWithAuthority);
        when(fixture.ownership().isHeld(any(), any(), any(), any())).thenReturn(true);
        when(fixture.http().installContext(any(), any(), any(), any()))
                .thenReturn(CompletableFuture.completedFuture(Map.of()));
        when(fixture.http().activateWorkspace(any(), any(), any(), org.mockito.ArgumentMatchers.eq(true)))
                .thenReturn(CompletableFuture.completedFuture(null));

        fixture.transport().reclaimMount(fixture.lease(), lifecycleSession).toCompletableFuture().join();

        assertThat(verified.get()).isEqualTo(1);
        verify(fixture.resolver(), never()).resolve(any(), any());
        verify(fixture.ownership(), never()).requireExternalExecution(any());
        verify(fixture.ownership(), never()).claim(any(), any(), any(), any());
        verify(fixture.ownership(), never()).assertHeld(any(), any(), any(), any());
        verify(fixture.ownership(), never()).assertHeld(any(), any(), any(), any(), org.mockito.ArgumentMatchers.anyBoolean());

        when(fixture.ownership().isHeld(any(), any(), any(), any())).thenReturn(false);
        fixture.transport().reclaimMount(fixture.lease(), lifecycleSession).toCompletableFuture().join();

        assertThat(verified.get()).isEqualTo(2);
        verify(fixture.ownership()).claim(any(),
                org.mockito.ArgumentMatchers.argThat(record -> authority.equals(record.getSession().getScope().getLifecycleAuthority())),
                same(fixture.runtime()), same(fixture.bindings()));
        verify(fixture.http(), org.mockito.Mockito.times(2)).activateWorkspace(any(), any(), any(),
                org.mockito.ArgumentMatchers.eq(true));

        when(fixture.bindings().findById(any())).thenReturn(fixture.runtime().withDrainRequested(true, Instant.now()));
        when(fixture.ownership().isHeld(any(), any(), any(), any())).thenReturn(true);
        fixture.transport().reclaimMount(fixture.lease(), lifecycleSession).toCompletableFuture().join();
        assertThat(verified.get()).isEqualTo(3);
        verify(fixture.http(), org.mockito.Mockito.times(2)).activateWorkspace(any(), any(), any(),
                org.mockito.ArgumentMatchers.eq(true));
    }

    @Test
    void transientContentionAfterAdmissionRechecksOwnershipWithoutReplayingTheWorker() throws Exception {
        var fixture = externalFixture(runtime -> CompletableFuture.completedFuture(null),
                WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST, "session");
        var contention = new RuntimeBrokerException(503, "tenant_guard_contended", "retry", true);
        doThrow(contention).doNothing().doThrow(contention).doNothing()
                .when(fixture.ownership()).assertHeld(any(), any(), any(), any());
        var result = Map.<String, Object>of("executionStatus", "success");
        var shell = Map.<String, Object>of("state", "settled", "result", result);
        when(fixture.http().execute(any(), any(), any())).thenReturn(CompletableFuture.completedFuture(result));
        when(fixture.http().executeV3(any(), any(), any(), any(), any())).thenReturn(CompletableFuture.completedFuture(shell));

        assertThat(fixture.transport().execute(fixture.lease(), fixture.session(), READ)
                .toCompletableFuture().join()).isEqualTo(result);
        assertThat(fixture.transport().executeV3(fixture.lease(), fixture.session(), READ, Map.of(), Map.of())
                .toCompletableFuture().join()).isEqualTo(shell);
        verify(fixture.ownership(), org.mockito.Mockito.times(4)).assertHeld(any(), any(), any(), any());
        verify(fixture.http()).execute(any(), any(), any());
        verify(fixture.http()).executeV3(any(), any(), any(), any(), any());
    }

    @Test
    void definiteRefusalDoesNotRetryAndControlPropagatesContention() throws Exception {
        var fixture = externalFixture(runtime -> CompletableFuture.completedFuture(null));
        var contention = new RuntimeBrokerException(503, "tenant_guard_contended", "retry", true);
        doThrow(WorkspaceExecutionStore.unavailable()).when(fixture.ownership()).assertHeld(any(), any(), any(), any());
        when(fixture.ownership().isHeld(any(), any(), any(), any())).thenThrow(contention);
        var result = fixture.transport().execute(fixture.lease(), fixture.session(), READ).toCompletableFuture().join();
        assertThat(result).containsEntry("executionStatus", "not_started");
        assertThat(((Map<?, ?>) result.get("error")).get("type")).isEqualTo("workspace_unavailable");
        verify(fixture.ownership()).assertHeld(any(), any(), any(), any());
        assertThatThrownBy(() -> fixture.transport().control(fixture.lease(), fixture.session(),
                Map.of("kind", "raw-file-history", "action", "snapshot"))).isSameAs(contention);
        verifyNoInteractions(fixture.http());
    }

    @Test
    void externalPreparePermanentlyRefusesInvalidAndNonCanonicalPaths() throws Exception {
        var fixture = externalFixture(runtime -> CompletableFuture.completedFuture(null));
        for (String path : java.util.List.of("../etc", "src/../lib", "src//lib", "src/./lib", ".")) {
            assertThatThrownBy(() -> fixture.transport().control(fixture.lease(), fixture.session(),
                    Map.of("kind", "raw-file-history", "action", "prepare", "promptId", "prompt-1", "paths", java.util.List.of(path))))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                        assertThat(error.getStatusCode()).isEqualTo(409);
                        assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                        assertThat(error.isRetryable()).isFalse();
                    });
        }
        verifyNoInteractions(fixture.http());
    }

    @Test
    void externalFileAuxiliaryControlsPreserveOriginalHolderAndRejectOtherOperations() throws Exception {
        var fixture = externalFixture(runtime -> CompletableFuture.completedFuture(null));
        when(fixture.http().control(any(), any(), any())).thenReturn(CompletableFuture.completedFuture(Map.of()));
        when(fixture.ownership().isHeld(any(), any(), any(), any())).thenReturn(true);
        var bind = new LinkedHashMap<String, Object>();
        bind.put("kind", "raw-file-history");
        bind.put("action", "bind");
        bind.put("state", null);
        for (var operation : java.util.List.of(bind,
                Map.<String, Object>of("kind", "raw-file-history", "action", "prepare", "promptId", "prompt-1", "paths", java.util.List.of("README.md")),
                Map.<String, Object>of("kind", "raw-file-history", "action", "snapshot"))) {
            fixture.transport().control(fixture.lease(), fixture.session(), operation).toCompletableFuture().join();
            verify(fixture.http()).control(fixture.lease(), fixture.session(), operation);
        }
        org.mockito.Mockito.clearInvocations(fixture.http());
        for (var operation : java.util.List.of(Map.<String, Object>of("kind", "history"),
                Map.<String, Object>of("kind", "manifest"), Map.<String, Object>of("kind", "prepare"),
                Map.<String, Object>of("kind", "raw-file-history"),
                Map.<String, Object>of("kind", "raw-file-history", "action", "rewind", "promptId", "prompt-1"),
                Map.<String, Object>of("kind", "workspace-context"),
                Map.<String, Object>of("kind", "raw-file-history", "action", "snapshot", "extra", true),
                Map.<String, Object>of("kind", "raw-file-history", "action", "bind", "state", Map.of("ownerSessionId", "other")))) {
            assertThatThrownBy(() -> fixture.transport().control(fixture.lease(), fixture.session(), operation))
                    .isInstanceOf(RuntimeBrokerException.class);
        }
        verifyNoInteractions(fixture.http());
        doThrow(com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore.unavailable()).when(fixture.ownership()).requireExternalExecution(any());
        unavailable(() -> fixture.transport().control(fixture.lease(), fixture.session(), bind));
        fixture.transport().control(fixture.lease(), fixture.session(), Map.of("kind", "raw-file-history", "action", "snapshot"))
                .toCompletableFuture().join();
        org.mockito.Mockito.clearInvocations(fixture.http());
        when(fixture.ownership().isHeld(any(), any(), any(), any())).thenReturn(false);
        unavailable(() -> fixture.transport().control(fixture.lease(), fixture.session(),
                Map.of("kind", "raw-file-history", "action", "snapshot")));
        verifyNoInteractions(fixture.http());
    }

    @ParameterizedTest
    @ValueSource(strings = {"external-shell", "external-developer", "ssh-developer", "file-only"})
    void userShellRecoveryReachesOriginalWorkerAndStillRequiresOwnership(String profile) throws Exception {
        var fixture = switch (profile) {
            case "external-shell" -> externalFixture(runtime -> CompletableFuture.completedFuture(null),
                    WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST, "session");
            case "external-developer" -> externalFixture(runtime -> CompletableFuture.completedFuture(null),
                    ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "session");
            case "file-only" -> externalFixture(runtime -> CompletableFuture.completedFuture(null));
            default -> sshAcquisitionFixture(ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST);
        };
        var draining = fixture.runtime().withState(RuntimeBindingRecord.State.DRAINING, fixture.lease(), Instant.now());
        when(fixture.bindings().findById(draining.getBindingId())).thenReturn(draining);
        when(fixture.ownership().isHeld(any(), any(), any(), any())).thenReturn(true);
        when(fixture.ownership().isHeld(any(), any())).thenReturn(true);
        var answer = Map.of("state", "exited");
        when(fixture.http().control(any(), any(), any())).thenReturn(CompletableFuture.completedFuture(answer));
        var status = Map.<String, Object>of("kind", "terminal-status",
                "operationId", "terminal-attach:cmd-1:process", "targetOperationId", "cmd-1",
                "sessionKey", Map.of("tenantId", fixture.session().getScope().getTenantId(),
                        "workspaceId", fixture.session().getScope().getWorkspaceId(),
                        "sessionId", fixture.session().getHarnessSessionId()));
        if ("file-only".equals(profile)) {
            assertThatThrownBy(() -> fixture.transport().control(fixture.lease(), fixture.session(), status))
                    .isInstanceOf(RuntimeBrokerException.class)
                    .extracting(error -> ((RuntimeBrokerException) error).getCode())
                    .isEqualTo("external_runtime_control_unsupported");
            verifyNoInteractions(fixture.http());
            return;
        }
        var terminate = new LinkedHashMap<>(status);
        terminate.put("kind", "terminal-terminate");
        for (var operation : List.of(status, terminate)) {
            assertThat(fixture.transport().control(fixture.lease(), fixture.session(), operation)
                    .toCompletableFuture().join()).isEqualTo(answer);
            verify(fixture.http()).control(fixture.lease(), fixture.session(), operation);
        }
        org.mockito.Mockito.clearInvocations(fixture.http());
        when(fixture.ownership().isHeld(any(), any(), any(), any())).thenReturn(false);
        when(fixture.ownership().isHeld(any(), any())).thenReturn(false);
        assertThatThrownBy(() -> fixture.transport().control(fixture.lease(), fixture.session(), status))
                .isInstanceOf(RuntimeBrokerException.class)
                .extracting(error -> ((RuntimeBrokerException) error).getCode()).isEqualTo("workspace_busy");
        verifyNoInteractions(fixture.http());
    }

    @ParameterizedTest
    @ValueSource(strings = {"session", "workspace"})
    void externalExtensionWorkerAcceptsMcpDefinitionsAndWorkerPublisher(String isolation) throws Exception {
        var fixture = externalFixture(runtime -> CompletableFuture.completedFuture(null),
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, isolation);
        List<Map<String, Object>> definitions = List.of(Map.of("name", "fixture-tool"));
        var publisher = Map.<String, Object>of("publicationId", "fixture");
        var installed = Map.<String, Object>of("state", "installed");
        when(fixture.http().mcpDefinitions(fixture.runtime())).thenReturn(CompletableFuture.completedFuture(definitions));
        when(fixture.http().installPublisherV3(fixture.lease(), fixture.session(), publisher, 1L))
                .thenReturn(CompletableFuture.completedFuture(installed));

        assertThat(fixture.transport().mcpDefinitions(fixture.runtime()).toCompletableFuture().join()).isEqualTo(definitions);
        assertThat(fixture.transport().installPublisher(fixture.lease(), fixture.session(), publisher, 1L)
                .toCompletableFuture().join()).isEqualTo(installed);
        verify(fixture.ownership()).assertHeld(any(), any(), same(fixture.runtime()), same(fixture.bindings()));
    }

    @Test
    void externalForegroundShellStillRefusesWorkerPublisherAndMcpDefinitions() throws Exception {
        var fixture = externalFixture(runtime -> CompletableFuture.completedFuture(null),
                WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST, "session");

        unavailable(() -> fixture.transport().mcpDefinitions(fixture.runtime()));
        unavailable(() -> fixture.transport().installPublisher(fixture.lease(), fixture.session(),
                Map.of("publicationId", "fixture"), 1L));
        verifyNoInteractions(fixture.http());
    }

    @ParameterizedTest
    @ValueSource(strings = {"session", "workspace"})
    void externalExtensionWorkerRefusesInstallPublicationAndAcknowledgesViaHeldOwnership(String isolation) throws Exception {
        var fixture = externalFixture(runtime -> CompletableFuture.completedFuture(null),
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, isolation);
        var grant = new com.alibaba.qwen.code.runtimebroker.RuntimePublicationGrant(
                "pub-1", "token", "https://cp.example", Map.of(), System.currentTimeMillis() + 60_000);
        unavailable(() -> fixture.transport().installPublication(fixture.lease(), fixture.session(), grant));
        verifyNoInteractions(fixture.http());

        Map<String, Object> ref = Map.of("runtimeProtocol", 3, "sessionId", fixture.session().getRuntimeSessionId(),
                "promptId", "turn-1", "callId", "call-1", "inputDigest", "sha256:" + "a".repeat(64));
        Map<String, Object> receipt = Map.of("deliveryStatus", "committed");
        when(fixture.http().acknowledgeV3(same(fixture.lease()), same(fixture.session()), any(), same(receipt)))
                .thenReturn(CompletableFuture.completedFuture(Map.of("state", "settled")));

        assertThat(fixture.transport().acknowledge(fixture.lease(), fixture.session(), ref, receipt)
                .toCompletableFuture().join()).isEqualTo(Map.of("state", "settled"));
        verify(fixture.ownership()).assertHeld(any(), any(), same(fixture.runtime()), same(fixture.bindings()));
    }

    @Test
    void externalForegroundShellStillRefusesPublicationAndCapturePaths() throws Exception {
        var fixture = externalFixture(runtime -> CompletableFuture.completedFuture(null),
                WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST, "session");
        var grant = new RuntimePublicationGrant("publication-1", "fixture-token", "http://127.0.0.1:1", Map.of());
        Map<String, Object> reference = Map.of("runtimeProtocol", 3, "sessionId", "session-a",
                "promptId", "prompt-1", "callId", "call-1", "executionCallId", "execution-1",
                "toolName", "run_shell_command", "input", Map.of("command", "echo fixture"),
                "inputDigest", "sha256:" + "a".repeat(64));

        when(fixture.http().statusV3(fixture.lease(), fixture.session(), reference, 0L))
                .thenReturn(CompletableFuture.completedFuture(Map.of("state", "running")));
        when(fixture.http().cancelV3(fixture.lease(), fixture.session(), reference))
                .thenReturn(CompletableFuture.completedFuture(Map.of("state", "cancelled")));

        unavailable(() -> fixture.transport().installPublication(fixture.lease(), fixture.session(), grant));
        unavailable(() -> fixture.transport().executeV4(fixture.lease(), fixture.session(), reference, Map.of(), null));
        unavailable(() -> fixture.transport().status(fixture.lease(), fixture.session(), reference, 0L));
        unavailable(() -> fixture.transport().cancel(fixture.lease(), fixture.session(), reference));
        assertThat(fixture.transport().execute(fixture.lease(), fixture.session(), reference)
                .toCompletableFuture().join())
                .containsEntry("executionStatus", "not_started")
                .containsEntry("error", Map.of("type", "workspace_unavailable",
                        "message", "Workspace execution was refused before dispatch."));
        // The read-only v3 pair must keep delegating for this lane:
        // RuntimeExecutionDispatcher polls statusV3 because, for a Shell that
        // outlived its execute timeout, that poll is the only way its result
        // arrives, and the cancellation path calls cancelV3 the same way.
        // Routing either through the worker-capture fence would leave every
        // refusal above green while the foreground result poll started failing.
        assertThat(fixture.transport().statusV3(fixture.lease(), fixture.session(), reference, 0L)
                .toCompletableFuture().join()).isEqualTo(Map.of("state", "running"));
        assertThat(fixture.transport().cancelV3(fixture.lease(), fixture.session(), reference)
                .toCompletableFuture().join()).isEqualTo(Map.of("state", "cancelled"));
        verify(fixture.http()).statusV3(fixture.lease(), fixture.session(), reference, 0L);
        verify(fixture.http()).cancelV3(fixture.lease(), fixture.session(), reference);
        verifyNoMoreInteractions(fixture.http());
    }

    @Test
    void externalV4AcknowledgementEnforcesOriginalExternalOwnershipWhileNonExternalSkipsIt() throws Exception {
        var external = externalFixture(runtime -> CompletableFuture.completedFuture(null),
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "workspace");
        Map<String, Object> reference = Map.of("callId", "v4-call", "resultProtocol", 4);
        Map<String, Object> result = Map.of("executionStatus", "success", "responseParts", List.of());
        when(external.http().acknowledgeV4(any(), any(), any(), any(), any()))
                .thenReturn(CompletableFuture.completedFuture(null));

        external.transport().acknowledgeV4(external.lease(), external.session(), reference, result, null)
                .toCompletableFuture().join();
        verify(external.ownership()).assertOriginalExternal(any(), any(), same(external.runtime()), same(external.bindings()));
        verify(external.http()).acknowledgeV4(external.lease(), external.session(), reference, result, null);

        var ssh = sshAcquisitionFixture();
        when(ssh.http().acknowledgeV4(any(), any(), any(), any(), any()))
                .thenReturn(CompletableFuture.completedFuture(null));
        ssh.transport().acknowledgeV4(ssh.lease(), ssh.session(), reference, result, null)
                .toCompletableFuture().join();
        verify(ssh.ownership(), never()).assertOriginalExternal(any(), any(), any(), any());
        verify(ssh.http()).acknowledgeV4(ssh.lease(), ssh.session(), reference, result, null);
    }

    @Test
    void externalAckAndRetiredReleasePreserveCallerLifecycleAuthorityForOwnershipChecks() throws Exception {
        var external = externalFixture(runtime -> CompletableFuture.completedFuture(null),
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "workspace");
        var authority = new RuntimeLifecycleAuthority("delete-op", 3);
        var authorizedSession = new RuntimeSession(external.session().getHarnessSessionId(),
                external.session().getRuntimeSessionId(), external.session().getTurnKind(),
                external.session().getScope().withLifecycleAuthority(authority));
        Map<String, Object> v2Ref = Map.of("callId", "v2-call", "dispatchMode", "deferred");
        Map<String, Object> v4Ref = Map.of("callId", "v4-call", "resultProtocol", 4);
        Map<String, Object> result = Map.of("executionStatus", "success", "responseParts", List.of());
        when(external.http().acknowledgeV2(any(), any(), any())).thenReturn(CompletableFuture.completedFuture(null));
        when(external.http().acknowledgeV4(any(), any(), any(), any(), any()))
                .thenReturn(CompletableFuture.completedFuture(null));
        var receipt = new RuntimeDrainReceipt(external.runtime().getBindingId(), external.runtime().getGeneration(),
                external.runtime().getProvisionSeed().getProvisionRequestId(), external.runtime().getResourceHandle(),
                Instant.now(), "developer-process-group", "process_group");
        var draining = external.runtime().withDrainRequested(true, Instant.now())
                .withState(RuntimeBindingRecord.State.DRAINING, external.lease(), Instant.now())
                .withDrainReceipt(receipt);
        when(external.bindings().findById(external.runtime().getBindingId())).thenReturn(draining);

        var ackCaptor = org.mockito.ArgumentCaptor.forClass(RuntimeSessionRecord.class);
        external.transport().acknowledgeV2(external.lease(), authorizedSession, v2Ref).toCompletableFuture().join();
        external.transport().acknowledgeV4(external.lease(), authorizedSession, v4Ref, result, null)
                .toCompletableFuture().join();
        verify(external.ownership(), org.mockito.Mockito.times(2))
                .assertOriginalExternal(any(), ackCaptor.capture(), same(draining), same(external.bindings()));
        assertThat(ackCaptor.getAllValues())
                .extracting(record -> record.getSession().getScope().getLifecycleAuthority())
                .containsExactly(authority, authority);

        var releaseCaptor = org.mockito.ArgumentCaptor.forClass(RuntimeSessionRecord.class);
        assertThat(external.transport().releaseRetired(external.lease(), authorizedSession)
                .toCompletableFuture().join()).isTrue();
        verify(external.ownership()).releaseStopped(any(), releaseCaptor.capture(), same(draining),
                same(external.bindings()));
        assertThat(releaseCaptor.getValue().getSession().getScope().getLifecycleAuthority()).isEqualTo(authority);
    }

    @Test
    void externalCallThatProvablyNeverStartedSettlesAsNotStarted() throws Exception {
        var restarted = new RuntimeBrokerException(409, "managed_context_unavailable", "refused", false);
        var down = requestFailure(new ConnectException("refused"));
        var connectTimeout = requestFailure(new HttpConnectTimeoutException("connect"));
        for (var entry : Map.of(restarted, "managed_context_unavailable", down, "managed_runtime_unreachable",
                connectTimeout, "managed_runtime_unreachable").entrySet()) {
            var fixture = failingFixture(externalFixture(runtime -> CompletableFuture.completedFuture(null),
                    ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "workspace"), entry.getKey());

            var file = fixture.transport().execute(fixture.lease(), fixture.session(), READ).toCompletableFuture().join();
            assertThat(file).containsEntry("executionStatus", "not_started").doesNotContainKey("capture");
            assertThat(file.get("error")).asInstanceOf(MAP).containsEntry("type", entry.getValue());

            var shell = fixture.transport().executeV3(fixture.lease(), fixture.session(), READ, Map.of(), Map.of())
                    .toCompletableFuture().join();
            assertThat(shell).containsEntry("state", "settled").extractingByKey("result").asInstanceOf(MAP)
                    .containsEntry("executionStatus", "not_started").containsEntry("capture", null)
                    .extractingByKey("error").asInstanceOf(MAP).containsEntry("type", entry.getValue());
        }
    }

    @Test
    void everyOtherExternalFailureAndEveryOtherProviderKeepsAnUnknownOutcome() throws Exception {
        var restarted = new RuntimeBrokerException(409, "managed_context_unavailable", "refused", false);
        for (var failure : List.of(requestFailure(new HttpTimeoutException("request")),
                requestFailure(new IOException("Connection reset")),
                new RuntimeBrokerException(409, "managed_runtime_identity_conflict", "conflict", false))) {
            assertUnknown(externalFixture(runtime -> CompletableFuture.completedFuture(null),
                    ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "workspace"), failure);
        }
        assertUnknown(sshAcquisitionFixture(), restarted);
        assertUnknown(sshAcquisitionFixture(), requestFailure(new ConnectException("refused")));
    }

    @Test
    void anUnreachableExternalWorkerIsNamedForFileHistoryOnly() throws Exception {
        Map<String, Object> prepare = Map.of("kind", "raw-file-history", "action", "prepare", "promptId", "prompt-1",
                "paths", List.of("README.md"));
        for (String digest : List.of(WorkspaceExecutionProfile.CAPABILITY_DIGEST,
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST)) {
            var fixture = externalFixture(runtime -> CompletableFuture.completedFuture(null), digest, "session");
            assertThat(controlFailure(fixture, prepare, new ConnectException("refused"))).isEqualTo("managed_runtime_unreachable");
            assertThat(controlFailure(fixture, prepare, new IOException("reset"))).isEqualTo("managed_runtime_unavailable");
        }
        assertThat(controlFailure(sshAcquisitionFixture(), prepare, new ConnectException("refused")))
                .isEqualTo("managed_runtime_unavailable");
    }

    @Test
    void aRefusedConnectionOfTheRealTransportReachesTheClassification() throws Exception {
        var fixture = externalFixture(runtime -> CompletableFuture.completedFuture(null));
        var transport = new WorkspaceRuntimeTransport(new HttpRuntimeTransport(), fixture.resolver(), fixture.ownership(),
                fixture.bindings(), fixture.sessions(), runtime -> CompletableFuture.completedFuture(null));
        assertThat(transport.execute(fixture.lease(), fixture.session(), READ).toCompletableFuture().join().get("error"))
                .asInstanceOf(MAP).containsEntry("type", "managed_runtime_unreachable");
    }

    private static final Map<String, Object> READ = Map.of("sessionId", "runtime-session-a", "promptId", "prompt-1",
            "callId", "call-1", "argsDigest", "sha256:" + "a".repeat(64), "toolName", "read_file",
            "input", Map.of("file_path", "README.md"));

    private static RuntimeBrokerException requestFailure(IOException cause) {
        return new RuntimeBrokerException(503, "managed_runtime_unavailable", "Managed Runtime request failed.", true, cause);
    }

    private static Fixture failingFixture(Fixture fixture, RuntimeBrokerException failure) {
        when(fixture.http().execute(any(), any(), any())).thenReturn(CompletableFuture.failedFuture(failure));
        when(fixture.http().executeV3(any(), any(), any(), any(), any())).thenReturn(CompletableFuture.failedFuture(failure));
        return fixture;
    }

    private static void assertUnknown(Fixture fixture, RuntimeBrokerException failure) {
        failingFixture(fixture, failure);
        assertThat(fixture.transport().execute(fixture.lease(), fixture.session(), READ).toCompletableFuture())
                .completesExceptionallyWithin(Duration.ofSeconds(1)).withThrowableThat().havingRootCause().isSameAs(root(failure));
        assertThat(fixture.transport().executeV3(fixture.lease(), fixture.session(), READ, Map.of(), Map.of()).toCompletableFuture())
                .completesExceptionallyWithin(Duration.ofSeconds(1)).withThrowableThat().havingRootCause().isSameAs(root(failure));
    }

    private static Throwable root(RuntimeBrokerException failure) {
        return failure.getCause() == null ? failure : failure.getCause();
    }

    private static String controlFailure(Fixture fixture, Map<String, Object> operation, IOException cause) {
        when(fixture.http().control(any(), any(), any())).thenReturn(CompletableFuture.failedFuture(requestFailure(cause)));
        return ((RuntimeBrokerException) fixture.transport().control(fixture.lease(), fixture.session(), operation)
                .toCompletableFuture().exceptionNow()).getCode();
    }

    private static Fixture externalFixture(java.util.function.Function<RuntimeBindingRecord,
            java.util.concurrent.CompletionStage<Void>> verifier) throws Exception {
        return externalFixture(verifier, WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
    }

    private static Fixture externalFixture(java.util.function.Function<RuntimeBindingRecord,
            java.util.concurrent.CompletionStage<Void>> verifier, String digest, String isolation) throws Exception {
        var fixture = fixture();
        var previous = fixture.session();
        var originalScope = previous.getScope();
        var scope = new RuntimeScope(originalScope.getTenantId(), originalScope.getWorkspaceId(), originalScope.getWorkspaceGeneration(),
                originalScope.getCanonicalCwd(), digest, isolation);
        var session = new RuntimeSession(previous.getHarnessSessionId(), previous.getRuntimeSessionId(), previous.getTurnKind(), scope);
        String isolationKey = "session".equals(isolation) ? session.getHarnessSessionId() : null;
        var request = new RuntimeProvisionRequest(scope, isolationKey, "external-workspace", scope.getWorkspaceId());
        var context = new ContextBinding(scope.getTenantId(), scope.getWorkspaceId(), Long.parseLong(scope.getWorkspaceGeneration()),
                scope.getWorkspaceId(), ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        var runtime = new RuntimeBindingRecord(fixture.runtime().getBindingId(), request, fixture.runtime().getProvisionSeed(),
                fixture.runtime().getGeneration(), RuntimeBindingRecord.State.READY, fixture.lease(),
                new RuntimeResourceHandle("external-workspace", 1, Map.of("component-only", true)), 3, false,
                null, null, 0, 1, null, Instant.now(), Instant.now());
        var record = new RuntimeSessionRecord(session, runtime.getBindingId(), runtime.getGeneration(),
                RuntimeSessionRecord.State.READY, 1, Instant.now());
        when(fixture.bindings().findById(runtime.getBindingId())).thenReturn(runtime);
        when(fixture.sessions().findById(scope, session.getRuntimeSessionId())).thenReturn(record);
        when(fixture.resolver().savedBinding(session.getHarnessSessionId())).thenReturn(context);
        when(fixture.resolver().resolve(session.getHarnessSessionId(), null))
                .thenReturn(new WorkspaceRuntimeResolver.Resolved(context, scope));
        return new Fixture(new WorkspaceRuntimeTransport(fixture.http(), fixture.resolver(), fixture.ownership(), fixture.bindings(),
                fixture.sessions(), verifier), fixture.http(), fixture.resolver(), fixture.ownership(), fixture.bindings(), fixture.sessions(),
                runtime, record, fixture.lease(), session);
    }

    private static void unavailable(Runnable action) {
        assertThatThrownBy(action::run).isInstanceOf(RuntimeBrokerException.class)
                .extracting(error -> ((RuntimeBrokerException) error).getCode()).isEqualTo("workspace_unavailable");
    }

    private static Fixture fixture() throws Exception {
        return fixture("ssh-process");
    }

    private static Fixture fixture(String provisionerKind) throws Exception {
        var scope = new RuntimeScope("tenant-a", "workspace-a", "7", "/runtime/workspaces/workspace-a",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var session = new RuntimeSession("session-a", "runtime-session-a", "continuation", scope);
        var seed = new RuntimeProvisionSeed("provision-01", "runtime-01", "boot-01", "lease-01", 4, "fixture-token");
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:1"), seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        var provision = new RuntimeProvisionRequest(scope, null, provisionerKind, "storage://workspace-a");
        var runtime = new RuntimeBindingRecord("binding-a", provision, seed, 9, RuntimeBindingRecord.State.DRAINING,
                lease, new RuntimeResourceHandle(provisionerKind, 1, Map.of("fixture", "wrapper-only")),
                3, true, null, null, 0, 1, null, Instant.now(), Instant.now());
        var record = new RuntimeSessionRecord(session, "binding-a", 9, RuntimeSessionRecord.State.READY, 1, Instant.now());
        var binding = new ContextBinding(scope.getTenantId(), scope.getWorkspaceId(), 7, provision.getStorageId(), ".", "config-a", 1);
        var resolver = mock(WorkspaceRuntimeResolver.class);
        when(resolver.savedBinding(session.getHarnessSessionId())).thenReturn(binding);
        var bindings = mock(RuntimeBindingRepository.class);
        when(bindings.findById("binding-a")).thenReturn(runtime);
        var sessions = mock(RuntimeSessionRepository.class);
        when(sessions.findById(scope, session.getRuntimeSessionId())).thenReturn(record);
        var ownership = mock(JdbcWorkspaceExecutionStore.class);
        var http = mock(HttpRuntimeTransport.class);
        return new Fixture(new WorkspaceRuntimeTransport(http, resolver, ownership, bindings, sessions), http, resolver,
                ownership, bindings, sessions, runtime, record, lease, session);
    }

    private static Fixture sshAcquisitionFixture() throws Exception {
        return sshAcquisitionFixture(WorkspaceExecutionProfile.CAPABILITY_DIGEST);
    }

    private static Fixture sshAcquisitionFixture(String capabilityDigest) throws Exception {
        var fixture = fixture();
        var original = fixture.runtime();
        var oldScope = fixture.session().getScope();
        var scope = new RuntimeScope(oldScope.getTenantId(), oldScope.getWorkspaceId(), oldScope.getWorkspaceGeneration(),
                oldScope.getCanonicalCwd(), capabilityDigest, "session");
        var session = new RuntimeSession(fixture.session().getHarnessSessionId(), fixture.session().getRuntimeSessionId(),
                fixture.session().getTurnKind(), scope);
        var request = new RuntimeProvisionRequest(scope, session.getHarnessSessionId(), "ssh-process", original.getRequest().getStorageId());
        var runtime = new RuntimeBindingRecord(original.getBindingId(), request, original.getProvisionSeed(), original.getGeneration(),
                RuntimeBindingRecord.State.READY, original.getLease(), new RuntimeResourceHandle("ssh-process", 1, Map.of("fixture", true)),
                3, false, null, null, 0, 1, null, Instant.now(), Instant.now());
        var record = new RuntimeSessionRecord(session, runtime.getBindingId(), runtime.getGeneration(),
                RuntimeSessionRecord.State.READY, 1, Instant.now());
        var binding = fixture.resolver().savedBinding(session.getHarnessSessionId());
        when(fixture.bindings().findById(runtime.getBindingId())).thenReturn(runtime);
        when(fixture.sessions().findById(scope, session.getRuntimeSessionId())).thenReturn(record);
        when(fixture.resolver().resolve(session.getHarnessSessionId(), null))
                .thenReturn(new WorkspaceRuntimeResolver.Resolved(binding, scope));
        return new Fixture(fixture.transport(), fixture.http(), fixture.resolver(), fixture.ownership(),
                fixture.bindings(), fixture.sessions(), runtime, record, fixture.lease(), session);
    }

    @Test
    void scratchLocalSessionForwardsAcknowledgeV2Directly() throws Exception {
        var fixture = fixture();
        var scratchScope = new RuntimeScope("tenant", "ws", "1", "/tmp/scratch",
                "sha256:" + "0".repeat(64), "session");
        var scratchSession = new RuntimeSession("harness-scratch", "runtime-scratch",
                "bootstrap", scratchScope);
        Map<String, Object> reference = Map.of("callId", "scratch-call");
        when(fixture.http().acknowledgeV2(fixture.lease(), scratchSession, reference))
                .thenReturn(CompletableFuture.completedFuture(null));

        fixture.transport().acknowledgeV2(fixture.lease(), scratchSession, reference)
                .toCompletableFuture().join();

        verify(fixture.http()).acknowledgeV2(fixture.lease(), scratchSession, reference);
        verify(fixture.resolver(), never()).resolve(any(), any());
        verifyNoInteractions(fixture.ownership());
    }

    private record Fixture(WorkspaceRuntimeTransport transport, HttpRuntimeTransport http, WorkspaceRuntimeResolver resolver,
            JdbcWorkspaceExecutionStore ownership, RuntimeBindingRepository bindings, RuntimeSessionRepository sessions,
            RuntimeBindingRecord runtime, RuntimeSessionRecord record, RuntimeLease lease, RuntimeSession session) {
    }
}
