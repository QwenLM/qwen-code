package com.alibaba.qwen.code.managedagent.external;

import com.alibaba.qwen.code.managedagent.ManagedAgentServerApplication;
import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration.ExternalStorageIdentity;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration.StorageAlias;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.persistence.ExternalStorageRegistrationStore;
import com.alibaba.qwen.code.managedagent.persistence.ExternalWorkspaceMaterializationStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcExternalOwnerRecoveryRepository;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeOwnerLossDeclaration;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalOwnerLossDeclarer;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalRuntimeClient;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.EnumSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.security.Principal;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * Verifies owner-confirmed reattach across peer session-isolated bindings on
 * the same private external storage, including mixed LOST (non-holder) and
 * READY (storage owner) bindings, and the way out for a close whose Worker is
 * gone.
 */
@SpringBootTest(
        classes = ManagedAgentServerApplication.class,
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
            "server.address=127.0.0.1",
            "spring.datasource.url=jdbc:h2:mem:ext-cross-session-rec;MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
            "spring.datasource.driver-class-name=org.h2.Driver",
            "spring.datasource.username=sa",
            "spring.datasource.password=",
            "qwen.managed-agent.auth.mode=open",
            "qwen.managed-agent.runtime-broker.enabled=true",
            "qwen.managed-agent.runtime-broker.provisioner=local-process",
            "qwen.managed-agent.runtime-broker.external-workspace-companion-enabled=true",
            "qwen.managed-agent.runtime-broker.external-provider-id=worker-gateway",
            "qwen.managed-agent.runtime-broker.external-owner-recovery-enabled=true",
            "qwen.managed-agent.runtime-broker.web-terminal=false",
            "qwen.managed-agent.runtime-broker.node-executable=/bin/sh",
            "qwen.managed-agent.runtime-broker.token=cross-rec-broker-token",
            "qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
            "qwen.managed-agent.runtime-broker.credential-key-id=k-cross-rec",
            "qwen.managed-agent.runtime-broker.credential-key=MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=",
            "qwen.managed-agent.harness.capability-digest=sha256:1111111111111111111111111111111111111111111111111111111111111111"
        })
@AutoConfigureMockMvc
@Import(ExternalOwnerCrossSessionRecoveryTest.CompanionClientConfig.class)
class ExternalOwnerCrossSessionRecoveryTest {
    private static final Path TEST_ROOT = createCanonicalTempRoot();

    private static Path createCanonicalTempRoot() {
        try {
            Path root = Files.createTempDirectory("ext-cross-rec-").toRealPath();
            Path stateDir = Files.createDirectories(root.resolve("broker-state"));
            try {
                Files.setPosixFilePermissions(stateDir, PosixFilePermissions.fromString("rwx------"));
            } catch (UnsupportedOperationException ignored) {
                // Non-POSIX filesystems skip mode bits.
            }
            Files.createDirectories(root.resolve("workspace"));
            Files.writeString(root.resolve("worker.js"), "", StandardCharsets.UTF_8);
            return root;
        } catch (IOException error) {
            throw new UncheckedIOException(error);
        }
    }

    @DynamicPropertySource
    static void registerCanonicalBrokerPaths(DynamicPropertyRegistry registry) {
        registry.add("qwen.managed-agent.runtime-broker.state-directory",
                () -> TEST_ROOT.resolve("broker-state").toString());
        registry.add("qwen.managed-agent.runtime-broker.workspace-cwd",
                () -> TEST_ROOT.resolve("workspace").toString());
        registry.add("qwen.managed-agent.runtime-broker.worker-entry",
                () -> TEST_ROOT.resolve("worker.js").toString());
    }

    @AfterAll
    static void cleanupCanonicalTempRoot() throws IOException {
        try (var walk = Files.walk(TEST_ROOT)) {
            walk.sorted(Comparator.reverseOrder()).forEach(path -> {
                try {
                    Files.deleteIfExists(path);
                } catch (IOException ignored) {
                    // Best-effort cleanup of temp directory.
                }
            });
        }
    }

    @TestConfiguration
    static class CompanionClientConfig {
        @Bean
        ExternalRuntimeClient externalRuntimeClient() {
            return mock(ExternalRuntimeClient.class);
        }
    }

