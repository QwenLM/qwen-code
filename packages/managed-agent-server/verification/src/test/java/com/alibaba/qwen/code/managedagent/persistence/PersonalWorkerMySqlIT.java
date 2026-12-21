package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.RelayRequest;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerNode;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerWorkspaceRepository.RegisteredPersonalWorkspace;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfSystemProperty;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * Real MySQL 8.4 strict-mode integration test for Personal NAT Worker schema
 * (Flyway V8), concurrent workspace registration, token generation fencing,
 * pairing cleanup, and encrypted relay storage (Thread #13).
 */
@EnabledIfSystemProperty(named = "mysql.url", matches = "jdbc:mysql://.*")
class PersonalWorkerMySqlIT {
    @Test
    void verifiesV8MigrationsConcurrentRegistrationEncryptedRelayAndCleanupOnRealMySql()
            throws Exception {
        try (IsolatedManagedSchemaMySqlTestDatabase db =
                new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(db.source());
            JdbcTemplate jdbc = new JdbcTemplate(db.source());
            DataSourceTransactionManager txManager = new DataSourceTransactionManager(db.source());
            ObjectMapper json = new ObjectMapper();
            String keyBase64 =
                    Base64.getEncoder()
                            .encodeToString(
                                    "0123456789abcdef0123456789abcdef"
                                            .getBytes(StandardCharsets.UTF_8));
            SecretProtector protector =
                    AesGcmSecretProtector.fromBase64("mysql-it-key", keyBase64, Map.of());
            ObjectProvider<SecretProtector> provider =
                    new ObjectProvider<>() {
                        @Override
                        public SecretProtector getObject(Object... args) {
                            return protector;
                        }

                        @Override
                        public SecretProtector getIfAvailable() {
                            return protector;
                        }

                        @Override
                        public SecretProtector getIfUnique() {
                            return protector;
                        }

                        @Override
                        public SecretProtector getObject() {
                            return protector;
                        }
                    };

            JdbcPersonalWorkerNodeStore nodeStore = new JdbcPersonalWorkerNodeStore(jdbc, json);
            JdbcPersonalWorkerPairingStore pairingStore = new JdbcPersonalWorkerPairingStore(jdbc);
            JdbcPersonalWorkerWorkspaceStore workspaceStore =
                    new JdbcPersonalWorkerWorkspaceStore(jdbc, json, txManager);
            JdbcPersonalWorkerRelayStore relayStore =
                    new JdbcPersonalWorkerRelayStore(jdbc, json, provider);

            String tenant = UUID.randomUUID().toString();
            String nodeId = "pwn_mysql_" + UUID.randomUUID().toString().substring(0, 8);
            long now = System.currentTimeMillis();
            nodeStore.insert(
                    new WorkerNode(
                            tenant,
                            "alice",
                            nodeId,
                            "MySQL Test Mac",
                            "a".repeat(64),
                            1L,
                            PersonalWorkerModels.NODE_ACTIVE,
                            PersonalWorkerModels.OFFLINE,
                            null,
                            null,
                            null,
                            1,
                            "0.31.0",
                            "darwin",
                            List.of("files/1"),
                            List.of("/Users/alice/work"),
                            0L,
                            0L,
                            0L,
                            now,
                            now));

            // Token generation fencing in recordHeartbeat.
            assertThat(
                            nodeStore.recordHeartbeat(
                                    tenant,
                                    nodeId,
                                    1L,
                                    "conn-mysql-1",
                                    "boot-1",
                                    "host-1",
                                    1,
                                    "0.31.0",
                                    "darwin",
                                    List.of("files/1"),
                                    List.of("/Users/alice/work"),
                                    now + 100L))
                    .isTrue();
            assertThat(
                            nodeStore.rotateToken(
                                    tenant, nodeId, 1L, "b".repeat(64), now + 200L))
                    .isTrue();
            assertThat(
                            nodeStore.recordHeartbeat(
                                    tenant,
                                    nodeId,
                                    1L,
                                    "conn-stale",
                                    "boot-1",
                                    "host-1",
                                    1,
                                    "0.31.0",
                                    "darwin",
                                    List.of("files/1"),
                                    List.of("/Users/alice/work"),
                                    now + 300L))
                    .isFalse();
            assertThat(nodeStore.isTokenGenerationActive(tenant, nodeId, 1L)).isFalse();
            assertThat(nodeStore.isTokenGenerationActive(tenant, nodeId, 2L)).isTrue();

            // 8 concurrent workspace registrations for the exact same canonical path -> zero 500, zero deadlock.
            int threads = 8;
            ExecutorService pool = Executors.newFixedThreadPool(threads);
            CountDownLatch ready = new CountDownLatch(threads);
            CountDownLatch start = new CountDownLatch(1);
            try {
                List<Future<RegisteredPersonalWorkspace>> futures = new ArrayList<>();
                for (int i = 0; i < threads; i++) {
                    Callable<RegisteredPersonalWorkspace> task =
                            () -> {
                                ready.countDown();
                                start.await(5, TimeUnit.SECONDS);
                                return workspaceStore.registerWorkspace(
                                        tenant,
                                        "alice",
                                        nodeId,
                                        "/Users/alice/work/concurrent-repo",
                                        "concurrent-repo",
                                        "darwin",
                                        "marker-concurrent",
                                        null);
                            };
                    futures.add(pool.submit(task));
                }
                assertThat(ready.await(5, TimeUnit.SECONDS)).isTrue();
                start.countDown();
                List<RegisteredPersonalWorkspace> results = new ArrayList<>();
                for (Future<RegisteredPersonalWorkspace> future : futures) {
                    results.add(future.get(15, TimeUnit.SECONDS));
                }
                assertThat(results.stream().map(RegisteredPersonalWorkspace::workspaceId).distinct())
                        .hasSize(1);
                assertThat(results.stream().filter(RegisteredPersonalWorkspace::created).count())
                        .isEqualTo(1L);
            } finally {
                pool.shutdownNow();
            }

            // Encrypted relay + negative status safe handling on strict INT UNSIGNED + payload scrub.
            String reqId = "req-mysql-" + UUID.randomUUID();
            assertThat(
                            relayStore.enqueueBounded(
                                    new RelayRequest(
                                            tenant,
                                            nodeId,
                                            reqId,
                                            "bind-mysql",
                                            1L,
                                            PersonalWorkerModels.KIND_RUNTIME_HTTP,
                                            "POST",
                                            "/internal/managed-runtime/v3/attest",
                                            Map.of("Authorization", "Bearer mysql-secret-tok"),
                                            "{\"secret\":\"mysql-req-secret\"}",
                                            PersonalWorkerModels.REQ_QUEUED,
                                            null,
                                            null,
                                            Map.of(),
                                            null,
                                            null,
                                            now + 60_000L,
                                            now,
                                            now),
                                    32))
                    .isTrue();
            List<RelayRequest> claimed =
                    relayStore.claimNext(tenant, nodeId, "conn-mysql-1", 4, now + 50L);
            assertThat(claimed).hasSize(1);
            assertThat(
                            relayStore.completeClaimed(
                                    tenant,
                                    nodeId,
                                    reqId,
                                    "conn-mysql-1",
                                    -7,
                                    Map.of("X-Resp", "enc:v1:literal"),
                                    "{\"resp\":\"mysql-resp-secret\"}",
                                    null,
                                    now + 100L))
                    .isTrue();
            Map<String, Object> rawRow =
                    jdbc.queryForMap(
                            "SELECT response_status, response_body, response_headers_json"
                                    + " FROM ma_personal_worker_request"
                                    + " WHERE tenant_id=? AND node_id=? AND request_id=?",
                            tenant,
                            nodeId,
                            reqId);
            assertThat(((Number) rawRow.get("response_status")).intValue()).isEqualTo(500);
            assertThat(String.valueOf(rawRow.get("response_body")))
                    .doesNotContain("mysql-resp-secret");
            RelayRequest loaded = relayStore.find(tenant, nodeId, reqId);
            assertThat(loaded.responseBody()).isEqualTo("{\"resp\":\"mysql-resp-secret\"}");
            assertThat(loaded.responseHeaders().get("X-Resp")).isEqualTo("enc:v1:literal");

            relayStore.scrubPayloads(tenant, nodeId, reqId, now + 150L);
            Map<String, Object> scrubbed =
                    jdbc.queryForMap(
                            "SELECT body_ciphertext, response_body FROM ma_personal_worker_request"
                                    + " WHERE tenant_id=? AND node_id=? AND request_id=?",
                            tenant,
                            nodeId,
                            reqId);
            assertThat(scrubbed.get("body_ciphertext")).isNull();
            assertThat(scrubbed.get("response_body")).isNull();

            // Oversized connectionId rejected rather than silently truncated/overflowing VARCHAR(64).
            assertThatThrownBy(
                            () ->
                                    relayStore.claimNext(
                                            tenant, nodeId, "x".repeat(65), 4, now + 200L))
                    .hasMessageContaining("connectionId");

            // Pairing cleanup batch delete.
            String pairingId = "pwp_" + UUID.randomUUID().toString().replace("-", "");
            pairingStore.insert(
                    new PersonalWorkerModels.PairingSession(
                            pairingId,
                            PersonalWorkerModels.PAIRING_DEVICE_CODE,
                            "c".repeat(64),
                            "d".repeat(64),
                            tenant,
                            "alice",
                            "Old Pairing",
                            "darwin",
                            "0.31.0",
                            1,
                            PersonalWorkerModels.PAIRING_EXPIRED,
                            null,
                            0,
                            100L,
                            100L,
                            100L));
            assertThat(pairingStore.deleteTerminatedBefore(200L, 50)).isEqualTo(1);
        }
    }
}
