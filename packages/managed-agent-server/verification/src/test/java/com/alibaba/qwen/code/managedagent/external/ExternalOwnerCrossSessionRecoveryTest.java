package com.alibaba.qwen.code.managedagent.external;

import com.alibaba.qwen.code.managedagent.ManagedAgentServerApplication;
import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration.ExternalStorageIdentity;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration.StorageAlias;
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
 * READY (storage owner) bindings, from active and closing Sessions, while
 * keeping the fence of a stop in progress intact.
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

    @ParameterizedTest
    @ValueSource(strings = {"draining-first", "draining-last", "active-last"})
    void peerConflictDoesNotRetireOtherBindings(String conflict) throws Exception {
        String tenant = "tenant-drain-" + UUID.randomUUID().toString().substring(0, 8);
        String wsId = "pw-drain-" + UUID.randomUUID().toString().substring(0, 8);
        String owner = "alice";
        registerPrivateWorkspace(tenant, wsId, owner);

        String session = insertExternalSession(tenant, wsId, owner);
        var sorted = List.of(
                insertReadyExternalBinding(tenant, insertExternalSession(tenant, wsId, owner), wsId),
                insertReadyExternalBinding(tenant, insertExternalSession(tenant, wsId, owner), wsId))
                .stream().sorted(Comparator.comparing(RuntimeBindingRecord::getBindingId)).toList();
        boolean first = conflict.equals("draining-first");
        var holder = first ? sorted.getLast() : sorted.getFirst();
        var peer = first ? sorted.getFirst() : sorted.getLast();
        jdbc.update("UPDATE ma_storage_owner SET holder_id = ?, binding_id = ?, runtime_generation = ?,"
                        + " runtime_session_id = ? WHERE tenant_id = ? AND storage_id = ?",
                "holder", holder.getBindingId(), holder.getGeneration(), "rt-holder", tenant, wsId);
        boolean active = conflict.equals("active-last");
        if (active) {
            String digest = "sha256:" + "a".repeat(64);
            String execution = "exec-" + wsId;
            executionRepository.findOrCreate(ToolExecutionRecord.prepared(
                    execution, execution, peer.getBindingId(), peer.getGeneration(),
                    peer.getRequest().getIsolationKey(), "rt-peer", "turn", "call", digest,
                    Map.of("sessionId", "rt-peer", "promptId", "turn", "callId", "call", "argsDigest", digest)));
        } else {
            var claim = bindingRepository.claimOperation(peer.getBindingId(), "test-owner", Duration.ofSeconds(30));
            var draining = bindingRepository.compareAndSet(
                    claim, claim.withDrainRequested(true, Instant.now())
                            .withState(RuntimeBindingRecord.State.DRAINING, claim.getLease(), Instant.now()));
            assertThat(draining).isNotNull();
        }

        mvc.perform(post("/v1/agents/sessions/{id}/recovery/confirm-reattach", session)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", "peer-drain-" + UUID.randomUUID().toString().substring(0, 8))
                        .principal(actor(tenant, owner))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"reason\":\"attempt while peer draining\"}"))
                .andExpect(active ? status().isConflict() : status().isServiceUnavailable())
                .andExpect(jsonPath("$.error.code").value(active
                        ? "external_owner_recovery_active_execution" : "runtime_broker_busy"));

        var after = bindingRepository.findById(holder.getBindingId());
        assertThat(after.getState()).isEqualTo(active
                ? RuntimeBindingRecord.State.RECOVERY_BLOCKED : RuntimeBindingRecord.State.READY);
        assertThat(after.getLossEvidence()).isNull();
        assertThat(after.getStopEvidence()).isNull();
        assertThat(after.getOperationOwner()).isNull();
        var blocked = bindingRepository.findById(peer.getBindingId());
        assertThat(blocked.getState()).isEqualTo(active
                ? RuntimeBindingRecord.State.RECOVERY_BLOCKED : RuntimeBindingRecord.State.DRAINING);
        assertThat(blocked.getOperationOwner()).isEqualTo(active ? null : "test-owner");
        assertThat(jdbc.queryForObject("SELECT binding_id FROM ma_storage_owner WHERE tenant_id = ? AND storage_id = ?"
                        + " AND holder_id = ? AND runtime_generation = ? AND runtime_session_id = ?",
                String.class, tenant, wsId, "holder", holder.getGeneration(), "rt-holder"))
                .isEqualTo(holder.getBindingId());
    }

    @ParameterizedTest
    @CsvSource({"CLOSING,LOST", "CLOSING,DRAINING", "CLOSING,RECOVERY_BLOCKED",
        "DELETING,LOST", "DELETING,DRAINING", "DELETING,RECOVERY_BLOCKED"})
    void closingSessionReleasesTheStorageThatItsLostWorkerHolds(String status, RuntimeBindingRecord.State state)
            throws Exception {
        String tenant = "tenant-close-" + UUID.randomUUID().toString().substring(0, 8);
        String wsId = "pw-close-" + UUID.randomUUID().toString().substring(0, 8);
        registerPrivateWorkspace(tenant, wsId, "alice");
        String closing = insertExternalSession(tenant, wsId, "alice");
        String next = insertExternalSession(tenant, wsId, "alice");
        var binding = insertReadyExternalBinding(tenant, closing, wsId);
        holdStorage(tenant, wsId, binding);
        jdbc.update("UPDATE ma_session SET status = ? WHERE session_id = ?", status, closing);
        // A normal close shows nothing: neither before the stop nor while it makes progress.
        expectConfirmReattach(tenant, closing, false);
        var moved = moveTo(binding, state, "broker");
        if (state == RuntimeBindingRecord.State.DRAINING) {
            expectConfirmReattach(tenant, closing, false);
            confirm(tenant, closing).andExpect(status().isServiceUnavailable())
                    .andExpect(jsonPath("$.error.code").value("runtime_broker_busy"));
            expectConfirmReattach(tenant, next, false);
        }
        bindingRepository.releaseOperation(binding.getBindingId(), "broker", moved.getOperationGeneration());

        expectConfirmReattach(tenant, closing, true);
        expectConfirmReattach(tenant, next, true);
        confirm(tenant, closing).andExpect(status().isOk())
                .andExpect(jsonPath("$.state").value("reattached"))
                .andExpect(jsonPath("$.clearedBindingIds[0]").value(binding.getBindingId()));

        var released = bindingRepository.findById(binding.getBindingId());
        assertThat(released.getState()).isEqualTo(RuntimeBindingRecord.State.RELEASED);
        assertThat(released.hasStoppedWriters()).isTrue();
        assertThat(jdbc.queryForMap("SELECT holder_id, binding_id FROM ma_storage_owner"
                + " WHERE tenant_id = ? AND storage_id = ?", tenant, wsId).values()).containsOnlyNulls();
        assertThat(jdbc.queryForObject("SELECT status FROM ma_session WHERE session_id = ?", String.class, closing))
                .isEqualTo(status);
        expectConfirmReattach(tenant, closing, false);
        assertThat(bindingRepository.findOrCreate(new RuntimeProvisionRequest(binding.getRequest().getScope(), next,
                RuntimeProviderKinds.EXTERNAL_WORKSPACE, wsId)).getState())
                .isEqualTo(RuntimeBindingRecord.State.PROVISIONING);
    }

    @Test
    void closedSessionAndAnotherSessionsStalledBindingOfferNothing() throws Exception {
        String tenant = "tenant-other-" + UUID.randomUUID().toString().substring(0, 8);
        String wsId = "pw-other-" + UUID.randomUUID().toString().substring(0, 8);
        registerPrivateWorkspace(tenant, wsId, "alice");
        String closing = insertExternalSession(tenant, wsId, "alice");
        String peer = insertExternalSession(tenant, wsId, "alice");
        var binding = insertReadyExternalBinding(tenant, peer, wsId);
        var lost = moveTo(binding, RuntimeBindingRecord.State.LOST, "broker");
        bindingRepository.releaseOperation(binding.getBindingId(), "broker", lost.getOperationGeneration());

        jdbc.update("UPDATE ma_session SET status = 'CLOSING' WHERE session_id = ?", closing);
        expectConfirmReattach(tenant, closing, false);
        jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE session_id = ?", peer);
        expectConfirmReattach(tenant, peer, false);
        confirm(tenant, peer).andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("session_not_active"));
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
        var moved = moveTo(binding, state, "broker");
        bindingRepository.releaseOperation(binding.getBindingId(), "broker", moved.getOperationGeneration());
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

    private void holdStorage(String tenant, String wsId, RuntimeBindingRecord binding) {
        jdbc.update("UPDATE ma_storage_owner SET holder_id = 'holder', binding_id = ?, runtime_generation = ?,"
                        + " runtime_session_id = 'rt' WHERE tenant_id = ? AND storage_id = ?",
                binding.getBindingId(), binding.getGeneration(), tenant, wsId);
    }

    private RuntimeBindingRecord moveTo(RuntimeBindingRecord binding, RuntimeBindingRecord.State state, String operationOwner) {
        var claimed = bindingRepository.claimOperation(binding.getBindingId(), operationOwner, Duration.ofSeconds(30));
        var moved = bindingRepository.compareAndSet(claimed, claimed
                .withDrainRequested(state == RuntimeBindingRecord.State.DRAINING, Instant.now())
                .withState(state, claimed.getLease(), Instant.now()));
        assertThat(moved).isNotNull();
        return moved;
    }

    private void expectConfirmReattach(String tenant, String session, boolean offered) throws Exception {
        var action = jsonPath("$.actions.confirmReattach");
        mvc.perform(get("/v1/agents/sessions/{id}/recovery", session)
                        .header(TenantContextFilter.HEADER, tenant).principal(actor(tenant, "alice")))
                .andExpect(status().isOk())
                .andExpect(offered ? action.value(true) : action.doesNotExist());
    }

    private ResultActions confirm(String tenant, String session) throws Exception {
        return mvc.perform(post("/v1/agents/sessions/{id}/recovery/confirm-reattach", session)
                .header(TenantContextFilter.HEADER, tenant)
                .header("Idempotency-Key", "confirm-" + UUID.randomUUID().toString().substring(0, 8))
                .principal(actor(tenant, "alice"))
                .contentType(MediaType.APPLICATION_JSON).content("{}"));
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