    @Autowired private MockMvc mvc;
    @Autowired private ExternalStorageRegistrationStore registrations;
    @Autowired private ExternalWorkspaceMaterializationStore materializations;
    @Autowired private RuntimeBindingRepository bindingRepository;
    @Autowired private RuntimeSessionRepository sessionRepository;
    @Autowired private ToolExecutionRepository executionRepository;
    @Autowired private ExternalOwnerLossDeclarer declarer;
    @Autowired private RuntimeWarmer warmer;
    @Autowired private JdbcExternalOwnerRecoveryRepository ownerRecoveryRepository;

    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate jdbc;

    @Test
    void newSessionAdvertisesAndClearsPeerLostAndReadyBindingsOnSamePrivateStorage() throws Exception {
        String tenant = "tenant-cross-" + UUID.randomUUID().toString().substring(0, 8);
        String wsId = "pw-cross-" + UUID.randomUUID().toString().substring(0, 8);
        String owner = "alice";
        registerPrivateWorkspace(tenant, wsId, owner);

        String sessionA = insertExternalSession(tenant, wsId, owner);
        String sessionB = insertExternalSession(tenant, wsId, owner);
        String sessionC = insertExternalSession(tenant, wsId, owner);

        // Session A holds ma_storage_owner in READY (with member_count = 0, released session).
        RuntimeBindingRecord bindingA = insertReadyExternalBinding(tenant, sessionA, wsId);
        byte[] physicalId = jdbc.queryForObject(
                "SELECT physical_id FROM ma_storage WHERE tenant_id = ? AND storage_id = ?",
                byte[].class, tenant.getBytes(StandardCharsets.UTF_8), wsId);
        jdbc.update(
                "UPDATE ma_storage_owner SET holder_id = ?, binding_id = ?, runtime_generation = ?,"
                        + " runtime_session_id = ?, member_count = 0 WHERE physical_id = ?",
                "holder-a", bindingA.getBindingId(), bindingA.getGeneration(), "rt-a", physicalId);

        // Session B never acquired ma_storage_owner; its binding is LOST with an ACQUIRING runtime session.
        RuntimeBindingRecord bindingBReady = insertReadyExternalBinding(tenant, sessionB, wsId);
        RuntimeSessionRecord acquiringB = new RuntimeSessionRecord(
                new RuntimeSession(sessionB, "rt-b", "bootstrap", bindingBReady.getRequest().getScope()),
                bindingBReady.getBindingId(), bindingBReady.getGeneration(),
                RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now());
        sessionRepository.findOrCreate(acquiringB);

        RuntimeBindingRecord claimedB = bindingRepository.claimOperation(
                bindingBReady.getBindingId(), "test-owner", Duration.ofSeconds(30));
        assertThat(claimedB).isNotNull();
        RuntimeBindingRecord bindingBLost = bindingRepository.compareAndSet(
                claimedB, claimedB.withState(RuntimeBindingRecord.State.LOST, claimedB.getLease(), Instant.now()));
        assertThat(bindingBLost).isNotNull();
        bindingRepository.releaseOperation(
                bindingBLost.getBindingId(), "test-owner", bindingBLost.getOperationGeneration());

        // Session C is blocked from provisioning by Session B's LOST placement.
        RuntimeProvisionRequest requestC = new RuntimeProvisionRequest(
                new RuntimeScope(tenant, wsId, "1", "/personal/" + wsId,
                        ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "session"),
                sessionC, RuntimeProviderKinds.EXTERNAL_WORKSPACE, wsId);
        assertThatThrownBy(() -> bindingRepository.findOrCreate(requestC))
                .isInstanceOf(RuntimeBrokerException.class)
                .extracting(ex -> ((RuntimeBrokerException) ex).getCode())
                .isEqualTo("runtime_placement_recovery_required");

        // Session C itself advertises confirmReattach=true for the owner.
        mvc.perform(get("/v1/agents/sessions/{id}/recovery", sessionC)
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, owner)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.actions.confirmReattach").value(true));

        // Confirm-reattach from Session C clears BOTH Session B (LOST, non-holder)
        // and Session A (READY, ma_storage_owner holder) in a single operation.
        var targets = declarer.findTargets(tenant, sessionC, wsId, wsId);
        mvc.perform(post("/v1/agents/sessions/{id}/recovery/confirm-reattach", sessionC)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "cross-reattach-" + UUID.randomUUID().toString().substring(0, 8))
                        .principal(actor(tenant, owner))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"reason\":\"personal worker restarted\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.state").value("reattached"))
                .andExpect(jsonPath("$.clearedBindingIds.length()").value(2));

        var retiredA = bindingRepository.findById(bindingA.getBindingId());
        var retiredB = bindingRepository.findById(bindingBLost.getBindingId());
        assertThat(retiredA.getState()).isEqualTo(RuntimeBindingRecord.State.RELEASED);
        assertThat(retiredB.getState()).isEqualTo(RuntimeBindingRecord.State.RELEASED);
        assertThat(retiredA.getGeneration()).isEqualTo(retiredB.getGeneration());
        assertThat(retiredA.getStopEvidence().evidenceId()).isNotEqualTo(retiredB.getStopEvidence().evidenceId());
        String lossA = retiredA.getLossEvidence().evidenceId();
        String lossB = retiredB.getLossEvidence().evidenceId();
        assertThat(lossA).isNotEqualTo(lossB);
        String operation = jdbc.queryForObject(
                "SELECT operation_id FROM ma_operation WHERE session_id = ? AND target_kind = 'EXTERNAL_OWNER_REATTACH'",
                String.class, sessionC);
        assertThat(declarer.declareOwnerConfirmedLoss(tenant, sessionC, wsId, wsId, operation, targets))
                .extracting(ExternalOwnerLossDeclarer.ClearedBinding::evidenceId)
                .containsExactlyInAnyOrder(lossA, lossB);
        assertThat(declarer.declareOwnerConfirmedLoss(tenant, sessionC, wsId, wsId, "other-operation", targets))
                .isEmpty();
        assertThat(sessionRepository.findById(bindingBReady.getRequest().getScope(), "rt-b").getState())
                .isEqualTo(RuntimeSessionRecord.State.RELEASED);

        Map<String, Object> ownerAfter = jdbc.queryForMap(
                "SELECT holder_id, binding_id, runtime_generation, runtime_session_id"
                        + " FROM ma_storage_owner WHERE physical_id = ?",
                (Object) physicalId);
        assertThat(ownerAfter.get("holder_id")).isNull();
        assertThat(ownerAfter.get("binding_id")).isNull();
        assertThat(ownerAfter.get("runtime_generation")).isNull();
        assertThat(ownerAfter.get("runtime_session_id")).isNull();

        // Session C can now allocate a fresh runtime binding cleanly.
        RuntimeBindingRecord createdC = bindingRepository.findOrCreate(requestC);
        assertThat(createdC.getState()).isEqualTo(RuntimeBindingRecord.State.PROVISIONING);
    }

    @Test
    void releaseExternalHoldersSkipsOtherBindingOwnerWhenNoMembersButStillFailsClosed() {
        String tenant = "tenant-holders-" + UUID.randomUUID().toString().substring(0, 8);
        String wsId = "pw-holders-" + UUID.randomUUID().toString().substring(0, 8);
        String owner = "alice";
        registerPrivateWorkspace(tenant, wsId, owner);

        String sessionA = insertExternalSession(tenant, wsId, owner);
        String sessionB = insertExternalSession(tenant, wsId, owner);
        RuntimeBindingRecord bindingA = insertReadyExternalBinding(tenant, sessionA, wsId);
        RuntimeBindingRecord bindingB = insertReadyExternalBinding(tenant, sessionB, wsId);

        byte[] physicalId = jdbc.queryForObject(
                "SELECT physical_id FROM ma_storage WHERE tenant_id = ? AND storage_id = ?",
                byte[].class, tenant.getBytes(StandardCharsets.UTF_8), wsId);
        jdbc.update(
                "UPDATE ma_storage_owner SET holder_id = ?, binding_id = ?, runtime_generation = ?,"
                        + " runtime_session_id = ?, member_count = 0 WHERE physical_id = ?",
                "holder-a", bindingA.getBindingId(), bindingA.getGeneration(), "rt-a", physicalId);

        RuntimeBindingRecord claimedB = bindingRepository.claimOperation(
                bindingB.getBindingId(), "test-owner", Duration.ofSeconds(30));
        assertThat(claimedB).isNotNull();
        Instant now = Instant.now();
        RuntimeProvisionSeed seedB = claimedB.getProvisionSeed();
        RuntimeLease leaseB = claimedB.getLease();
        RuntimeRecoveryEvidence lossEvidence = new RuntimeRecoveryEvidence(
                "owner-loss-test-1", RuntimeRecoveryEvidence.Fact.JOURNAL_LOST,
                "owner-confirmed-reattach", now, wsId, seedB.getProvisionRequestId(),
                leaseB.getRuntimeInstanceId(), seedB.getGatewayIncarnation(),
                leaseB.getLeaseId(), leaseB.getEpoch(), claimedB.getResourceHandle());
        RuntimeRecoveryEvidence stopEvidence = new RuntimeRecoveryEvidence(
                "owner-stop-test-1", RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED,
                "owner-confirmed-reattach", now, wsId, seedB.getProvisionRequestId(),
                leaseB.getRuntimeInstanceId(), seedB.getGatewayIncarnation(),
                leaseB.getLeaseId(), leaseB.getEpoch(), claimedB.getResourceHandle());
        RuntimeBindingRecord lostB = bindingRepository.compareAndSet(
                claimedB, claimedB.withRecoveryEvidence(lossEvidence, stopEvidence, now)
                        .withState(RuntimeBindingRecord.State.LOST, leaseB, now));
        assertThat(lostB).isNotNull();

        // 1) Non-owner binding with no member rows succeeds and leaves bindingA's owner row intact.
        ownerRecoveryRepository.releaseExternalHolders(lostB);
        Map<String, Object> ownerRow = jdbc.queryForMap(
                "SELECT holder_id, binding_id FROM ma_storage_owner WHERE physical_id = ?",
                (Object) physicalId);
        assertThat(ownerRow.get("holder_id")).isEqualTo("holder-a");
        assertThat(ownerRow.get("binding_id")).isEqualTo(bindingA.getBindingId());

        // 2) Same binding_id with mismatched runtime_generation still fails closed.
        jdbc.update(
                "UPDATE ma_storage_owner SET binding_id = ?, runtime_generation = ? WHERE physical_id = ?",
                lostB.getBindingId(), lostB.getGeneration() + 1, physicalId);
        assertThatThrownBy(() -> ownerRecoveryRepository.releaseExternalHolders(lostB))
                .isInstanceOf(RuntimeBrokerException.class)
                .extracting(ex -> ((RuntimeBrokerException) ex).getCode())
                .isEqualTo("workspace_unavailable");

        // Restore bindingA as owner for remaining checks.
        jdbc.update(
                "UPDATE ma_storage_owner SET binding_id = ?, runtime_generation = ? WHERE physical_id = ?",
                bindingA.getBindingId(), bindingA.getGeneration(), physicalId);

        // 3) If bindingB still has an inconsistent member row while bindingA owns the storage, fail closed.
        RuntimeSessionRecord inconsistentMember = new RuntimeSessionRecord(
                new RuntimeSession(sessionB, "rt-inconsistent", "bootstrap", bindingB.getRequest().getScope()),
                bindingB.getBindingId(), bindingB.getGeneration(),
                RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now());
        sessionRepository.findOrCreate(inconsistentMember);
        jdbc.update(
                "UPDATE ma_runtime_session SET execution_storage_id = ? WHERE runtime_session_id = ?",
                physicalId, "rt-inconsistent");
        assertThatThrownBy(() -> ownerRecoveryRepository.releaseExternalHolders(lostB))
                .isInstanceOf(RuntimeBrokerException.class)
                .extracting(ex -> ((RuntimeBrokerException) ex).getCode())
                .isEqualTo("workspace_unavailable");

        // 4) Maintenance fence on ma_storage_owner still fails closed even without member rows.
        jdbc.update("UPDATE ma_runtime_session SET execution_storage_id = NULL WHERE runtime_session_id = ?",
                "rt-inconsistent");
        jdbc.update("UPDATE ma_storage_owner SET maintenance_id = ?, maintenance_generation = 1 WHERE physical_id = ?",
                "maint-1", physicalId);
        assertThatThrownBy(() -> ownerRecoveryRepository.releaseExternalHolders(lostB))
                .isInstanceOf(RuntimeBrokerException.class)
                .extracting(ex -> ((RuntimeBrokerException) ex).getCode())
                .isEqualTo("workspace_unavailable");

        bindingRepository.releaseOperation(lostB.getBindingId(), "test-owner", lostB.getOperationGeneration());
    }

    @Test
    void activePeerConflictDoesNotRetireOtherBindings() throws Exception {
        String tenant = "tenant-active-" + UUID.randomUUID().toString().substring(0, 8);
        String wsId = "pw-active-" + UUID.randomUUID().toString().substring(0, 8);
        String owner = "alice";
        registerPrivateWorkspace(tenant, wsId, owner);

        String session = insertExternalSession(tenant, wsId, owner);
        var sorted = List.of(
                insertReadyExternalBinding(tenant, insertExternalSession(tenant, wsId, owner), wsId),
                insertReadyExternalBinding(tenant, insertExternalSession(tenant, wsId, owner), wsId))
                .stream().sorted(Comparator.comparing(RuntimeBindingRecord::getBindingId)).toList();
        var holder = sorted.getFirst();
        var peer = sorted.getLast();
        holdStorage(tenant, wsId, holder);
        String digest = "sha256:" + "a".repeat(64);
        String execution = "exec-" + wsId;
        executionRepository.findOrCreate(ToolExecutionRecord.prepared(
                execution, execution, peer.getBindingId(), peer.getGeneration(),
                peer.getRequest().getIsolationKey(), "rt-peer", "turn", "call", digest,
                Map.of("sessionId", "rt-peer", "promptId", "turn", "callId", "call", "argsDigest", digest)));

        confirm(tenant, session, owner)
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("external_owner_recovery_active_execution"));

        for (var binding : sorted) {
            var after = bindingRepository.findById(binding.getBindingId());
            assertThat(after.getState()).isEqualTo(RuntimeBindingRecord.State.RECOVERY_BLOCKED);
            assertThat(after.getLossEvidence()).isNull();
            assertThat(after.getStopEvidence()).isNull();
            assertThat(after.getOperationOwner()).isNull();
        }
        assertThat(storageHolder(tenant, wsId)).isEqualTo(holder.getBindingId());
    }

    @ParameterizedTest
    @CsvSource({"CLOSING, DRAINING, true", "CLOSING, LOST, true", "DELETING, DRAINING, true",
            "CLOSING, RECOVERY_BLOCKED, true", "CLOSING, DRAINING, false"})
    void ownerConfirmationLetsAStalledCloseFinish(String status, RuntimeBindingRecord.State state,
            boolean fromClosingSession) throws Exception {
        String tenant = "tenant-stall-" + UUID.randomUUID().toString().substring(0, 8);
        String wsId = "pw-stall-" + UUID.randomUUID().toString().substring(0, 8);
        String owner = "alice";
        registerPrivateWorkspace(tenant, wsId, owner);
        String closing = insertExternalSession(tenant, wsId, owner);
        String next = insertExternalSession(tenant, wsId, owner);
        var binding = insertReadyExternalBinding(tenant, closing, wsId);
        holdStorage(tenant, wsId, binding);
        stallClose(tenant, closing, status, binding, state);
        String session = fromClosingSession ? closing : next;

        mvc.perform(get("/v1/agents/sessions/{id}/recovery", session)
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, owner)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.reasonCode").value(fromClosingSession ? "session_not_active" : "ready"))
                .andExpect(jsonPath("$.actions.confirmReattach").value(true));
        confirm(tenant, session, owner)
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.state").value("reattached"))
                .andExpect(jsonPath("$.clearedBindingIds[0]").value(binding.getBindingId()));

        var retired = bindingRepository.findById(binding.getBindingId());
        assertThat(retired.getState()).isEqualTo(RuntimeBindingRecord.State.RELEASED);
        assertThat(retired.hasStoppedWriters()).isTrue();
        assertThat(retired.getDrainReceipt()).isNull();
        assertThat(storageHolder(tenant, wsId)).isNull();
        warmer.requestWorkspaceClose(tenant, closing);
        warmer.closeWorkspace(tenant, closing).toCompletableFuture().join();
        assertThat(bindingRepository.findOrCreate(new RuntimeProvisionRequest(binding.getRequest().getScope(),
                next, RuntimeProviderKinds.EXTERNAL_WORKSPACE, wsId)).getState())
                .isEqualTo(RuntimeBindingRecord.State.PROVISIONING);
    }

    @Test
    void liveDrainAndClosedSessionRefuseOwnerConfirmation() throws Exception {
        String tenant = "tenant-live-" + UUID.randomUUID().toString().substring(0, 8);
        String wsId = "pw-live-" + UUID.randomUUID().toString().substring(0, 8);
        String owner = "alice";
        registerPrivateWorkspace(tenant, wsId, owner);
        String closing = insertExternalSession(tenant, wsId, owner);
        var binding = insertReadyExternalBinding(tenant, closing, wsId);
        holdStorage(tenant, wsId, binding);
        stallClose(tenant, closing, "CLOSING", binding, RuntimeBindingRecord.State.DRAINING);

        var drain = bindingRepository.claimOperation(
                binding.getBindingId(), "draining-broker", Duration.ofSeconds(30));
        expectOffered(tenant, closing, owner, false);
        confirm(tenant, closing, owner)
                .andExpect(status().isServiceUnavailable())
                .andExpect(jsonPath("$.error.code").value("runtime_broker_busy"));
        bindingRepository.releaseOperation(
                binding.getBindingId(), "draining-broker", drain.getOperationGeneration());
        jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE tenant_id = ? AND session_id = ?",
                tenant, closing);
        confirm(tenant, closing, owner)
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("session_not_active"));

        var after = bindingRepository.findById(binding.getBindingId());
        assertThat(after.getState()).isEqualTo(RuntimeBindingRecord.State.DRAINING);
        assertThat(after.getLossEvidence()).isNull();
        assertThat(after.getStopEvidence()).isNull();
        assertThat(storageHolder(tenant, wsId)).isEqualTo(binding.getBindingId());
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void drainOfAPeerRefusesBeforeAnyBindingIsFenced(boolean drainingFirst) throws Exception {
        String tenant = "tenant-peer-" + UUID.randomUUID().toString().substring(0, 8);
        String wsId = "pw-peer-" + UUID.randomUUID().toString().substring(0, 8);
        String owner = "alice";
        registerPrivateWorkspace(tenant, wsId, owner);
        String session = insertExternalSession(tenant, wsId, owner);
        String peerSession = insertExternalSession(tenant, wsId, owner);
        var sorted = List.of(insertReadyExternalBinding(tenant, session, wsId),
                insertReadyExternalBinding(tenant, peerSession, wsId))
                .stream().sorted(Comparator.comparing(RuntimeBindingRecord::getBindingId)).toList();
        var draining = drainingFirst ? sorted.getFirst() : sorted.getLast();
        var holder = drainingFirst ? sorted.getLast() : sorted.getFirst();
        holdStorage(tenant, wsId, holder);
        stallClose(tenant, session, "ACTIVE", draining, RuntimeBindingRecord.State.DRAINING);
        bindingRepository.claimOperation(draining.getBindingId(), "draining-broker", Duration.ofSeconds(30));

        confirm(tenant, session, owner)
                .andExpect(status().isServiceUnavailable())
                .andExpect(jsonPath("$.error.code").value("runtime_broker_busy"));

        var untouched = bindingRepository.findById(holder.getBindingId());
        assertThat(untouched.getState()).isEqualTo(RuntimeBindingRecord.State.READY);
        assertThat(untouched.getOperationOwner()).isNull();
        assertThat(untouched.getLossEvidence()).isNull();
        assertThat(bindingRepository.findById(draining.getBindingId()).getOperationOwner())
                .isEqualTo("draining-broker");
        assertThat(storageHolder(tenant, wsId)).isEqualTo(holder.getBindingId());
    }

    @Test
    void closingSessionOffersTheConfirmationOnlyForItsOwnStalledBinding() throws Exception {
        String tenant = "tenant-offer-" + UUID.randomUUID().toString().substring(0, 8);
        String wsId = "pw-offer-" + UUID.randomUUID().toString().substring(0, 8);
        String owner = "alice";
        registerPrivateWorkspace(tenant, wsId, owner);
        String closing = insertExternalSession(tenant, wsId, owner);
        String peer = insertExternalSession(tenant, wsId, owner);
        var own = insertReadyExternalBinding(tenant, closing, wsId);
        var other = insertReadyExternalBinding(tenant, peer, wsId);
        stallClose(tenant, peer, "ACTIVE", other, RuntimeBindingRecord.State.LOST);

        // The close has not reached the Worker yet.
        stallClose(tenant, closing, "CLOSING", own, RuntimeBindingRecord.State.READY);
        expectOffered(tenant, closing, owner, false);
        expectOffered(tenant, peer, owner, true);
        stallClose(tenant, closing, "CLOSING", own, RuntimeBindingRecord.State.DRAINING);
        expectOffered(tenant, closing, owner, true);
        stallClose(tenant, closing, "CLOSED", own, RuntimeBindingRecord.State.DRAINING);
        expectOffered(tenant, closing, owner, false);
    }

    @ParameterizedTest
    @EnumSource(value = RuntimeBindingRecord.State.class, names = {"READY", "LOST", "DRAINING"})
    void aWorkerThatStillRunsIsNeverDeclaredLost(RuntimeBindingRecord.State state) {
        String tenant = "tenant-alive-" + UUID.randomUUID().toString().substring(0, 8);
        String wsId = "pw-alive-" + UUID.randomUUID().toString().substring(0, 8);
        registerPrivateWorkspace(tenant, wsId, "alice");
        String session = insertExternalSession(tenant, wsId, "alice");
        var binding = insertReadyExternalBinding(tenant, session, wsId);
        holdStorage(tenant, wsId, binding);
        stallClose(tenant, session, "ACTIVE", binding, state);
        var provisioner = mock(RuntimeProvisioner.class);
        when(provisioner.isRunning(any())).thenReturn(CompletableFuture.completedFuture(true));
        var subject = new RuntimeOwnerLossDeclaration(bindingRepository, sessionRepository, executionRepository,
                provisioner, ownerRecoveryRepository::releaseExternalHolders, "broker-alive",
                Duration.ofSeconds(30), Clock.systemUTC());

        assertThatThrownBy(() -> subject.declareOwnerConfirmedLoss(tenant, session, wsId, wsId, "op-alive"))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, refused -> {
                    assertThat(refused.getStatusCode()).isEqualTo(409);
                    assertThat(refused.getCode()).isEqualTo("external_owner_recovery_worker_running");
                    assertThat(refused.isRetryable()).isFalse();
                });
        var kept = bindingRepository.findById(binding.getBindingId());
        assertThat(kept.getState()).isEqualTo(state);
        assertThat(kept.getOperationOwner()).isNull();
        assertThat(kept.getLossEvidence()).isNull();

        // A computer that cannot answer must not keep its owner out.
        when(provisioner.isRunning(any())).thenReturn(CompletableFuture.failedFuture(
                new RuntimeBrokerException(503, "runtime_external_unavailable", "No answer.", true)));
        assertThat(subject.declareOwnerConfirmedLoss(tenant, session, wsId, wsId, "op-silent")).hasSize(1);
        assertThat(bindingRepository.findById(binding.getBindingId()).getState())
                .isEqualTo(RuntimeBindingRecord.State.RELEASED);
    }

    private void expectOffered(String tenant, String session, String owner, boolean offered) throws Exception {
        var action = jsonPath("$.actions.confirmReattach");
        mvc.perform(get("/v1/agents/sessions/{id}/recovery", session)
                        .header(TenantContextFilter.HEADER, tenant).principal(actor(tenant, owner)))
                .andExpect(status().isOk())
                .andExpect(offered ? action.value(true) : action.doesNotExist());
    }

    private ResultActions confirm(String tenant, String session, String owner) throws Exception {
        return mvc.perform(post("/v1/agents/sessions/{id}/recovery/confirm-reattach", session)
                .header(TenantContextFilter.HEADER, tenant)
                .header("Idempotency-Key", "confirm-" + UUID.randomUUID())
                .principal(actor(tenant, owner))
                .contentType(MediaType.APPLICATION_JSON)
                .content("{\"reason\":\"personal worker restarted\"}"));
    }

    /** Leaves the Session and its binding as a close that could not reach the Worker leaves them. */
    private void stallClose(String tenant, String session, String status, RuntimeBindingRecord binding,
            RuntimeBindingRecord.State state) {
        jdbc.update("UPDATE ma_session SET status = ? WHERE tenant_id = ? AND session_id = ?",
                status, tenant, session);
        var claim = bindingRepository.claimOperation(binding.getBindingId(), "test-owner", Duration.ofSeconds(30));
        var stalled = bindingRepository.compareAndSet(claim,
                claim.withDrainRequested(state == RuntimeBindingRecord.State.DRAINING, Instant.now())
                        .withState(state, claim.getLease(), Instant.now()));
        bindingRepository.releaseOperation(binding.getBindingId(), "test-owner", stalled.getOperationGeneration());
    }

    private void holdStorage(String tenant, String wsId, RuntimeBindingRecord holder) {
        jdbc.update("UPDATE ma_storage_owner SET holder_id = ?, binding_id = ?, runtime_generation = ?,"
                        + " runtime_session_id = ?, member_count = 0 WHERE tenant_id = ? AND storage_id = ?",
                "holder", holder.getBindingId(), holder.getGeneration(), "rt-holder", tenant, wsId);
    }

    private String storageHolder(String tenant, String wsId) {
        return jdbc.queryForObject("SELECT binding_id FROM ma_storage_owner WHERE tenant_id = ? AND storage_id = ?",
                String.class, tenant, wsId);
    }

    private void registerPrivateWorkspace(String tenant, String wsId, String owner) {
        String mount = "/personal/" + wsId;
        registrations.registerExternalStorage(tenant, "idem-reg-" + wsId,
                new ExternalStorageRegistration(
                        new ExternalStorageIdentity("worker-gateway", "pk-" + wsId, 1L),
                        new StorageAlias(wsId, mount, mount, "session", owner, Boolean.TRUE)));
        materializations.materialize(tenant, wsId, "Personal " + wsId, owner, "idem-mat-" + wsId, List.of());
    }

    private String insertExternalSession(String tenant, String wsId, String owner) {
        String sessionId = "sess-" + UUID.randomUUID().toString().substring(0, 12);
        String contextConfigRef = "sha256:" + DigestUtils.sha256Hex(
                (WorkspaceExecutionProfile.CONFIG_REF + "\u0000" + WorkspaceExecutionProfile.POLICY_REF)
                        .getBytes(StandardCharsets.UTF_8));
        jdbc.update(
                "INSERT INTO ma_session (tenant_id, session_id, agent_id, status,"
                        + " workspace_id, workspace_generation, workspace_storage_id, cwd_relative,"
                        + " context_config_ref, context_revision, workspace_config_ref,"
                        + " workspace_policy_ref, tool_profile, approval_mode,"
                        + " creator_actor_key, owner_actor_key, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 'qwen-code', 'ACTIVE', ?, 1, ?, '.', ?, 1, ?, ?, ?,"
                        + " 'default', ?, ?, 1000, 1000)",
                tenant, sessionId, wsId, wsId, contextConfigRef,
                WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF,
                WorkspaceToolProfiles.EXTERNAL_SHELL, owner, owner);
        jdbc.update(
                "INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id,"
                        + " last_sequence, replay_floor_sequence, covered_sequence,"
                        + " projection_version, projection_due_at, gmt_modified)"
                        + " VALUES (?, ?, 'SESSION', '', 0, 0, 0, 1, 0, 1000)",
                tenant, sessionId);
        return sessionId;
    }

    private RuntimeBindingRecord insertReadyExternalBinding(String tenant, String sessionId, String wsId) {
        RuntimeScope scope = new RuntimeScope(
                tenant, wsId, "1", "/personal/" + wsId,
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "session");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(
                scope, sessionId, RuntimeProviderKinds.EXTERNAL_WORKSPACE, wsId);
        RuntimeBindingRecord created = bindingRepository.findOrCreate(request);
        RuntimeBindingRecord claimed = bindingRepository.claimOperation(
                created.getBindingId(), "test-owner", Duration.ofSeconds(30));
        assertThat(claimed).isNotNull();
        RuntimeProvisionSeed seed = claimed.getProvisionSeed();
        RuntimeResourceHandle handle = new RuntimeResourceHandle(
                RuntimeProviderKinds.EXTERNAL_WORKSPACE, 1, Map.of("handleId", "ext-handle-" + wsId));
        RuntimeLease lease = new RuntimeLease(
                seed.getProvisionalRuntimeId(),
                URI.create("http://127.0.0.1:19443"),
                seed.getToken(),
                seed.getLeaseId(),
                seed.getEpoch());
        Instant now = Instant.now();
        RuntimeBindingRecord ready = bindingRepository.compareAndSet(
                claimed, claimed.withAttestation(lease, handle, now, now));
        assertThat(ready).isNotNull();
        bindingRepository.releaseOperation(ready.getBindingId(), "test-owner", ready.getOperationGeneration());
        return ready;
    }

    private static Principal actor(String tenant, String actorId) {
        return new AuthenticatedTenantActor() {
            @Override
            public String getName() {
                return actorId;
            }

            @Override
            public String tenantId() {
                return tenant;
            }

            @Override
            public String actorId() {
                return actorId;
            }
        };
    }
}
