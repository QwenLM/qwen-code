package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AuthorizeLifecycleRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.WriterGrant;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionPolicyStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.CompleteCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.HeartbeatCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportedTurn;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.Phase;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.PublicBatchCommand;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.session.HarnessWorkPoll;
import com.alibaba.qwen.code.managedagent.session.SessionImportCoordinator;
import com.alibaba.qwen.code.managedagent.session.SessionImportService;
import com.alibaba.qwen.code.managedagent.session.SessionImportService.InitiateRequest;
import com.alibaba.qwen.code.managedagent.session.SessionImportService.StartPart;
import com.alibaba.qwen.code.managedagent.session.SessionImportService.StartRequest;
import com.alibaba.qwen.code.managedagent.session.SessionImportServiceTest.InMemoryMultipartObjectStore;
import com.alibaba.qwen.code.managedagent.session.SessionImportStagingGc;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;

import javax.sql.DataSource;

import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;

/**
 * Real MySQL 8.4 integration tests for Phase 3B Session import orchestration:
 * {@code hasDueImports}, {@code FOR UPDATE SKIP LOCKED} multi-poller claiming,
 * {@code authorizeResourceWrite} lease fencing under {@code READ-COMMITTED},
 * multipart assembly + completion, and staging GC.
 */
@Execution(ExecutionMode.SAME_THREAD)
class SessionImportCoordinatorMySqlIT {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String TENANT = "mysql-imp-coord";
    private static final String ACTOR = "actor-mysql";
    private static final String WORKSPACE = "default-ws";

    @RegisterExtension
    static final ManagedSchemaMySqlDatabase database = new ManagedSchemaMySqlDatabase();

