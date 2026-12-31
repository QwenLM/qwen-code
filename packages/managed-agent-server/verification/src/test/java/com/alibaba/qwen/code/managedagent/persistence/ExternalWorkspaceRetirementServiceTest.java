package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.session.DelegationOrigin;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.provisioning.external.ExternalWorkspaceProvisioner;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalRuntimeClient;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalWorkspaceRecoveryGateway;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.assertj.core.api.ThrowableAssert.ThrowingCallable;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.EnumSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;

class ExternalWorkspaceRetirementServiceTest {
    private static final String VALID_EVIDENCE = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    private static final String VALID_CANCELLATION_AUDIT = "cancel-01234567-89ab-cdef-0123-456789abcdef";

    private ManagedSchemaJdbcTemplate jdbc;
    private JdbcRuntimeBindingRepository bindings;
    private JdbcRuntimeSessionRepository sessions;
    private JdbcToolExecutionRepository executions;
    private JdbcWorkspaceExecutionStore ownership;
    private ExternalWorkspaceProvisioner provider;
    private RuntimeBindingRecord original;
    private RuntimeProvisionRequest placement;
    private ExternalWorkspaceRetirementService service;
    private ExternalWorkspaceRetirementService.Request request;

    @BeforeEach
    void setUp() throws Exception {
        var source = new DriverManagerDataSource("jdbc:h2:mem:external-retirement-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1", "sa", "");
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        var manager = new DataSourceTransactionManager(source);
        var registration = new ExternalStorageRegistrationStore(jdbc, manager);
        new ExternalWorkspaceRegistrationService(registration, new ExternalWorkspaceMaterializationStore(jdbc, manager))
                .ensureEphemeralRegistered("tenant", "owner", "register", new EphemeralWorkspaceRegistration(
                        "provider", "workspace", "/var/lib/managed-workspace", 1), "Personal");
        for (String id : List.of("user-session", "empty-probe", "completed-turn-session")) {
            jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, title, gmt_create, gmt_modified, workspace_id,"
                    + " workspace_generation, workspace_storage_id, cwd_relative, context_config_ref, context_revision,"
                    + " workspace_config_ref, workspace_policy_ref, tool_profile, creator_actor_key)"
                    + " VALUES ('tenant', ?, 'qwen-code', ?, 1, 1, 'workspace', 1, 'workspace', '.', ?, 1, ?, ?, ?, ?)",
                    id, id, WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, WorkspaceExecutionProfile.CONFIG_REF,
                    WorkspaceExecutionProfile.POLICY_REF, "hosted-workspace-external-files/1", com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.actorKey("tenant", "owner"));
        }
        bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        sessions = new JdbcRuntimeSessionRepository(source);
        executions = new JdbcToolExecutionRepository(source);
        ownership = new JdbcWorkspaceExecutionStore(jdbc, manager);
        placement = new RuntimeProvisionRequest(new RuntimeScope("tenant", "workspace", "1", "/var/lib/managed-workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace"), null, "external-workspace", "workspace");
        original = bindings.findOrCreate(placement);
        original = bindings.claimOperation(original.getBindingId(), "initial", Duration.ofMinutes(1));
        provider = new ExternalWorkspaceProvisioner(mock(ExternalRuntimeClient.class), registration, "provider", Duration.ofSeconds(1));
        var handle = provider.ensureResource(placement, original.getProvisionSeed(), null).toCompletableFuture().get();
        original = bindings.compareAndSet(original, original.withResourceHandle(handle, Instant.now())
                .withState(RuntimeBindingRecord.State.RECOVERY_BLOCKED, null, Instant.now()));
        original = bindings.releaseOperation(original.getBindingId(), "initial", original.getOperationGeneration());
        var recoveryGateway = mock(ExternalWorkspaceRecoveryGateway.class);
        doAnswer(invocation -> {
            provider.validateTerminalOriginal(invocation.getArgument(0));
            return null;
        })
                .when(recoveryGateway).validateExternalTerminalOriginal(any());
        service = new ExternalWorkspaceRetirementService(jdbc, manager, bindings, registration,
                new JdbcManagedWorkspaceRegistry(jdbc), recoveryGateway, new ObjectMapper().findAndRegisterModules());
        request = new ExternalWorkspaceRetirementService.Request("tenant", "owner", "workspace", 1,
                original.getBindingId(), original.getGeneration(), original.getVersion(), UUID.randomUUID().toString());
    }

    @AfterEach
    void close() {
        if (provider != null) {
            provider.close();
        }
    }

    private ExternalWorkspaceRetirementService.TerminationProof terminated(ExternalWorkspaceRetirementService.Identity identity) {
        return new ExternalWorkspaceRetirementService.TerminationProof(identity, "sandbox-original", "Terminated",
                Instant.now(), "audit-original", "a".repeat(64));
    }

    private ExternalWorkspaceRetirementService.UnallocatedProof cancelled(ExternalWorkspaceRetirementService.Identity identity) {
        return new ExternalWorkspaceRetirementService.UnallocatedProof(identity, "NEVER_ALLOCATED_AND_CANCELLED", Instant.now(),
                VALID_CANCELLATION_AUDIT, "b".repeat(64));
    }

    @Test
    void committedCancellationIsReadableThroughInspectAndResume() {
        var receipt = service.cancelUnallocated(request, this::cancelled);

        // A host that lost the cancellation response reads the same committed receipt back.
        var inspected = service.inspect(request);
        assertThat(inspected).isNotNull();
        assertThat(inspected.retirementId()).isEqualTo(receipt.retirementId());
        assertThat(inspected.state()).isEqualTo("RELEASED");
        assertThat(inspected.fencedVersion()).isEqualTo(receipt.fencedVersion());
        assertThat(inspected.proofDigest()).isEqualTo(receipt.proofDigest());
        assertThat(inspected.auditId()).isEqualTo(VALID_CANCELLATION_AUDIT);
        assertThat(inspected.evidenceSha256()).isEqualTo("b".repeat(64));
        assertThat(inspected.resumed()).isTrue();

        assertThat(service.resume(request, inspected.proofDigest())).isEqualTo(inspected);
        assertThat(jdbc.queryForObject("SELECT state FROM ma_workspace", String.class)).isEqualTo("ACTIVE");
        var next = bindings.findOrCreate(placement);
        assertThat(bindings.findActive(placement).getBindingId()).isEqualTo(next.getBindingId());
        jdbc.update("UPDATE ma_workspace SET state = 'DRAINING'");
        var draining = durableState();
        assertThat(service.resume(request, inspected.proofDigest())).isEqualTo(inspected);
        assertThat(durableState()).isEqualTo(draining);
        assertBlocked(() -> service.retire(request, ignored -> {
            throw new AssertionError("A cancellation is not a termination receipt");
        }));
    }

    @Test
    void cancellationIsDurableIdempotentAndDoesNotDrainWorkspace() {
        var sessionsBefore = workspaceSessions();
        var receipt = service.cancelUnallocated(request, this::cancelled);
        assertThat(receipt.state()).isEqualTo("RELEASED");
        assertThat(bindings.findById(original.getBindingId()).getState()).isEqualTo(RuntimeBindingRecord.State.RELEASED);
        assertThat(jdbc.queryForObject("SELECT state FROM ma_workspace", String.class)).isEqualTo("ACTIVE");
        assertThat(workspaceSessions()).isEqualTo(sessionsBefore);
        assertThat(service.cancelUnallocated(request, ignored -> { throw new AssertionError("No repeated cancellation"); }))
                .isEqualTo(receipt);
        assertBlocked(() -> service.cancelUnallocated(requestAtVersion(request.expectedVersion() + 1), ignored -> {
            throw new AssertionError("Changed cancellation request must not reach the host");
        }));
        // A committed cancellation is readable: inspect answers it instead of 409.
        assertThat(service.inspect(request).proofDigest()).isEqualTo(receipt.proofDigest());
        var next = bindings.findOrCreate(placement);
        assertThat(service.cancelUnallocated(request, ignored -> { throw new AssertionError("Keep replacement"); })).isEqualTo(receipt);
        assertThat(bindings.findActive(placement).getBindingId()).isEqualTo(next.getBindingId());
    }

    @ParameterizedTest
    @ValueSource(strings = {"proof_digest", "proof_json"})
    void cancellationReplayRefusesInconsistentStoredProof(String field) {
        service.cancelUnallocated(request, this::cancelled);
        var operations = new WorkspaceOperations(jdbc, request.tenantId());
        operations.update(WorkspaceOperations.Kind.WORKSPACE_RETIREMENT, request.retirementId(),
                Map.of(field, "null"));

        assertCancellationReplayBlocked();
        assertBlocked(() -> service.inspect(request));
    }

    @Test
    void cancellationReplayRefusesAStoredPlanForAnotherIdentity() throws Exception {
        service.cancelUnallocated(request, this::cancelled);
        var operations = new WorkspaceOperations(jdbc, request.tenantId());
        var kind = WorkspaceOperations.Kind.WORKSPACE_RETIREMENT;
        var saved = operations.find(kind, request.retirementId(), false);
        var plan = new ObjectMapper().readTree((String) saved.get("request_json"));
        // Keep the proof and its digest intact so only the identity cross-check can reject the replay.
        ((ObjectNode) plan.required("identity")).put("handleIdentity", "c".repeat(64));
        assertThat(jdbc.update("UPDATE ma_operation SET request_json = ? WHERE operation_kind = ? AND operation_id = ?",
                plan.toString(), kind.name(), request.retirementId())).isEqualTo(1);

        assertCancellationReplayBlocked();
    }

    @Test
    void cancellationInspectRefusesAStoredPlanForAnotherRequest() throws Exception {
        service.cancelUnallocated(request, this::cancelled);
        var operations = new WorkspaceOperations(jdbc, request.tenantId());
        var kind = WorkspaceOperations.Kind.WORKSPACE_RETIREMENT;
        var plan = new ObjectMapper().readTree((String) operations.find(kind, request.retirementId(), false).get("request_json"));
        // The version 2 read path must still bind the receipt to the exact request it was committed for.
        ((ObjectNode) plan.required("request")).put("bindingId", "another-binding");
        assertThat(jdbc.update("UPDATE ma_operation SET request_json = ? WHERE operation_kind = ? AND operation_id = ?",
                plan.toString(), kind.name(), request.retirementId())).isEqualTo(1);

        assertBlocked(() -> service.inspect(request));
    }

    private void assertCancellationReplayBlocked() {
        assertThatThrownBy(() -> service.cancelUnallocated(request, ignored -> {
            throw new AssertionError("Replay must not call the host");
        })).isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
            assertThat(error.getStatusCode()).isEqualTo(409);
            assertThat(error.getCode()).isEqualTo("external_workspace_retirement_blocked");
        });
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void cancellationPreservesOtherReadyBindingAndStorageHolder(boolean sameSlot) throws Exception {
        // Reproduce persisted legacy overlap; current placement refuses to create it.
        jdbc.update("UPDATE ma_runtime_binding SET binding_state = 'RELEASED' WHERE binding_id = ?", original.getBindingId());
        RuntimeProvisionRequest otherRequest = placement;
        if (sameSlot) {
            jdbc.update("UPDATE ma_runtime_slot SET active_binding_id = NULL WHERE active_binding_id = ?", original.getBindingId());
        } else {
            otherRequest = new RuntimeProvisionRequest(new RuntimeScope("tenant", "workspace", "1", "/var/lib/managed-workspace",
                    WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST, "session"),
                    "foreign-session", "external-workspace", "workspace");
        }
        var other = bindings.findOrCreate(otherRequest);
        if (sameSlot) {
            assertThat(other.getGeneration()).isGreaterThan(original.getGeneration());
        }
        jdbc.update("UPDATE ma_runtime_binding SET binding_state = 'RECOVERY_BLOCKED' WHERE binding_id = ?", original.getBindingId());
        other = bindings.claimOperation(other.getBindingId(), "other", Duration.ofMinutes(1));
        var otherHandle = provider.ensureResource(otherRequest, other.getProvisionSeed(), null).toCompletableFuture().get();
        var seed = other.getProvisionSeed();
        other = bindings.compareAndSet(other, other.withAttestation(new RuntimeLease(seed.getProvisionalRuntimeId(),
                URI.create("http://127.0.0.1:19219"), seed.getToken(), seed.getLeaseId(), seed.getEpoch()),
                otherHandle, Instant.now(), Instant.now()));
        other = bindings.releaseOperation(other.getBindingId(), "other", other.getOperationGeneration());
        jdbc.update("UPDATE ma_storage_owner SET holder_id = 'foreign', binding_id = ?, runtime_generation = ?, runtime_session_id = 'foreign-session'",
                other.getBindingId(), other.getGeneration());
        var ownerBefore = WorkspaceOperations.rows(jdbc, "SELECT * FROM ma_storage_owner");
        var otherBefore = bindings.findById(other.getBindingId());

        var receipt = service.cancelUnallocated(request, this::cancelled);

        assertThat(receipt.state()).isEqualTo("RELEASED");
        assertThat(bindings.findById(original.getBindingId()).getState()).isEqualTo(RuntimeBindingRecord.State.RELEASED);
        assertThat(WorkspaceOperations.rows(jdbc, "SELECT * FROM ma_storage_owner")).isEqualTo(ownerBefore);
        assertThat(bindings.findById(other.getBindingId()).getVersion()).isEqualTo(otherBefore.getVersion());
        assertThat(bindings.findActive(otherRequest).getBindingId()).isEqualTo(other.getBindingId());
        if (!sameSlot) {
            assertThat(bindings.findActive(placement)).isNull();
        }
        assertThat(jdbc.queryForObject("SELECT state FROM ma_workspace", String.class)).isEqualTo("ACTIVE");
    }

    @Test
    void cancellationPreservesAnExactSelfHolderWithoutReleasing() {
        jdbc.update("UPDATE ma_storage_owner SET holder_id = ?, binding_id = ?, runtime_generation = ?",
                "holder", original.getBindingId(), original.getGeneration());
        var before = durableState();
        var observations = new AtomicInteger();

        assertThatThrownBy(() -> service.cancelUnallocated(request, identity -> {
            observations.incrementAndGet();
            return cancelled(identity);
        })).isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
            assertThat(error.getStatusCode()).isEqualTo(409);
            assertThat(error.getCode()).isEqualTo("external_workspace_retirement_blocked");
        });
        assertThat(durableState()).isEqualTo(before);
        assertThat(observations).hasValue(1);
    }

    @Test
    void cancellationRefusesExecutionHistoryWithoutRelease() {
        runtimeSession(RuntimeSessionRecord.State.RELEASED);
        var before = durableState();
        assertThatThrownBy(() -> service.cancelUnallocated(request, this::cancelled)).isInstanceOf(RuntimeBrokerException.class);
        assertThat(durableState()).isEqualTo(before);
    }

    @Test
    void cancellationRefusesAnAttestedRecoveryBlockedBindingBeforeCallingHost() {
        makeReady();
        moveOriginalTo(RuntimeBindingRecord.State.RECOVERY_BLOCKED);
        assertThat(original.getLease()).isNotNull();
        assertThat(original.getAttestationGeneration()).isPositive();
        var before = durableState();
        assertThatThrownBy(() -> service.cancelUnallocated(request, ignored -> {
            throw new AssertionError("Must refuse before host cancellation");
        })).isInstanceOf(RuntimeBrokerException.class);
        assertThat(durableState()).isEqualTo(before);
    }

    @Test
    void rejectsWorkspaceOperatorBeforeCallingEitherHostVerifier() {
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES ('tenant', 'workspace', ?, 'OPERATOR')", "operator".getBytes(StandardCharsets.UTF_8));
        assertThat(new JdbcManagedWorkspaceRegistry(jdbc).accessOf("tenant", "operator", "workspace"))
                .isEqualTo(WorkspaceAccess.OPERATOR);
        var operatorRequest = new ExternalWorkspaceRetirementService.Request(request.tenantId(), "operator",
                request.workspaceId(), request.workspaceGeneration(), request.bindingId(), request.runtimeGeneration(),
                request.expectedVersion(), request.retirementId());
        var before = durableState();

        assertThatThrownBy(() -> service.cancelUnallocated(operatorRequest, ignored -> {
            throw new AssertionError("An operator must not trigger host cancellation");
        })).isInstanceOf(RuntimeBrokerException.class)
                .hasFieldOrPropertyWithValue("statusCode", 409)
                .hasFieldOrPropertyWithValue("code", "external_workspace_retirement_blocked");
        assertThatThrownBy(() -> service.retire(operatorRequest, ignored -> {
            throw new AssertionError("An operator must not trigger host termination verification");
        })).isInstanceOf(RuntimeBrokerException.class)
                .hasFieldOrPropertyWithValue("statusCode", 409)
                .hasFieldOrPropertyWithValue("code", "external_workspace_retirement_blocked");
        assertThat(durableState()).isEqualTo(before);
        assertThat(service.inspect(request)).isNull();
    }

    @ParameterizedTest
    @CsvSource({
        "Terminated,0," + VALID_CANCELLATION_AUDIT + "," + VALID_EVIDENCE,
        "NEVER_ALLOCATED_AND_CANCELLED,-180," + VALID_CANCELLATION_AUDIT + "," + VALID_EVIDENCE,
        "NEVER_ALLOCATED_AND_CANCELLED,120," + VALID_CANCELLATION_AUDIT + "," + VALID_EVIDENCE,
        "NEVER_ALLOCATED_AND_CANCELLED,0,cancel-------------------------------------," + VALID_EVIDENCE,
        "NEVER_ALLOCATED_AND_CANCELLED,0," + VALID_CANCELLATION_AUDIT + ",not-a-digest"
    })
    void cancellationRefusesAnInvalidObservationWithoutRelease(
            String state, long offsetSeconds, String auditId, String evidenceSha256) {
        var before = durableState();
        assertThatThrownBy(() -> service.cancelUnallocated(request, identity ->
                new ExternalWorkspaceRetirementService.UnallocatedProof(identity, state,
                        Instant.now().plusSeconds(offsetSeconds), auditId, evidenceSha256)))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getStatusCode()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("external_workspace_retirement_blocked");
                });
        assertThat(durableState()).isEqualTo(before);
    }

    @Test
    void refusesHostProofForAnotherOriginalBeforeWritingSettlement() {
        var before = durableState();
        assertBlocked(() -> service.cancelUnallocated(request, identity -> cancelled(anotherOriginal(identity))));
        assertBlocked(() -> service.retire(request, identity -> terminated(anotherOriginal(identity))));
        assertThat(durableState()).isEqualTo(before);
        assertThat(service.inspect(request)).isNull();
    }

    private static ExternalWorkspaceRetirementService.Identity anotherOriginal(
            ExternalWorkspaceRetirementService.Identity original) {
        return new ExternalWorkspaceRetirementService.Identity(original.tenantId(), original.workspaceId(),
                original.workspaceGeneration(), original.bindingId(), original.runtimeGeneration(),
                original.providerId(), original.provisionRequestId(), "f".repeat(64));
    }

    @Test
    void staleExpectedVersionRefusesEitherSettlementWithoutCallingTheHost() {
        var stale = requestAtVersion(request.expectedVersion() - 1);
        var before = durableState();
        assertBlocked(() -> service.cancelUnallocated(stale, ignored -> {
            throw new AssertionError("A stale cancellation must not reach the host");
        }));
        assertBlocked(() -> service.retire(stale, ignored -> {
            throw new AssertionError("A stale retirement must not reach the host");
        }));
        assertThat(durableState()).isEqualTo(before);
        assertThat(service.inspect(request)).isNull();
    }

    @Test
    void settlementRechecksTheVersionAfterHostVerification() {
        var before = new AtomicReference<Map<String, List<Map<String, Object>>>>();
        assertBlocked(() -> service.cancelUnallocated(request, identity -> {
            advanceOriginalVersion();
            before.set(durableState());
            return cancelled(identity);
        }));
        assertThat(durableState()).isEqualTo(before.getAndSet(null));

        request = requestForOriginal();
        assertBlocked(() -> service.retire(request, identity -> {
            advanceOriginalVersion();
            before.set(durableState());
            return terminated(identity);
        }));
        assertThat(durableState()).isEqualTo(before.get());
        assertThat(service.inspect(request)).isNull();
    }

    private void advanceOriginalVersion() {
        long version = original.getVersion();
        original = bindings.claimOperation(original.getBindingId(), "reconcile", Duration.ofMinutes(1));
        original = bindings.releaseOperation(original.getBindingId(), "reconcile", original.getOperationGeneration());
        assertThat(original.getVersion()).isGreaterThan(version);
    }

    @Test
    void cancellationLeavesADrainingWorkspaceUnchanged() {
        jdbc.update("UPDATE ma_workspace SET state = 'DRAINING' WHERE workspace_id = 'workspace'");
        var before = durableState();
        var observations = new AtomicInteger();
        assertBlocked(() -> service.cancelUnallocated(request, identity -> {
            observations.incrementAndGet();
            return cancelled(identity);
        }));
        assertThat(observations).hasValue(1);
        assertThat(durableState()).isEqualTo(before);
    }

    @Test
    void aLiveRecoveryClaimBlocksRetirementOfALostBinding() {
        makeReady();
        makeLost();
        original = bindings.claimOperation(original.getBindingId(), "recovery", Duration.ofMinutes(1));
        request = requestForOriginal();
        var before = durableState();

        assertBlocked(() -> service.retire(request, this::terminated));

        assertThat(durableState()).isEqualTo(before);
        assertThat(service.inspect(request)).isNull();
    }

    @Test
    void aLiveProvisionClaimBlocksCancellationBeforeHostVerification() {
        original = bindings.claimOperation(original.getBindingId(), "in-flight", Duration.ofMinutes(1));
        request = requestForOriginal();
        var before = durableState();
        assertThatThrownBy(() -> service.cancelUnallocated(request, ignored -> {
            throw new AssertionError("An active provision claim must fence host cancellation");
        })).isInstanceOfSatisfying(RuntimeBrokerException.class, error -> assertThat(error.getStatusCode()).isEqualTo(409));
        assertThat(durableState()).isEqualTo(before);
    }

    @ParameterizedTest
    @ValueSource(strings = {"UPDATE ma_storage_owner SET binding_id = ?",
            "UPDATE ma_runtime_slot SET active_binding_id = NULL WHERE active_binding_id = ?"})
    void cancellationKeepsAConflictingStorageOwnerOrAnEmptyOriginalSlot(String seedHistory) {
        jdbc.update(seedHistory, original.getBindingId());
        var before = durableState();
        assertThatThrownBy(() -> service.cancelUnallocated(request, this::cancelled))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> assertThat(error.getStatusCode()).isEqualTo(409));
        assertThat(durableState()).isEqualTo(before);
    }

    @Test
    void ordinaryExternalWorkerWithAnIdlePublicShellSessionCannotRetire() {
        jdbc.update("UPDATE ma_session SET tool_profile = ? WHERE session_id = 'user-session'", WorkspaceToolProfiles.SHELL);
        var before = durableState();
        assertThatThrownBy(() -> service.retire(request, this::terminated))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> assertThat(error.getStatusCode()).isEqualTo(409));
        assertThat(durableState()).isEqualTo(before);
    }

    @ParameterizedTest
    @ValueSource(strings = {WorkspaceToolProfiles.SHELL, WorkspaceToolProfiles.SHELL_V3, WorkspaceToolProfiles.SHELL_V4})
    void retiresHistoricalExtensionWorkerWhilePreservingItsIdleShellSession(String profile) {
        // The fence admits every public Shell revision, so each one must stay retirable.
        assertThat(WorkspaceToolProfiles.isPublicShell(profile)).isTrue();
        seedHistoricalExtensionOriginal();
        jdbc.update("UPDATE ma_session SET tool_profile = ? WHERE session_id = 'user-session'", profile);

        var receipt = service.retire(request, this::terminated);

        assertThat(bindings.findById(original.getBindingId()).getState()).isEqualTo(RuntimeBindingRecord.State.RELEASED);
        assertThat(service.resume(request, receipt.proofDigest()).resumed()).isTrue();
        assertThat(jdbc.queryForMap("SELECT status, tool_profile FROM ma_session WHERE session_id = 'user-session'"))
                .containsEntry("status", "ACTIVE").containsEntry("tool_profile", profile);
    }

    @Test
    void historicalExtensionWorkerDoesNotAdmitAnMcpSessionForRetirement() {
        seedHistoricalExtensionOriginal();
        jdbc.update("UPDATE ma_session SET tool_profile = ? WHERE session_id = 'user-session'", WorkspaceToolProfiles.MCP);
        var before = durableState();

        assertBlocked(() -> service.retire(request, this::terminated));

        assertThat(durableState()).isEqualTo(before);
        assertThat(service.inspect(request)).isNull();
    }

    private void seedHistoricalExtensionOriginal() {
        jdbc.update("UPDATE ma_runtime_binding SET binding_state = 'RELEASED' WHERE binding_id = ?", original.getBindingId());
        String digest = ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST;
        var historical = new RuntimeProvisionRequest(new RuntimeScope("tenant", "workspace", "1", "/var/lib/managed-workspace",
                digest, "workspace"), null, "external-workspace", "workspace");
        original = bindings.findOrCreate(historical);
        original = bindings.claimOperation(original.getBindingId(), "historical", Duration.ofMinutes(1));
        String provisionRequestId = original.getProvisionSeed().getProvisionRequestId();
        var handle = new RuntimeResourceHandle("external-workspace", 1, Map.of(
                "providerId", "provider", "provisionRequestId", provisionRequestId, "identity", "a".repeat(64),
                "provider", Map.of("requestId", provisionRequestId),
                "managedExtensions", Map.of("enabled", true, "mode", "developer-process-group",
                        "cacheDirectory", "/var/cache/extensions")));
        original = bindings.compareAndSet(original, original.withResourceHandle(handle, Instant.now())
                .withState(RuntimeBindingRecord.State.RECOVERY_BLOCKED, null, Instant.now()));
        original = bindings.releaseOperation(original.getBindingId(), "historical", original.getOperationGeneration());
        request = requestForOriginal();
    }

    @ParameterizedTest
    @EnumSource(value = RuntimeBindingRecord.State.class, names = {"RECOVERY_BLOCKED", "LOST"})
    void preservesActiveSessionsAndMakesRetirementReplayIndependentOfNextGeneration(RuntimeBindingRecord.State state) {
        if (state == RuntimeBindingRecord.State.LOST) {
            makeLost();
        }
        var first = service.retire(request, this::terminated);
        assertThat(first.resumed()).isFalse();
        assertThat(first.state()).isEqualTo("RELEASED");
        assertThat(jdbc.queryForList("SELECT status FROM ma_session ORDER BY session_id", String.class))
                .containsExactly("ACTIVE", "ACTIVE", "ACTIVE");
        assertThat(jdbc.queryForObject("SELECT state FROM ma_workspace", String.class)).isEqualTo("DRAINING");
        assertThat(service.retire(request, ignored -> { throw new AssertionError("No repeated provider observation"); })).isEqualTo(first);
        assertBlocked(() -> service.inspect(requestAtVersion(request.expectedVersion() + 1)));
        var resumed = service.resume(request, first.proofDigest());
        assertThat(resumed.resumed()).isTrue();
        var next = bindings.findOrCreate(placement);
        assertThat(next.getGeneration()).isEqualTo(original.getGeneration() + 1);
        assertThat(service.retire(request, ignored -> { throw new AssertionError("Do not retire the replacement"); })).isEqualTo(resumed);
        assertThat(service.resume(request, first.proofDigest())).isEqualTo(resumed);
        assertThat(bindings.findActive(placement).getBindingId()).isEqualTo(next.getBindingId());
    }

    @ParameterizedTest
    @EnumSource(value = RuntimeBindingRecord.State.class, names = {"READY", "LOST"})
    void terminalWorkerWithSettledToolReleasedSessionAndExactHolderRetiresOnce(RuntimeBindingRecord.State state) {
        var observations = new AtomicInteger();
        makeReady();
        var runtime = claimExactHolder(runtimeSession(RuntimeSessionRecord.State.READY));
        settleTool(runtime);
        if (state == RuntimeBindingRecord.State.LOST) {
            makeLost();
            assertThat(original.getResourceHandle().getVersion()).isEqualTo(1);
            assertThat(original.getAttestationGeneration()).isEqualTo(1);
            assertThat(original.getLossEvidence()).isNull();
            assertThat(original.getStopEvidence()).isNull();
            assertThatThrownBy(() -> original.requireSafeReplacement(original.withState(
                    RuntimeBindingRecord.State.RELEASED, original.getLease(), Instant.now())))
                    .isInstanceOf(IllegalArgumentException.class)
                    .hasMessage("Lost binding requires atomic recovery");
        }
        var owner = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        assertThat(owner.get("holder_id")).isNotNull();
        assertThat(owner.get("binding_id")).isEqualTo(original.getBindingId());
        assertThat(owner.get("runtime_generation")).isEqualTo(original.getGeneration());

        var first = service.retire(request, identity -> {
            observations.incrementAndGet();
            return terminated(identity);
        });

        assertThat(first.state()).isEqualTo("RELEASED");
        assertThat(first.resumed()).isFalse();
        assertThat(bindings.findById(original.getBindingId()).getState())
                .isEqualTo(RuntimeBindingRecord.State.RELEASED);
        assertThat(jdbc.queryForMap("SELECT holder_id, binding_id, runtime_generation, runtime_session_id"
                + " FROM ma_storage_owner").values()).containsOnlyNulls();
        assertThat(jdbc.queryForMap("SELECT tenant_id, storage_id, physical_id, mount_root, mount_revision"
                + " FROM ma_storage_owner")).isEqualTo(Map.of(
                        "tenant_id", owner.get("tenant_id"),
                        "storage_id", owner.get("storage_id"),
                        "physical_id", owner.get("physical_id"),
                        "mount_root", owner.get("mount_root"),
                        "mount_revision", owner.get("mount_revision")));
        assertThat(executions.findByIdempotencyKey("tool-key").getState())
                .isEqualTo(ToolExecutionRecord.State.SETTLED);
        assertThat(sessions.findById(placement.getScope(), runtime.getRuntimeSessionId()).getState())
                .isEqualTo(RuntimeSessionRecord.State.RELEASED);
        assertThat(jdbc.queryForList("SELECT status FROM ma_session ORDER BY session_id", String.class))
                .containsExactly("ACTIVE", "ACTIVE", "ACTIVE");

        assertThat(service.retire(request, identity -> {
            throw new AssertionError("A committed retirement must not observe the platform again");
        })).isEqualTo(first);
        assertThat(observations).hasValue(1);
        var resumed = service.resume(request, first.proofDigest());
        assertThat(resumed.resumed()).isTrue();
        var next = bindings.findOrCreate(placement);
        assertThat(next.getGeneration()).isEqualTo(original.getGeneration() + 1);
        assertThat(next.getBindingId()).isNotEqualTo(original.getBindingId());
        assertThat(bindings.findActive(placement).getBindingId()).isEqualTo(next.getBindingId());
        assertThat(service.retire(request, identity -> {
            throw new AssertionError("The old retirement must not retire its replacement");
        })).isEqualTo(resumed);
        assertThat(observations).hasValue(1);
    }

    @ParameterizedTest
    @EnumSource(value = RuntimeBindingRecord.State.class, names = {"READY", "LOST"})
    void nonterminalToolPreventsEveryRetirementWrite(RuntimeBindingRecord.State state) {
        makeReady();
        var runtime = claimExactHolder(runtimeSession(RuntimeSessionRecord.State.READY));
        var prepared = executions.findOrCreate(preparedTool(runtime));
        if (state == RuntimeBindingRecord.State.LOST) {
            makeLost();
        }
        var before = durableState();
        var observations = new AtomicInteger();

        assertThatThrownBy(() -> service.retire(request, identity -> {
            observations.incrementAndGet();
            return terminated(identity);
        })).isInstanceOf(RuntimeBrokerException.class)
                .hasFieldOrPropertyWithValue("statusCode", 409)
                .hasFieldOrPropertyWithValue("code", "external_workspace_retirement_blocked");

        assertThat(durableState()).isEqualTo(before);
        assertThat(executions.findByIdempotencyKey(prepared.getIdempotencyKey()).getState())
                .isEqualTo(ToolExecutionRecord.State.PREPARED);
        assertThat(service.inspect(request)).isNull();
        assertThat(observations).hasValue(1);
    }

    @ParameterizedTest
    @EnumSource(value = RuntimeBindingRecord.State.class, names = {"READY", "LOST"})
    void nonterminalRuntimeSessionPreventsEveryRetirementWrite(RuntimeBindingRecord.State state) {
        makeReady();
        claimExactHolder(runtimeSession(RuntimeSessionRecord.State.READY));
        var active = sessions.findOrCreate(new RuntimeSessionRecord(new RuntimeSession(
                "empty-probe", "active-runtime-child", "bootstrap", placement.getScope()),
                original.getBindingId(), original.getGeneration(),
                RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        active = sessions.compareAndSet(active, active.withState(
                RuntimeSessionRecord.State.READY, Instant.now()));
        var activeId = active.getRuntimeSessionId();
        if (state == RuntimeBindingRecord.State.LOST) {
            makeLost();
        }
        var before = durableState();

        assertThatThrownBy(() -> service.retire(request, this::terminated))
                .isInstanceOf(RuntimeBrokerException.class)
                .hasFieldOrPropertyWithValue("statusCode", 409)
                .hasFieldOrPropertyWithValue("code", "external_workspace_retirement_blocked");

        assertThat(durableState()).isEqualTo(before);
        assertThat(sessions.findById(placement.getScope(), activeId).getState())
                .isEqualTo(RuntimeSessionRecord.State.READY);
        assertThat(service.inspect(request)).isNull();
    }

    @ParameterizedTest
    @EnumSource(value = RuntimeBindingRecord.State.class, names = {"READY", "LOST"})
    void holderForACompetingBindingIsNeitherClearedNorRetired(RuntimeBindingRecord.State state) {
        makeReady();
        claimExactHolder(runtimeSession(RuntimeSessionRecord.State.READY));
        jdbc.update("UPDATE ma_storage_owner SET binding_id = ?, runtime_generation = ?",
                "competing-binding", original.getGeneration());
        if (state == RuntimeBindingRecord.State.LOST) {
            makeLost();
        }
        var before = durableState();

        assertThatThrownBy(() -> service.retire(request, this::terminated))
                .isInstanceOf(RuntimeBrokerException.class)
                .hasFieldOrPropertyWithValue("statusCode", 409)
                .hasFieldOrPropertyWithValue("code", "external_workspace_retirement_blocked");

        assertThat(durableState()).isEqualTo(before);
        assertThat(service.inspect(request)).isNull();
    }

    @ParameterizedTest
    @EnumSource(value = RuntimeBindingRecord.State.class, names = {"READY", "LOST"})
    void maintenanceHolderPreventsEveryRetirementWrite(RuntimeBindingRecord.State state) {
        makeReady();
        claimExactHolder(runtimeSession(RuntimeSessionRecord.State.READY));
        jdbc.update("UPDATE ma_storage_owner SET maintenance_id = ?, maintenance_generation = ?",
                "a".repeat(32), 1);
        if (state == RuntimeBindingRecord.State.LOST) {
            makeLost();
        }
        var before = durableState();

        assertBlocked(() -> service.retire(request, this::terminated));

        assertThat(durableState()).isEqualTo(before);
        assertThat(service.inspect(request)).isNull();
    }

    @ParameterizedTest
    @CsvSource({
        "Running,sandbox-original,audit-original,0," + VALID_EVIDENCE,
        "Terminated,sandbox original,audit-original,0," + VALID_EVIDENCE,
        "Terminated,sandbox-original,audit original,0," + VALID_EVIDENCE,
        "Terminated,sandbox-original,audit-original,0,not-a-digest",
        "Terminated,sandbox-original,audit-original,-180," + VALID_EVIDENCE,
        "Terminated,sandbox-original,audit-original,120," + VALID_EVIDENCE
    })
    void lostWithInvalidTerminationProofCannotRetire(String state, String sandboxId, String auditId,
            long offsetSeconds, String evidenceSha256) {
        makeReady();
        makeLost();
        var before = durableState();

        assertThatThrownBy(() -> service.retire(request, identity ->
                new ExternalWorkspaceRetirementService.TerminationProof(identity, sandboxId, state,
                        Instant.now().plusSeconds(offsetSeconds), auditId, evidenceSha256)))
                .isInstanceOf(RuntimeBrokerException.class)
                .hasFieldOrPropertyWithValue("statusCode", 409)
                .hasFieldOrPropertyWithValue("code", "external_workspace_retirement_blocked");

        assertThat(durableState()).isEqualTo(before);
        assertThat(service.inspect(request)).isNull();
    }

    @Test
    void lostRetirementPrimitiveRejectsDurableStorage() {
        makeReady();
        makeLost();
        jdbc.update("UPDATE ma_storage SET storage_kind = 'EXTERNAL'");
        var before = durableState();
        var transaction = new org.springframework.transaction.support.TransactionTemplate(
                new DataSourceTransactionManager(jdbc.getDataSource()));

        assertThatThrownBy(() -> transaction.execute(status -> jdbc.execute(
                (org.springframework.jdbc.core.ConnectionCallback<RuntimeBindingRecord>) connection ->
                        bindings.retireUnacquiredExternal(connection, original))))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("Lost external retirement requires ephemeral storage");

        assertThat(durableState()).isEqualTo(before);
        assertThat(service.inspect(request)).isNull();
    }

    private void makeLost() {
        moveOriginalTo(RuntimeBindingRecord.State.LOST);
    }

    private void moveOriginalTo(RuntimeBindingRecord.State state) {
        original = bindings.claimOperation(original.getBindingId(), "transition", Duration.ofMinutes(1));
        original = bindings.compareAndSet(original, original.withState(state, original.getLease(), Instant.now()));
        original = bindings.releaseOperation(original.getBindingId(), "transition", original.getOperationGeneration());
        request = requestForOriginal();
    }

    private void makeReady() {
        assertThat(original.getState()).isEqualTo(RuntimeBindingRecord.State.RECOVERY_BLOCKED);
        original = bindings.claimOperation(original.getBindingId(), "attest", Duration.ofMinutes(1));
        var seed = original.getProvisionSeed();
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:19219"),
                seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        original = bindings.compareAndSet(original, original.withAttestation(
                lease, original.getResourceHandle(), Instant.now(), Instant.now()));
        original = bindings.releaseOperation(
                original.getBindingId(), "attest", original.getOperationGeneration());
        assertThat(original.getState()).isEqualTo(RuntimeBindingRecord.State.READY);
        assertThat(original.getAttestationGeneration()).isPositive();
        assertThat(original.getLease()).isNotNull();
        request = requestForOriginal();
    }

    private RuntimeSessionRecord runtimeSession(RuntimeSessionRecord.State state) {
        var created = sessions.findOrCreate(new RuntimeSessionRecord(new RuntimeSession(
                "user-session", "runtime-child", "bootstrap", placement.getScope()),
                original.getBindingId(), original.getGeneration(),
                RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        return sessions.compareAndSet(created, created.withState(state, Instant.now()));
    }

    private RuntimeSessionRecord claimExactHolder(RuntimeSessionRecord ready) {
        var context = new ContextBinding("tenant", "workspace", 1, "workspace", ".",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        ownership.claim(context, ready, original, bindings);
        ownership.release(context, ready, original, bindings);
        return sessions.compareAndSet(ready, ready.withState(
                RuntimeSessionRecord.State.RELEASED, Instant.now()));
    }

    private ToolExecutionRecord preparedTool(RuntimeSessionRecord runtime) {
        return ToolExecutionRecord.prepared(
                "tool-execution", "tool-key", original.getBindingId(), original.getGeneration(),
                "user-session", runtime.getRuntimeSessionId(), "turn", "tool-call", "digest",
                Map.of("sessionId", runtime.getRuntimeSessionId(), "promptId", "turn",
                        "callId", "tool-call", "argsDigest", "digest"));
    }

    private void settleTool(RuntimeSessionRecord runtime) {
        var prepared = executions.findOrCreate(preparedTool(runtime));
        var claimed = executions.claimDispatch(prepared.getExecutionCallId(), "dispatcher", Duration.ofMinutes(1));
        assertThat(claimed).isNotNull();
        assertThat(executions.compareAndSet(claimed, claimed.withResult(
                Map.of("executionStatus", "success"), 1, Instant.now()),
                "dispatcher", claimed.getDispatchGeneration()).getState())
                .isEqualTo(ToolExecutionRecord.State.SETTLED);
    }

    private static void assertBlocked(ThrowingCallable action) {
        assertThatThrownBy(action).isInstanceOf(RuntimeBrokerException.class)
                .hasFieldOrPropertyWithValue("statusCode", 409)
                .hasFieldOrPropertyWithValue("code", "external_workspace_retirement_blocked");
    }

    private ExternalWorkspaceRetirementService.Request requestAtVersion(long version) {
        return new ExternalWorkspaceRetirementService.Request(request.tenantId(), request.ownerUserId(),
                request.workspaceId(), request.workspaceGeneration(), request.bindingId(), request.runtimeGeneration(),
                version, request.retirementId());
    }

    private ExternalWorkspaceRetirementService.Request requestForOriginal() {
        return new ExternalWorkspaceRetirementService.Request(
                "tenant", "owner", "workspace", 1, original.getBindingId(),
                original.getGeneration(), original.getVersion(), request.retirementId());
    }

    private List<Map<String, Object>> workspaceSessions() {
        return WorkspaceOperations.rows(jdbc, "SELECT session_id, status, tool_profile FROM ma_session ORDER BY session_id");
    }

    private Map<String, List<Map<String, Object>>> durableState() {
        var result = new LinkedHashMap<String, List<Map<String, Object>>>();
        for (String table : List.of("ma_workspace", "ma_runtime_binding", "ma_runtime_slot",
                "ma_runtime_session", "ma_tool_execution", "ma_storage_owner", "ma_operation")) {
            String order = switch (table) {
                case "ma_workspace" -> "workspace_id";
                case "ma_runtime_binding", "ma_runtime_session", "ma_storage_owner" -> "binding_id";
                case "ma_runtime_slot" -> "request_id";
                case "ma_tool_execution" -> "execution_call_id";
                case "ma_operation" -> "operation_ref";
                default -> throw new IllegalArgumentException(table);
            };
            result.put(table, WorkspaceOperations.rows(jdbc, "SELECT * FROM " + table + " ORDER BY " + order));
        }
        return result;
    }

    @Test
    void terminalFailedOperationWithBlockedDeliveryDoesNotFenceRetirement() {
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind,"
                + " tenant_id, session_id, target_kind, target_id, request_digest, request_json, state, phase, delivery_state,"
                + " gmt_create, gmt_modified) VALUES (?, 'SESSION', ?, ?, 'SUBMIT_INPUT', ?, 'user-session', 'SESSION', ?,"
                + " 'digest', '{}', 'FAILED', 'FAILED', 'BLOCKED', 1, 1)",
                "turn-op-ref", "user-session", "turn-op",
                "tenant", "c".repeat(64));

        var receipt = service.retire(request, this::terminated);

        assertThat(receipt.state()).isEqualTo("RELEASED");
        assertThat(receipt.resumed()).isFalse();
        assertThat(bindings.findById(original.getBindingId()).getState())
                .isEqualTo(RuntimeBindingRecord.State.RELEASED);
        assertThat(service.resume(request, receipt.proofDigest()).resumed()).isTrue();
        var replacement = bindings.findOrCreate(placement);
        assertThat(replacement.getGeneration()).isEqualTo(original.getGeneration() + 1);
        assertThat(replacement.getBindingId()).isNotEqualTo(original.getBindingId());
        assertThat(bindings.findActive(placement).getBindingId()).isEqualTo(replacement.getBindingId());
    }

    @Test
    void unknownTurnInAnyMemberPreventsAllRetirementWrites() {
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest, status,"
                + " gmt_create, gmt_modified) VALUES ('tenant','user-session','unknown','prompt','{}','digest','RECOVERY_BLOCKED',1,1)");
        assertThatThrownBy(() -> service.retire(request, this::terminated)).isInstanceOf(RuntimeBrokerException.class)
                .hasFieldOrPropertyWithValue("statusCode", 409)
                .hasFieldOrPropertyWithValue("code", "external_workspace_retirement_blocked");
        assertThat(bindings.findById(original.getBindingId()).getVersion()).isEqualTo(original.getVersion());
        assertThat(bindings.findActive(placement).getBindingId()).isEqualTo(original.getBindingId());
        assertThat(jdbc.queryForObject("SELECT state FROM ma_workspace", String.class)).isEqualTo("ACTIVE");
        assertThat(service.inspect(request)).isNull();
    }

    @Test
    void slotActiveBindingMovedBetweenReadAndLockAnswersBlocked() {
        makeReady();
        // Move only the active slot: the pre-transaction binding snapshot and
        // expected version remain valid, so the transaction lock must catch
        // the generation swap itself.
        jdbc.update("UPDATE ma_runtime_slot SET active_binding_id = ? WHERE active_binding_id = ?",
                "replacement", original.getBindingId());

        assertThatThrownBy(() -> service.retire(request, this::terminated))
                .isInstanceOf(RuntimeBrokerException.class)
                .hasFieldOrPropertyWithValue("statusCode", 409)
                .hasFieldOrPropertyWithValue("code", "external_workspace_retirement_blocked");
        assertThat(service.inspect(request)).isNull();
        assertThat(jdbc.queryForObject("SELECT state FROM ma_workspace", String.class)).isEqualTo("ACTIVE");
    }

    @Test
    void activeTurnJournalAnswersBlockedNotTheJournalStoreCode() {
        makeReady();
        // An unsettled journal entry makes requireIdleJournal refuse with its
        // own code; retirement must answer its documented refusal instead.
        jdbc.update("INSERT INTO ma_session_head (tenant_id, session_id, harness_session_id, head_kind,"
                + " state, writer_generation,"
                + " journal_revision, committed_sequence, activation_epoch,"
                + " compacted_through_revision, gmt_create, gmt_modified)"
                + " VALUES ('tenant', 'user-session', 'user-session', 'MANAGED_SESSION', 'ACTIVE', 1, 1, 1, 0,"
                + " 0, 0, 0)");
        byte[] journalBytes = "{\"managedSession\":{\"kind\":\"input.accepted\",\"payload\":{\"turnId\":\"active-turn\",\"source\":\"user\"}}}"
                .getBytes(StandardCharsets.UTF_8);
        jdbc.update("INSERT INTO ma_session_journal_tx (tenant_id, workspace_id, session_id, journal_revision,"
                + " command_ref, transaction_id, operation, command_id,"
                + " content_digest, first_sequence, last_sequence, event_count, writer_generation,"
                + " writer_id, writer_token_hash, activation_epoch, record_encoding, record_bytes,"
                + " byte_length, record_digest, gmt_create) VALUES ('tenant', 'workspace', 'user-session', 1,"
                + " ?, 'tx', 'op', 'command', ?, 1, 1, 1, 1, 'writer', ?, 1, 'jsonl', ?, ?, ?, 1)",
                "6".repeat(64).getBytes(StandardCharsets.UTF_8), "7".repeat(64), "0".repeat(64),
                journalBytes, journalBytes.length, "8".repeat(64));

        assertThatThrownBy(() -> service.retire(request, this::terminated))
                .isInstanceOf(RuntimeBrokerException.class)
                .hasFieldOrPropertyWithValue("statusCode", 409)
                .hasFieldOrPropertyWithValue("code", "external_workspace_retirement_blocked");
        assertThat(service.inspect(request)).isNull();
        assertThat(jdbc.queryForObject("SELECT state FROM ma_workspace", String.class)).isEqualTo("ACTIVE");
    }

    // R18-83: a session that ever projected a tool result or reclaimed a
    // capture keeps a permanent-success operation row. Those rows are not
    // live work, so they must not fence retirement forever.
    @ParameterizedTest
    @ValueSource(strings = {"READY", "SUCCEEDED", "RETURNED", "SUPPRESSED", "REMOVED"})
    void permanentSuccessOperationDoesNotFenceRetirement(String state) {
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind,"
                + " tenant_id, session_id, target_kind, target_id, request_digest, request_json, state, phase, delivery_state,"
                + " gmt_create, gmt_modified) VALUES (?, 'SESSION', ?, ?, 'TOOL_RESULT_PROJECTION', ?, 'user-session', 'SESSION', ?,"
                + " 'digest', '{}', ?, ?, 'DONE', 1, 1)",
                state + "-op-ref", "user-session",
                state + "-op",
                "tenant", "c".repeat(64), state, state);

        var receipt = service.retire(request, this::terminated);

        assertThat(receipt.state()).isEqualTo("RELEASED");
        assertThat(bindings.findById(original.getBindingId()).getState())
                .isEqualTo(RuntimeBindingRecord.State.RELEASED);
    }

    // R5-3: a channel-messaged Session keeps its route admission row forever.
    // `admitted` is CHANNEL_INGRESS's permanent outcome — the receipt and the
    // session input are written with it — so it must not fence retirement.
    @Test
    void admittedChannelIngressDoesNotFenceRetirement() {
        insertChannelIngress("admitted", "ADMITTED");

        var receipt = service.retire(request, this::terminated);

        assertThat(receipt.state()).isEqualTo("RELEASED");
        assertThat(bindings.findById(original.getBindingId()).getState())
                .isEqualTo(RuntimeBindingRecord.State.RELEASED);
    }

    // The other half of that fence: a `staged` route is an event the relay may
    // still admit into this Session, so it is not terminal and still blocks.
    @Test
    void stagedChannelIngressStillFencesRetirement() {
        insertChannelIngress("staged", "STAGING");

        assertThatThrownBy(() -> service.retire(request, this::terminated))
                .isInstanceOf(RuntimeBrokerException.class)
                .hasFieldOrPropertyWithValue("statusCode", 409)
                .hasFieldOrPropertyWithValue("code", "external_workspace_retirement_blocked");
    }

    private void insertChannelIngress(String state, String phase) {
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind,"
                + " tenant_id, session_id, target_kind, target_id, request_digest, request_json, state, phase, delivery_state,"
                + " gmt_create, gmt_modified) VALUES (?, 'CHANNEL', ?, ?, 'CHANNEL_INGRESS', ?, 'user-session', 'SESSION', ?,"
                + " 'digest', '{}', ?, ?, 'DONE', 1, 1)",
                "channel-" + state + "-ref", "channel", "channel-" + state,
                "tenant", "user-session", state, phase);
    }

    @Test
    void aPendingOperationStillFencesRetirement() {
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind,"
                + " tenant_id, session_id, target_kind, target_id, request_digest, request_json, state, phase, delivery_state,"
                + " gmt_create, gmt_modified) VALUES (?, 'SESSION', ?, ?, 'SUBMIT_INPUT', ?, 'user-session', 'SESSION', ?,"
                + " 'digest', '{}', 'PENDING', 'PENDING', 'PENDING', 1, 1)",
                "pending-op-ref", "user-session", "pending-op",
                "tenant", "f".repeat(64));

        assertThatThrownBy(() -> service.retire(request, this::terminated))
                .isInstanceOf(RuntimeBrokerException.class)
                .hasFieldOrPropertyWithValue("code", "external_workspace_retirement_blocked");
    }

    @Test
    void settledDrainHeadWithSupersededOperationAndDecidedApprovalRetires() {
        // Closing a session settles its head to DRAINING and keeps the named
        // operation; a later rename supersedes that operation and the parked
        // approval was decided. None of that is live work: the operation fence
        // proves the named operation terminal, so the head shape must not
        // fence retirement of the lost Worker.
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind,"
                + " tenant_id, session_id, target_kind, target_id, request_digest, request_json, state, phase, delivery_state,"
                + " gmt_create, gmt_modified) VALUES (?, 'SESSION', ?, ?, 'RENAME', ?, 'user-session', 'SESSION', ?,"
                + " 'digest', '{}', 'SUPERSEDED', 'COMPLETED', 'BLOCKED', 1, 1)",
                "settled-drain-op-ref", "user-session", "settled-drain-op",
                "tenant", "f".repeat(64));
        jdbc.update("INSERT INTO ma_session_head (tenant_id, session_id, harness_session_id,"
                + " head_kind, phase, operation_id, gmt_create, gmt_modified)"
                + " VALUES ('tenant', 'user-session', 'user-session', 'HARNESS', 'DRAINING', 'settled-drain-op', 1, 1)");
        jdbc.update("INSERT INTO ma_session_record (tenant_id, session_id,"
                + " domain, record_id, revision, gmt_create, record_kind, state, action_id, action_version, options_json)"
                + " VALUES ('tenant', 'user-session', 'action', 'action', 1, 1, 'ACTION', 'decided', 'action', 1, '{}')");

        var receipt = service.retire(request, this::terminated);

        assertThat(receipt.state()).isEqualTo("RELEASED");
        assertThat(receipt.resumed()).isFalse();
        assertThat(bindings.findById(original.getBindingId()).getState())
                .isEqualTo(RuntimeBindingRecord.State.RELEASED);
    }

    // R3-1: the child relay settles its own operation kinds in lowercase
    // done/orphaned/unknown (JdbcChildResultRelayStore.classify). Those rows
    // are the finished record of a child run, never live work, so they must
    // not fence retirement of the Workspace forever.
    @ParameterizedTest
    @ValueSource(strings = {"CHILD_SESSION_START:done", "CHILD_SESSION_START:orphaned",
        "CHILD_SESSION_START:unknown", "CHILD_SESSION_CLOSE:done"})
    void settledChildRelayOperationDoesNotFenceRetirement(String kindAndState) {
        String[] parts = kindAndState.split(":");
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind,"
                + " tenant_id, session_id, target_kind, target_id, request_digest, request_json, state, phase, delivery_state,"
                + " gmt_create, gmt_modified) VALUES (?, 'SESSION', ?, ?, ?, ?, 'user-session', 'SESSION', ?,"
                + " 'digest', '{}', ?, 'PENDING', 'PENDING', 1, 1)",
                "child-op-ref", "user-session", "child-op", parts[0],
                "tenant", "c".repeat(64), parts[1]);

        var receipt = service.retire(request, this::terminated);

        assertThat(receipt.state()).isEqualTo("RELEASED");
        assertThat(bindings.findById(original.getBindingId()).getState())
                .isEqualTo(RuntimeBindingRecord.State.RELEASED);
    }

    // The exemption is scoped to the child relay's settled tokens: every live
    // child-relay state keeps fencing retirement.
    @ParameterizedTest
    @ValueSource(strings = {"creating", "binding", "watching", "delivering", "close_debt"})
    void liveChildRelayOperationStillFencesRetirement(String state) {
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind,"
                + " tenant_id, session_id, target_kind, target_id, request_digest, request_json, state, phase, delivery_state,"
                + " gmt_create, gmt_modified) VALUES (?, 'SESSION', ?, ?, 'CHILD_SESSION_CLOSE', ?, 'user-session', 'SESSION', ?,"
                + " 'digest', '{}', ?, 'PENDING', 'PENDING', 1, 1)",
                "child-op-ref", "user-session", "child-op",
                "tenant", "c".repeat(64), state);

        assertThatThrownBy(() -> service.retire(request, this::terminated))
                .isInstanceOf(RuntimeBrokerException.class)
                .hasFieldOrPropertyWithValue("code", "external_workspace_retirement_blocked");
    }

    @Test
    void anOpenDelegationFencesRetirementUntilItEnds() {
        JdbcSessionDelegationStore.recordTarget(jdbc, "tenant", new DelegationOrigin("user-session", "run-1",
                Set.of()), "actor", "target", "turn");
        jdbc.update("UPDATE ma_operation SET available_at = 0 WHERE session_id = 'user-session'");
        assertThatThrownBy(() -> service.retire(request, this::terminated))
                .isInstanceOf(RuntimeBrokerException.class)
                .hasFieldOrPropertyWithValue("code", "external_workspace_retirement_blocked");

        var delegations = new JdbcSessionDelegationStore(jdbc);
        delegations.finish(delegations.claim("tenant", "user-session", "run-1", "relay", 1_000), "relay", "done");
        delegations.recordWithoutTarget("tenant", "user-session", "run-2", "stop_requested", null);
        assertThat(service.retire(request, this::terminated).state()).isEqualTo("RELEASED");
    }

    // R4-1: deleting a member Session leaves ma_session.status='DELETED', a head
    // with state='DELETED' and a compaction point at its journal revision. That
    // head is reclaimed — no journal revision can be pending — so it must not
    // fence retirement of the Workspace forever.
    @Test
    void deletedMemberWithFullyReclaimedHeadRetires() {
        reclaimDeletedHead(5);

        var receipt = service.retire(request, this::terminated);

        assertThat(receipt.state()).isEqualTo("RELEASED");
        assertThat(receipt.resumed()).isFalse();
        assertThat(bindings.findById(original.getBindingId()).getState())
                .isEqualTo(RuntimeBindingRecord.State.RELEASED);
        assertThat(jdbc.queryForObject("SELECT state FROM ma_workspace", String.class))
                .isEqualTo("DRAINING");
    }

    // The narrowing is exactly "no pending revision can exist": a deleted head
    // whose compaction point is still behind its journal revision keeps the 409.
    @Test
    void deletedHeadShortOfItsJournalRevisionStillFencesRetirement() {
        reclaimDeletedHead(3);

        assertThatThrownBy(() -> service.retire(request, this::terminated))
                .isInstanceOf(RuntimeBrokerException.class)
                .hasFieldOrPropertyWithValue("statusCode", 409)
                .hasFieldOrPropertyWithValue("code", "external_workspace_retirement_blocked");
        assertThat(service.inspect(request)).isNull();
        assertThat(bindings.findById(original.getBindingId()).getVersion())
                .isEqualTo(original.getVersion());
        assertThat(jdbc.queryForObject("SELECT state FROM ma_workspace", String.class))
                .isEqualTo("ACTIVE");
    }

    // The orphan-head fence: a head that still owns a Workspace member but has
    // no `ma_session` row of its own can never be observed as idle, because
    // nothing would remove it afterwards. The deleted-head narrowing above must
    // not swallow it.
    @Test
    void orphanManagedSessionHeadFencesRetirement() {
        jdbc.update("INSERT INTO ma_session_head (tenant_id, workspace_id, session_id,"
                + " harness_session_id, head_kind, state, phase, writer_generation, journal_revision,"
                + " committed_sequence, activation_epoch, compacted_through_revision, gmt_create, gmt_modified)"
                + " VALUES ('tenant', 'workspace', 'orphan-head', 'orphan-head', 'MANAGED_SESSION', 'DELETED',"
                + " 'DRAINING', 1, 1, 1, 1, 1, 1, 1)");

        assertThatThrownBy(() -> service.retire(request, this::terminated))
                .isInstanceOf(RuntimeBrokerException.class)
                .hasFieldOrPropertyWithValue("statusCode", 409)
                .hasFieldOrPropertyWithValue("code", "external_workspace_retirement_blocked");
        assertThat(bindings.findById(original.getBindingId()).getVersion())
                .isEqualTo(original.getVersion());
        assertThat(jdbc.queryForObject("SELECT state FROM ma_workspace", String.class))
                .isEqualTo("ACTIVE");
    }

    private void reclaimDeletedHead(long compactedThroughRevision) {
        jdbc.update("UPDATE ma_session SET status = 'DELETED' WHERE tenant_id = ? AND session_id = ?",
                "tenant", "user-session");
        jdbc.update("INSERT INTO ma_session_head (tenant_id, workspace_id, session_id,"
                + " harness_session_id, head_kind, state, phase, writer_generation, journal_revision,"
                + " committed_sequence, activation_epoch, compacted_through_revision, gmt_create, gmt_modified)"
                + " VALUES ('tenant', 'workspace', 'user-session', 'user-session', 'MANAGED_SESSION', 'DELETED',"
                + " 'DRAINING', 1, 5, 5, 1, ?, 1, 1)",
                compactedThroughRevision);
    }
}
