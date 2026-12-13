package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.SessionPrincipal;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceLifecycleStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicLong;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/**
 * A resumed admission re-pins the failed operation's lifecycle protocol
 * (review round 9 re-review, R9-3): the Session parked in the pending
 * status by a terminal fail no longer passes the ACTIVE gate the service's
 * protocol choice reads, so without the pin a failed v1 close resumes as
 * protocol 0 and the parked v1 fence row is never rebound.
 */
class SessionLifecycleServiceResumeTest {
    private JdbcWorkspaceLifecycleStore lifecycle;
    private static final String TENANT = "lifecycle-resume";
    private final AtomicLong now = new AtomicLong(1_000);
    private JdbcTemplate jdbc;
    private JdbcDataSource dataSource;

    @Test
    void aFailedV1CloseResumesUnderProtocol1ThroughTheService() {
        ManagedAgentStore store = workspaceStore();
        var transactions = new TransactionTemplate(
                new DataSourceTransactionManager(dataSource));
        String sessionId = transactions.execute(ignored ->
                store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId(TENANT)
                        .actorId("owner")
                        .idempotencyKey("create")
                        .requestDigest("digest")
                        .agentId("qwen-code")
                        .selection(new WorkspaceSelection("workspace", "."))
                        .build()).sessionId());
        // D3: this witnesses the v1 resume pin, so the Session rides
        // external-files (ordinary files is v2 now).
        externalFiles(sessionId);
        // The first close runs v1 and fails terminally: the Session parks in
        // CLOSING and the fence row keeps the claim released.
        String firstOperation = store.beginWorkspaceLifecycle(TENANT,
                sessionId, OperationKind.CLOSE, "owner", "a".repeat(64),
                "close", "digest", true, 1).operation().operationId();
        OperationRecord claimed = store.claimOperation(TENANT, sessionId,
                firstOperation, "worker", Duration.ofSeconds(30))
                .orElseThrow();
        assertThat(store.failOperation(TENANT, sessionId, firstOperation,
                "worker", claimed.claimGeneration(),
                "session_lifecycle_delivery_failed")).isTrue();
        assertThat(store.requireSession(TENANT, sessionId).status())
                .isEqualTo("CLOSING");
        assertThat(jdbc.queryForObject("SELECT operation_id FROM"
                        + " ma_session_head", String.class))
                .isNull();