    @Test
    void fullControlPlaneFlowConcurrentClaimSkipLockedAndResourceWriteFencingOnMySql() throws Exception {
        DataSource dataSource = database.initializedSource();
        JdbcTemplate jdbc = new JdbcTemplate(dataSource);
        var txManager = new DataSourceTransactionManager(dataSource);

        var properties = new ManagedAgentProperties();
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setBaseUrl("http://127.0.0.1:8080");
        properties.getSessionStore().setWorkspaceId(WORKSPACE);
        properties.getSessionStore().setBindingKey("0123456789abcdef0123456789abcdef");
        properties.getSessionResources().setEnabled(true);
        properties.getSessionImport().setEnabled(true);
        properties.getSessionImport().setSinglePutMaxBytes(1024L);
        properties.getSessionImport().setPartSizeBytes(1024);
        properties.getSessionImport().setMaxImportBytes(16 * 1024L);
        properties.getSessionImport().setLeaseDuration(Duration.ofSeconds(60));
        properties.getSessionImport().setRetryDelay(Duration.ZERO);

        var objects = new InMemoryMultipartObjectStore();
        var importStore = new JdbcSessionImportStore(jdbc, txManager, JSON, objects, properties);
        var credentials = new WriterCredentialPolicy(properties);
        var sessionStore = new JdbcManagedSessionStore(
                jdbc, null, null, null, null, null, objects, null, null, credentials, properties, txManager);
        var stagingGc = new SessionImportStagingGc(importStore, providerOf(objects), properties, JSON);
        var coordinator = new SessionImportCoordinator(
                importStore, providerOf(objects), providerOf(null), providerOf(sessionStore),
                credentials, properties, JSON, providerOf(stagingGc));
        var service = new SessionImportService(
                importStore, providerOf(objects), mock(ManagedWorkspaceRegistry.class),
                providerOf(null), mock(SessionPolicyStore.class), mock(HarnessConnector.class),
                properties, new RequestDigests(), JSON, providerOf(coordinator), providerOf(stagingGc), txManager);

        assertThat(importStore.hasDueImports()).isFalse();

        // 1) Multipart initiate + upload + start.
        byte[] part1 = new byte[1024];
        byte[] part2 = new byte[512];
        Arrays.fill(part1, (byte) 'X');
        Arrays.fill(part2, (byte) 'Y');
        byte[] full = new byte[part1.length + part2.length];
        System.arraycopy(part1, 0, full, 0, part1.length);
        System.arraycopy(part2, 0, full, part1.length, part2.length);
        String sha256 = DigestUtils.sha256Hex(full);

        var initiated = service.initiate(TENANT, ACTOR, "mysql-idem-1", new InitiateRequest(
                "qwen-code", "1", "MySQL Import", null, null, null,
                SessionImportService.SOURCE_FORMAT_V1, full.length, sha256, null));
        String importId = initiated.view().importId();
        var record = importStore.findById(TENANT, importId).orElseThrow();
        JsonNode reqNode = JSON.readTree(record.requestJson());
        String stagingKey = reqNode.path("stagingKey").asText();
        String uploadId = reqNode.path("multipartUploadId").asText();
        objects.putPart(stagingKey, uploadId, 1, part1, "etag-1");
        objects.putPart(stagingKey, uploadId, 2, part2, "etag-2");

        service.start(TENANT, ACTOR, importId, new StartRequest(List.of(
                new StartPart(1, "etag-1"), new StartPart(2, "etag-2")), sha256));
        assertThat(importStore.hasDueImports()).isTrue();

        // 2) Two pollers race to claim the same due import under MySQL FOR UPDATE SKIP LOCKED.
        ExecutorService pool = Executors.newFixedThreadPool(2);
        List<HarnessWorkPoll.RequestItem> claimedItems = new ArrayList<>();
        try {
            CyclicBarrier barrier = new CyclicBarrier(2);
            Future<List<HarnessWorkPoll.RequestItem>> f1 = pool.submit(() -> {
                barrier.await(10, TimeUnit.SECONDS);
                return coordinator.claimForPoll("pod-1", "boot-1", 2);
            });
            Future<List<HarnessWorkPoll.RequestItem>> f2 = pool.submit(() -> {
                barrier.await(10, TimeUnit.SECONDS);
                return coordinator.claimForPoll("pod-2", "boot-2", 2);
            });
            claimedItems.addAll(f1.get(15, TimeUnit.SECONDS));
            claimedItems.addAll(f2.get(15, TimeUnit.SECONDS));
        } finally {
            pool.shutdownNow();
        }
        assertThat(claimedItems).hasSize(1);
        JsonNode dispatch = JSON.readTree(claimedItems.getFirst().body());
        long gen = dispatch.path("claimGeneration").asLong();
        String sessionId = dispatch.path("sessionId").asText();
        String bootId = dispatch.path("store").path("writerId").asText();
        String importToken = "Bearer " + dispatch.path("importToken").asText();
        String writerToken = dispatch.path("store").path("writerToken").asText();
        assertThat(importStore.hasDueImports()).isFalse();

        // 3) Range source read + heartbeat callback.
        var opened = coordinator.openSource(TENANT, importId, gen, importToken,
                new SessionImportCoordinator.ByteRange(1020L, 1029L));
        try (InputStream in = opened.stream()) {
            assertThat(new String(in.readAllBytes(), StandardCharsets.UTF_8)).isEqualTo("XXXXYYYYYY");
        }
        var hb = coordinator.heartbeat(TENANT, importId, gen, WORKSPACE, importToken,
                new HeartbeatCommand(Phase.INGESTING_JOURNAL, full.length, full.length, 1, 1, 0));
        assertThat(hb.cancelled()).isFalse();

        // 4) Resource write lease fencing on real MySQL 8.4 READ-COMMITTED.
        RuntimeLifecycleAuthority liveAuth = new RuntimeLifecycleAuthority(importId, gen);
        RuntimeLifecycleAuthority staleAuth = new RuntimeLifecycleAuthority(importId, gen + 1);
        WriterGrant grant = sessionStore.acquireWriter(TENANT, sessionId, writerToken,
                new AcquireWriterRequest(WORKSPACE, bootId, 60_000L), liveAuth);
        var authReq = new AuthorizeLifecycleRequest(WORKSPACE, bootId, grant.writerGeneration());

        assertThatThrownBy(() -> sessionStore.authorizeResourceWrite(TENANT, sessionId, writerToken, authReq, null))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("managed_session_not_writable"));
        assertThatThrownBy(() -> sessionStore.authorizeResourceWrite(TENANT, sessionId, writerToken, authReq, staleAuth))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("workspace_lifecycle_claim_fenced"));
        sessionStore.authorizeResourceWrite(TENANT, sessionId, writerToken, authReq, liveAuth);

        // Seal & complete -> staging object cleaned on MySQL.
        sessionStore.sealWriter(TENANT, sessionId, writerToken,
                new SealWriterRequest(WORKSPACE, bootId, grant.writerGeneration()), liveAuth);
        coordinator.complete(TENANT, importId, gen, WORKSPACE, importToken, new CompleteCommand(
                sha256, full.length, "MySQL Import", "auto", 1, 0, "full_history",
                0L, null, JSON.createObjectNode().put("hotTurns", 1)));

        var finished = service.get(TENANT, ACTOR, importId);
        assertThat(finished.state()).isEqualTo("succeeded");
        assertThat(finished.sessionId()).isEqualTo(sessionId);
        assertThat(objects.blobs).doesNotContainKey(stagingKey);
        assertThat(importStore.findStagingCleanupCandidates(10)).isEmpty();
    }

    @Test
    void leaseExpiryReclaimAndSupersededGenerationCallbackReplayOnMySql() throws Exception {
        DataSource dataSource = database.initializedSource();
        JdbcTemplate jdbc = new JdbcTemplate(dataSource);
        var txManager = new DataSourceTransactionManager(dataSource);

        var properties = new ManagedAgentProperties();
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setBaseUrl("http://127.0.0.1:8080");
        properties.getSessionStore().setWorkspaceId(WORKSPACE);
        properties.getSessionStore().setBindingKey("0123456789abcdef0123456789abcdef");
        properties.getSessionImport().setEnabled(true);
        properties.getSessionImport().setLeaseDuration(Duration.ofSeconds(60));
        properties.getSessionImport().setRetryDelay(Duration.ZERO);
        properties.getSessionImport().setMaxAttempts(3);

        var objects = new InMemoryMultipartObjectStore();
        var importStore = new JdbcSessionImportStore(jdbc, txManager, JSON, objects, properties);
        var credentials = new WriterCredentialPolicy(properties);
        var stagingGc = new SessionImportStagingGc(importStore, providerOf(objects), properties, JSON);
        var coordinator = new SessionImportCoordinator(
                importStore, providerOf(objects), providerOf(null), providerOf(null),
                credentials, properties, JSON, providerOf(stagingGc));
        var service = new SessionImportService(
                importStore, providerOf(objects), mock(ManagedWorkspaceRegistry.class),
                providerOf(null), mock(SessionPolicyStore.class), mock(HarnessConnector.class),
                properties, new RequestDigests(), JSON, providerOf(coordinator), providerOf(stagingGc), txManager);

        byte[] payload = "{\"type\":\"user\"}\n".getBytes(StandardCharsets.UTF_8);
        String sha256 = DigestUtils.sha256Hex(payload);
        var initiated = service.initiate(TENANT, ACTOR, "mysql-idem-lease-1", new InitiateRequest(
                "qwen-code", "1", "MySQL Lease Recovery", null, null, null,
                SessionImportService.SOURCE_FORMAT_V1, payload.length, sha256, null));
        String importId = initiated.view().importId();
        String stagingKey = JSON.readTree(importStore.findById(TENANT, importId).orElseThrow().requestJson())
                .path("stagingKey").asText();
        objects.putIfAbsent(stagingKey, payload);
        service.start(TENANT, ACTOR, importId, new StartRequest(List.of(), sha256));

        // 1) Claim gen-1 and expire its lease in MySQL.
        var claim1 = coordinator.claimForPoll("pod-1", "boot-1", 1);
        assertThat(claim1).hasSize(1);
        JsonNode dispatch1 = JSON.readTree(claim1.getFirst().body());
        long gen1 = dispatch1.path("claimGeneration").asLong();
        String sessionId = dispatch1.path("sessionId").asText();
        String gen1Token = "Bearer " + dispatch1.path("importToken").asText();
        assertThat(gen1).isEqualTo(1L);

        jdbc.update("UPDATE ma_operation SET claim_until = 1 WHERE tenant_id = ? AND operation_id = ?",
                TENANT, importId);
        assertThat(importStore.hasDueImports()).isTrue();

        // 2) Re-claim under MySQL yields gen-2 with a new dispatch requestId.
        var claim2 = coordinator.claimForPoll("pod-2", "boot-2", 1);
        assertThat(claim2).hasSize(1);
        assertThat(claim2.getFirst().requestId()).isEqualTo("impdisp_" + importId + "_2");
        JsonNode dispatch2 = JSON.readTree(claim2.getFirst().body());
        long gen2 = dispatch2.path("claimGeneration").asLong();
        String gen2Token = "Bearer " + dispatch2.path("importToken").asText();
        assertThat(gen2).isEqualTo(2L);

        // 3) Replay validly-signed gen-1 token against all five callback paths -> 409 import_claim_superseded.
        assertThatThrownBy(() -> coordinator.openSource(TENANT, importId, gen1, gen1Token, null))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("import_claim_superseded"));
        assertThatThrownBy(() -> coordinator.heartbeat(TENANT, importId, gen1, WORKSPACE, gen1Token,
                new HeartbeatCommand(Phase.INDEXING, 1L, payload.length, 0, 1, 0)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("import_claim_superseded"));
        var staleBatch = new PublicBatchCommand(
                0,
                List.of(new ImportedTurn(0, "turn_stale_mysql", "imp_" + "f".repeat(24) + "_000001",
                        List.of(Map.of("type", "text", "text", "stale")), "COMPLETED", 1000L, 1010L)),
                List.of(), Map.of());
        assertThatThrownBy(() -> coordinator.commitPublicBatch(
                TENANT, importId, gen1, WORKSPACE, gen1Token, staleBatch))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("import_claim_superseded"));
        assertThatThrownBy(() -> coordinator.complete(TENANT, importId, gen1, WORKSPACE, gen1Token,
                new CompleteCommand(sha256, payload.length, "Stale", "auto", 0, 0, "empty",
                        0L, null, JSON.createObjectNode())))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("import_claim_superseded"));
        assertThatThrownBy(() -> coordinator.fail(TENANT, importId, gen1, WORKSPACE, gen1Token,
                "stale_fail", "zombie", false, null))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("import_claim_superseded"));

        // Mismatched gen-1 token presented for gen-2 -> 403 import_credential_invalid.
        assertThatThrownBy(() -> coordinator.heartbeat(TENANT, importId, gen2, WORKSPACE, gen1Token,
                new HeartbeatCommand(Phase.INDEXING, 1L, payload.length, 0, 1, 0)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("import_credential_invalid"));

        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                Integer.class, TENANT, sessionId)).isZero();
        assertThat(jdbc.queryForObject("SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, TENANT, sessionId)).isEqualTo("IMPORTING");

        // 4) Live gen-2 completes cleanly with report.diagnostics surfaced and cleans staging.
        JsonNode reportWithDiag = JSON.readTree(
                "{\"hotBoundaryKind\":\"full_history\",\"diagnostics\":[{\"code\":\"skipped_malformed_line\",\"count\":1}]}");
        coordinator.complete(TENANT, importId, gen2, WORKSPACE, gen2Token,
                new CompleteCommand(sha256, payload.length, "Recovered Gen2", "auto", 0, 0, "full_history",
                        0L, null, reportWithDiag));
        var completedView = service.get(TENANT, ACTOR, importId);
        assertThat(completedView.state()).isEqualTo("succeeded");
        assertThat(completedView.diagnostics()).hasSize(1);
        assertThat(completedView.diagnostics().get(0).path("code").asText()).isEqualTo("skipped_malformed_line");
        assertThat(objects.blobs).doesNotContainKey(stagingKey);

        // 5) Undelivered dispatch restores attempt_count on MySQL while keeping claim_generation monotonic.
        var undelivInit = service.initiate(TENANT, ACTOR, "mysql-idem-undeliv-1", new InitiateRequest(
                "qwen-code", "1", "MySQL Undelivered", null, null, null,
                SessionImportService.SOURCE_FORMAT_V1, payload.length, sha256, null));
        String undelivId = undelivInit.view().importId();
        String undelivKey = JSON.readTree(importStore.findById(TENANT, undelivId).orElseThrow().requestJson())
                .path("stagingKey").asText();
        objects.putIfAbsent(undelivKey, payload);
        service.start(TENANT, ACTOR, undelivId, new StartRequest(List.of(), sha256));
        var firstClaim = coordinator.claimForPoll("pod-1", "boot-1", 1);
        assertThat(firstClaim).hasSize(1);
        coordinator.onUndelivered("pod-1", "boot-1", firstClaim);
        var released = importStore.findById(TENANT, undelivId).orElseThrow();
        assertThat(released.state()).isEqualTo("PENDING");
        assertThat(released.attemptCount()).isZero();
        assertThat(released.claimGeneration()).isEqualTo(1L);
        var secondClaim = coordinator.claimForPoll("pod-2", "boot-2", 1);
        assertThat(secondClaim).hasSize(1);
        assertThat(secondClaim.getFirst().requestId()).isEqualTo("impdisp_" + undelivId + "_2");
        assertThat(importStore.findById(TENANT, undelivId).orElseThrow().attemptCount()).isEqualTo(1);
    }

    private static <T> ObjectProvider<T> providerOf(T instance) {
        return new ObjectProvider<>() {
            @Override
            public T getObject(Object... args) {
                return instance;
            }

            @Override
            public T getIfAvailable() {
                return instance;
            }

            @Override
            public T getIfUnique() {
                return instance;
            }

            @Override
            public T getObject() {
                return instance;
            }
        };
    }
}