        ManagedAgentService sessions = mock(ManagedAgentService.class);
        when(sessions.lifecycleDigest(anyString(), anyString()))
                .thenReturn("digest");
        SessionLifecycleCoordinator coordinator =
                mock(SessionLifecycleCoordinator.class);
        when(coordinator.supportsWorkspaceLifecycle()).thenReturn(true);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.supportsWorkspaceClose()).thenReturn(true);
        SessionLifecycleService service = new SessionLifecycleService(store,
                sessions, new RequestDigests(), coordinator);
        service.setRuntimeWarmer(runtimeWarmer);

        var readmitted = service.admitPublic(TENANT, "owner", "close-2",
                sessionId, OperationKind.CLOSE);

        // The service's ACTIVE gate computed protocol 0 for the parked
        // Session; the store re-pins the failed close's protocol 1, and the
        // parked fence row rebinds to the new operation instead of a
        // duplicate v0 row being inserted.
        var operation = store.findOperation(TENANT, sessionId,
                readmitted.id()).orElseThrow();
        assertThat(operation.lifecycleProtocolVersion()).isEqualTo(1);
        assertThat(operation.sessionStatusBefore()).isEqualTo("ACTIVE");
        assertThat(jdbc.queryForObject("SELECT operation_id FROM"
                        + " ma_session_head", String.class))
                .isEqualTo(readmitted.id());
        assertThat(jdbc.queryForObject("SELECT phase FROM"
                        + " ma_session_head", String.class))
                .isEqualTo("LIFECYCLE_ONLY");
    }

    // A failed workspace DELETE parks the Session in DELETING, which the
    // workspace status gate refused before the resume branch could run
    // (review round 13, R13-2). The resume is recognized before the gate:
    // the failed delete's protocol is pinned, the open-operation barrier
    // still holds, and a second live lifecycle operation stays refused.
    @ParameterizedTest
    @ValueSource(strings = {"session_lifecycle_delivery_failed", "runtime_broker_provision_timeout"})
    void aFailedV1DeleteResumesThroughThePublicService(String failureCode) {
        ManagedAgentStore store = workspaceStore(true);
        var transactions = new TransactionTemplate(
                new DataSourceTransactionManager(dataSource));
        String sessionId = transactions.execute(ignored ->
                store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId(TENANT)
                        .actorId("owner")
                        .idempotencyKey("create")
                        .requestDigest("digest")
                        .agentId("qwen-code")
                        .selection(new WorkspaceSelection("workspace", "."))
                        .build()).sessionId());
        // D3: this witnesses the v1 resume pin, so the Session rides
        // external-files (ordinary files is v2 now).
        externalFiles(sessionId);
        ManagedAgentService sessions = mock(ManagedAgentService.class);
        when(sessions.lifecycleDigest(anyString(), anyString()))
                .thenReturn("digest");
        SessionLifecycleCoordinator coordinator =
                mock(SessionLifecycleCoordinator.class);
        when(coordinator.supportsWorkspaceLifecycle(any(SessionRecord.class))).thenReturn(true);
        SessionLifecycleService service = new SessionLifecycleService(store,
                sessions, new RequestDigests(), coordinator);

        var first = service.admitPublic(TENANT, "owner", "delete",
                sessionId, OperationKind.DELETE);
        var claimed = store.claimOperation(TENANT, sessionId, first.id(),
                "worker", Duration.ofSeconds(30)).orElseThrow();
        // A drain timeout happens after settle has saved the pre-prompt receipt.
        // A delivery failure can leave the earlier LIFECYCLE_ONLY fence instead.
        boolean draining = "runtime_broker_provision_timeout".equals(failureCode);
        JsonNode effects = draining ? lifecycle.recoverEffects(claimed) : null;
        if (draining) {
            assertThat(effects.path("neverInitialized").asBoolean()).isTrue();
        }
        assertThat(store.failOperation(TENANT, sessionId, first.id(),
                "worker", claimed.claimGeneration(), failureCode)).isTrue();
        assertThat(store.requireSession(TENANT, sessionId).status())
                .isEqualTo("DELETING");

        var replay = service.admitPublic(TENANT, "owner", "delete",
                sessionId, OperationKind.DELETE);
        assertThat(replay.id()).isEqualTo(first.id());
        assertThat(replay.replayed()).isTrue();
        assertThat(replay.status()).isEqualTo("failed");
        assertThat(replay.failureCode()).isEqualTo(failureCode);

        var readmitted = service.admitPublic(TENANT, "owner", "delete-2",
                sessionId, OperationKind.DELETE);
        assertThat(readmitted.id()).isNotEqualTo(first.id());
        assertThat(readmitted.replayed()).isFalse();

        // The service computed protocol 0 for the parked Session; the store
        // re-pins the failed delete's protocol 1, carries the failed one's
        // original pre-operation status, and rebinds the parked fence row.
        var operation = store.findOperation(TENANT, sessionId,
                readmitted.id()).orElseThrow();
        assertThat(operation.lifecycleProtocolVersion()).isEqualTo(1);
        assertThat(operation.sessionStatusBefore()).isEqualTo("ACTIVE");
        assertThat(jdbc.queryForObject("SELECT operation_id FROM"
                        + " ma_session_head", String.class))
                .isEqualTo(readmitted.id());
        assertThat(jdbc.queryForObject("SELECT phase FROM ma_session_head", String.class))
                .isEqualTo(draining ? "DRAINING" : "LIFECYCLE_ONLY");
        // The resumed delete is open, so a second live lifecycle operation
        // is still refused by the open-operation barrier.
        assertThatThrownBy(() -> service.admitPublic(TENANT, "owner",
                "delete-3", sessionId, OperationKind.DELETE))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode())
                                .isEqualTo("session_operation_active"));

        var resumed = store.claimOperation(TENANT, sessionId, readmitted.id(),
                "worker", Duration.ofSeconds(30)).orElseThrow();
        JsonNode recovered = lifecycle.recoverEffects(resumed);
        assertThat(recovered.path("neverInitialized").asBoolean()).isTrue();
        if (draining) {
            assertThat(recovered).isEqualTo(effects);
        }
        assertThat(store.completeOperation(TENANT, sessionId, readmitted.id(),
                "worker", resumed.claimGeneration(), true)).isTrue();
        assertThat(store.requireSession(TENANT, sessionId).status()).isEqualTo("DELETED");
    }

    // A settle that saved its effects moved the fence to DRAINING before
    // the terminal fail, and failOperation only releases a LIFECYCLE_ONLY
    // claim: the fence stayed bound to the dead operation, so the resumed
    // close was fenced out of its own recovery with
    // workspace_lifecycle_claim_fenced (review round 13, R13-1). The
    // re-admission rebinds the DRAINING fence and carries the validated
    // effects receipt, so the resumed close can finish.
    @Test
    void aFailedCloseWhoseEffectsReachedDrainingResumesAndFinishes() {
        ManagedAgentStore store = workspaceStore(true);
        var transactions = new TransactionTemplate(
                new DataSourceTransactionManager(dataSource));
        String sessionId = transactions.execute(ignored ->
                store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId(TENANT)
                        .actorId("owner")
                        .idempotencyKey("create")
                        .requestDigest("digest")
                        .agentId("qwen-code")
                        .selection(new WorkspaceSelection("workspace", "."))
                        .build()).sessionId());
        // D3: this witnesses the v1 resume pin, so the Session rides
        // external-files (ordinary files is v2 now).
        externalFiles(sessionId);
        // The first close runs v1, persists its effects receipt — the fence
        // moves to DRAINING — and only then fails terminally.
        String firstOperation = store.beginWorkspaceLifecycle(TENANT,
                sessionId, OperationKind.CLOSE, "owner", "a".repeat(64),
                "close", "digest", true, 1).operation().operationId();
        OperationRecord claimed = store.claimOperation(TENANT, sessionId,
                firstOperation, "worker", Duration.ofSeconds(30))
                .orElseThrow();
        JsonNode effects = lifecycle.recoverEffects(claimed);
        assertThat(effects.path("neverInitialized").asBoolean()).isTrue();
        assertThat(jdbc.queryForObject("SELECT phase FROM"
                        + " ma_session_head", String.class))
                .isEqualTo("DRAINING");
        assertThat(store.failOperation(TENANT, sessionId, firstOperation,
                "worker", claimed.claimGeneration(),
                "session_close_completion_unsettled")).isTrue();
        // The terminal write could not release the DRAINING fence: it still
        // names the dead operation.
        assertThat(jdbc.queryForObject("SELECT operation_id FROM"
                        + " ma_session_head", String.class))
                .isEqualTo(firstOperation);

        ManagedAgentService sessions = mock(ManagedAgentService.class);
        when(sessions.lifecycleDigest(anyString(), anyString()))
                .thenReturn("digest");
        SessionLifecycleCoordinator coordinator =
                mock(SessionLifecycleCoordinator.class);
        when(coordinator.supportsWorkspaceLifecycle()).thenReturn(true);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        when(runtimeWarmer.supportsWorkspaceClose()).thenReturn(true);
        SessionLifecycleService service = new SessionLifecycleService(store,
                sessions, new RequestDigests(), coordinator);
        service.setRuntimeWarmer(runtimeWarmer);

        var readmitted = service.admitPublic(TENANT, "owner", "close-2",
                sessionId, OperationKind.CLOSE);

        // The parked DRAINING fence rebinds to the resumed close, and the
        // validated effects receipt moves with it.
        var operation = store.findOperation(TENANT, sessionId,
                readmitted.id()).orElseThrow();
        assertThat(operation.lifecycleProtocolVersion()).isEqualTo(1);
        assertThat(operation.sessionStatusBefore()).isEqualTo("ACTIVE");
        assertThat(jdbc.queryForObject("SELECT operation_id FROM"
                        + " ma_session_head", String.class))
                .isEqualTo(readmitted.id());
        assertThat(jdbc.queryForObject("SELECT phase FROM"
                        + " ma_session_head", String.class))
                .isEqualTo("DRAINING");
        assertThat(jdbc.queryForObject(
                "SELECT lifecycle_effects_receipt_json FROM"
                        + " ma_operation WHERE operation_id = ?",
                String.class, readmitted.id()))
                .isEqualTo(effects.toString());

        // The resumed close recovers the carried effects instead of being
        // fenced out, and its completion verifies them and finishes.
        OperationRecord reclaimed = store.claimOperation(TENANT, sessionId,
                readmitted.id(), "worker", Duration.ofSeconds(30))
                .orElseThrow();
        JsonNode recovered = lifecycle.recoverEffects(reclaimed);
        assertThat(recovered.path("neverInitialized").asBoolean()).isTrue();
        assertThat(store.completeOperation(TENANT, sessionId,
                readmitted.id(), "worker", reclaimed.claimGeneration(), true))
                .isTrue();
        assertThat(store.requireSession(TENANT, sessionId).status())
                .isEqualTo("CLOSED");
        assertThat(store.findOperation(TENANT, sessionId, readmitted.id())
                .orElseThrow().state()).isEqualTo("COMPLETED");
    }

    @Test
    void closeProofRequiresAuthorizedCompletedOperationAndMatchingReceipts() {
        ManagedAgentStore store = workspaceStore(true);
        var transactions = new TransactionTemplate(new DataSourceTransactionManager(dataSource));
        String sessionId = transactions.execute(ignored -> store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(TENANT)
                .actorId("owner")
                .idempotencyKey("create")
                .requestDigest("digest")
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("workspace", "."))
                .build()).sessionId());
        externalFiles(sessionId);
        String operationId = store.beginWorkspaceLifecycle(TENANT, sessionId,
                OperationKind.CLOSE, "owner", "a".repeat(64), "close", "digest", true, 1)
                .operation().operationId();
        OperationRecord claimed = store.claimOperation(TENANT, sessionId, operationId,
                "worker", Duration.ofSeconds(30)).orElseThrow();
        assertThat(lifecycle.recoverEffects(claimed).path("neverInitialized").asBoolean()).isTrue();
        ManagedAgentService sessions = mock(ManagedAgentService.class);
        RuntimeWarmer runtimeWarmer = mock(RuntimeWarmer.class);
        SessionLifecycleService service = new SessionLifecycleService(store, sessions,
                new RequestDigests(), mock(SessionLifecycleCoordinator.class));
        service.setRuntimeWarmer(runtimeWarmer);
        SessionPrincipal principal = new SessionPrincipal(TENANT, "owner", null);

        assertThat(service.getPublicCloseProof(principal, sessionId, operationId).drainReceipts()).isEmpty();
        verify(runtimeWarmer, never()).drainHarnessReceipts(anyString(), anyString());

        var denied = new ManagedAgentException(403, "workspace_forbidden", "Workspace cannot be read.");
        doThrow(denied).when(sessions).requireReadGrant(any(), eq(new SessionPrincipal(TENANT, "other", null)));
        assertThatThrownBy(() -> service.getPublicCloseProof(new SessionPrincipal(TENANT, "other", null), sessionId, operationId))
                .isSameAs(denied);
        verify(runtimeWarmer, never()).drainHarnessReceipts(anyString(), anyString());

        var receipt = new RuntimeDrainReceipt("binding", 1, "provision",
                new RuntimeResourceHandle("external-workspace", 1, Map.of("resource", "worker")), Instant.EPOCH);
        when(runtimeWarmer.drainHarnessReceipts(anyString(), anyString()))
                .thenReturn(CompletableFuture.completedFuture(List.of(receipt)))
                .thenReturn(CompletableFuture.completedFuture(List.of()));
        assertThat(store.completeOperation(TENANT, sessionId, operationId, "worker", claimed.claimGeneration(), true)).isTrue();

        var proof = service.getPublicCloseProof(principal, sessionId, operationId);

        assertThat(proof.operation().status()).isEqualTo("completed");
        assertThat(proof.drainReceipts()).containsExactly(receipt);
        assertThat(proof.operation().id()).isEqualTo(operationId);
        verify(runtimeWarmer).drainHarnessReceipts(TENANT, sessionId);
        assertThat(service.getPublicCloseProof(principal, sessionId, operationId).drainReceipts()).isEmpty();
    }

    // D3: ordinary files moved to lifecycle v2; external-files keeps v1, so
    // the failed-v1-resume witnesses ride it.
    private void externalFiles(String sessionId) {
        jdbc.update("UPDATE ma_session SET tool_profile = ? WHERE tenant_id = ? AND session_id = ?",
                WorkspaceToolProfiles.EXTERNAL_FILES, TENANT, sessionId);
    }

    // A store with the Workspace-files deployment flag on, plus the
    // registry and access rows a bound Session's admission resolves.
    private ManagedAgentStore workspaceStore() {
        return workspaceStore(false);
    }

    private ManagedAgentStore workspaceStore(boolean verifyLifecycle) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        ManagedAgentStore store = store(properties, verifyLifecycle);
        jdbc.update("INSERT INTO ma_workspace (tenant_id,"
                        + " workspace_id, workspace_generation, storage_id,"
                        + " display_name, config_ref, policy_ref, state)"
                        + " VALUES (?, 'workspace', 1, 'storage',"
                        + " 'Workspace', ?, ?, 'ACTIVE')",
                TENANT, WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                        + " workspace_id, actor_id, role)"
                        + " VALUES (?, 'workspace', ?, 'OPERATOR')",
                TENANT, "owner".getBytes(StandardCharsets.UTF_8));
        return store;
    }

    private ManagedAgentStore store(ManagedAgentProperties properties) {
        return store(properties, false);
    }

    private ManagedAgentStore store(ManagedAgentProperties properties, boolean verifyLifecycle) {
        dataSource = new JdbcDataSource();
        dataSource.setURL("jdbc:h2:mem:lifecycle-resume-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(dataSource);
        jdbc = new ManagedSchemaJdbcTemplate(dataSource);
        lifecycle = null;
        if (verifyLifecycle) {
            ObjectProvider<RuntimeBindingRepository> bindings = mock(ObjectProvider.class);
            when(bindings.getIfAvailable()).thenReturn(new JdbcRuntimeBindingRepository(dataSource,
                    new AesGcmSecretProtector("test", new byte[32])));
            lifecycle = new JdbcWorkspaceLifecycleStore(jdbc, new ObjectMapper(), bindings);
        }
        return com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), new Clock() {
            @Override
            public ZoneId getZone() {
                return ZoneOffset.UTC;
            }

            @Override
            public Clock withZone(ZoneId zone) {
                return this;
            }

            @Override
            public Instant instant() {
                return Instant.ofEpochMilli(now.get());
            }
        }, ignored -> {}, new JdbcManagedWorkspaceRegistry(jdbc), properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules(), null, lifecycle);
    }
}
