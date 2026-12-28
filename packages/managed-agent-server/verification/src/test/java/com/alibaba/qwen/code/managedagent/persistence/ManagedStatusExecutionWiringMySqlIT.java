package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.HarnessDrainCommand;
import com.alibaba.qwen.code.managedagent.contracts.ops.ManagedOpsModels.TenantThrottleCommand;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.repository.ManagedUsageRollupRepository.RollupDelta;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Clock;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * Real MySQL 8.4 integration verification for multi-tenant status/ops schema,
 * InnoDB FOR UPDATE atomic tenant throttle admission under concurrency, hourly
 * usage rollup upserts, and Surface A/B JDBC queries.
 */
class ManagedStatusExecutionWiringMySqlIT {
    private static final ObjectMapper JSON = new ObjectMapper();

    private IsolatedManagedSchemaMySqlTestDatabase database;
    private JdbcTemplate jdbc;
    private TransactionTemplate transactions;
    private ManagedAgentStore agentStore;
    private ManagedOpsAuditStore opsAuditStore;
    private ManagedOpsQueryStore opsQueryStore;
    private ManagedUsageRollupStore rollupStore;
    private ManagedStatusQueryStore statusQueryStore;

    @BeforeEach
    void setUp() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        Flyway.configure()
                .dataSource(database.source())
                .locations(ManagedSchema.FLYWAY_LOCATION)
                .load()
                .migrate();
        jdbc = new JdbcTemplate(database.source());
        var txManager = new DataSourceTransactionManager(database.source());
        transactions = new TransactionTemplate(txManager);
        agentStore = new ManagedAgentStore(
                jdbc,
                JSON,
                Clock.systemUTC(),
                events -> {},
                null,
                new ManagedAgentProperties(),
                new SdkHarnessRules());
        opsAuditStore = new ManagedOpsAuditStore(jdbc, JSON);
        opsQueryStore = new ManagedOpsQueryStore(jdbc);
        rollupStore = new ManagedUsageRollupStore(jdbc);
        statusQueryStore = new ManagedStatusQueryStore(jdbc);
    }

    @AfterEach
    void tearDown() {
        if (database != null) {
            database.close();
        }
    }

    @Test
    void realMySqlConcurrentTurnAdmissionsRespectTenantThrottleAndAllStatusQueriesExecute() throws Exception {
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        String tenantId = "tenant-mysql-" + suffix;
        String actorId = "actor-mysql-" + suffix;
        String workspaceId = "ws-mysql-" + suffix;
        long now = Instant.now().toEpochMilli();
        int cap = 2;
        int workers = 6;

        String storageId = "stg-mysql-" + suffix;
        byte[] cfg = "cfg".getBytes(java.nio.charset.StandardCharsets.UTF_8);
        byte[] pol = "pol".getBytes(java.nio.charset.StandardCharsets.UTF_8);
        jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, registration_state,"
                        + " storage_kind, physical_id, registration_revision, registration_json,"
                        + " gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 'REGISTERED', 'LOCAL', ?, 1, '{}', ?, ?)",
                tenantId, storageId, "phys-" + storageId, now, now);
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                        + " storage_id, display_name, config_ref, policy_ref, state,"
                        + " workspace_kind, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 1, ?, 'MySQL Status WS', ?, ?, 'ACTIVE', 'ROOT', ?, ?)",
                tenantId, workspaceId, storageId, cfg, pol, now, now);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, 'OWNER')",
                tenantId, workspaceId, actorId);

        List<String> sessions = new ArrayList<>();
        for (int i = 0; i < workers; i++) {
            String sid = "sess-my-" + i + "-" + suffix;
            sessions.add(sid);
            jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, title, status,"
                            + " harness_boot_id, gmt_create, gmt_modified, creator_actor_key,"
                            + " owner_actor_key, owner_only, session_kind)"
                            + " VALUES (?, ?, 'qwen-code', 'MySQL Target', 'ACTIVE', 'boot-my', ?, ?, ?, ?, 0, 'PUBLIC')",
                    tenantId, sid, now, now, actorId, actorId);
            jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id,"
                            + " last_sequence, replay_floor_sequence, gmt_modified)"
                            + " VALUES (?, ?, 'SESSION', '', 0, 0, ?)",
                    tenantId, sid, now);
        }

        // Apply throttle cap = 2 and drain one harness on real MySQL.
        var throttle = transactions.execute(status -> opsAuditStore.recordTenantThrottle(
                new TenantThrottleCommand(
                        tenantId, cap, now + 600_000L, "mysql concurrency cap",
                        "idem-my-thr-" + suffix, "sre-mysql", "sha256:" + "a".repeat(64))));
        assertThat(throttle).isNotNull();
        assertThat(throttle.maxActiveTurns()).isEqualTo(cap);

        var drain = transactions.execute(status -> opsAuditStore.recordHarnessDrain(
                new HarnessDrainCommand(
                        "pod-my-" + suffix, true, "mysql rolling drain",
                        "idem-my-drn-" + suffix, "sre-mysql", "sha256:" + "b".repeat(64))));
        assertThat(drain).isNotNull();
        assertThat(opsAuditStore.isHarnessDraining("pod-my-" + suffix)).isTrue();

        CountDownLatch ready = new CountDownLatch(workers);
        CountDownLatch go = new CountDownLatch(1);
        AtomicInteger admitted = new AtomicInteger();
        AtomicInteger throttled = new AtomicInteger();
        List<String> admittedKeys = Collections.synchronizedList(new ArrayList<>());
        List<String> admittedSessions = Collections.synchronizedList(new ArrayList<>());
        ExecutorService pool = Executors.newFixedThreadPool(workers);
        try {
            List<Future<?>> futures = new ArrayList<>();
            for (int i = 0; i < workers; i++) {
                final int idx = i;
                final String sid = sessions.get(i);
                final String key = "idem-my-turn-" + idx + "-" + suffix;
                final String digest = "sha256:" + String.format("%064d", idx + 1);
                futures.add(pool.submit(() -> {
                    ready.countDown();
                    try {
                        assertThat(go.await(5, TimeUnit.SECONDS)).isTrue();
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                        throw new RuntimeException(interrupted);
                    }
                    try {
                        transactions.execute(status -> agentStore.insertTurnCommand(
                                tenantId, "SUBMIT_TURN", key, digest, sid,
                                List.of(Map.of("type", "text", "text", "hello-" + idx)),
                                digest, actorId));
                        admitted.incrementAndGet();
                        admittedKeys.add(key);
                        admittedSessions.add(sid);
                    } catch (ManagedAgentException ex) {
                        assertThat(ex.getStatus()).isEqualTo(429);
                        assertThat(ex.getCode()).isEqualTo("tenant_throttled");
                        throttled.incrementAndGet();
                    }
                }));
            }
            assertThat(ready.await(5, TimeUnit.SECONDS)).isTrue();
            go.countDown();
            for (Future<?> f : futures) {
                f.get(20, TimeUnit.SECONDS);
            }
        } finally {
            pool.shutdownNow();
        }

        assertThat(admitted.get()).isEqualTo(cap);
        assertThat(throttled.get()).isEqualTo(workers - cap);
        assertThat(opsAuditStore.countActiveTurnsForTenant(tenantId)).isEqualTo(cap);

        // Idempotent replay of an admitted key still succeeds while tenant is saturated.
        String replayKey = admittedKeys.getFirst();
        String replaySession = admittedSessions.getFirst();
        int idx = Integer.parseInt(replayKey.split("-")[3]);
        String replayDigest = "sha256:" + String.format("%064d", idx + 1);
        var replayed = transactions.execute(status -> agentStore.insertTurnCommand(
                tenantId, "SUBMIT_TURN", replayKey, replayDigest, replaySession,
                List.of(Map.of("type", "text", "text", "hello-" + idx)),
                replayDigest, actorId));
        assertThat(replayed).isNotNull();
        assertThat(replayed.replayed()).isTrue();
        assertThat(opsAuditStore.countActiveTurnsForTenant(tenantId)).isEqualTo(cap);

        // Exercise MySQL ON DUPLICATE KEY UPDATE on ma_usage_rollup_hourly.
        long hourBucket = (now / 3_600_000L) * 3_600_000L;
        String modelKey = "c".repeat(64);
        RollupDelta delta = new RollupDelta(
                tenantId, hourBucket, workspaceId, "", "main", modelKey, "qwen3-coder-plus",
                1L, 1L, 0L, 1200L, 400L, 600L, 1200L, 1L,
                180L, 1L, 900L, 1L, 400L, 180L, 900L,
                0L, 0L, 0L, 0L, 0L, 0L, 0L, 0L, 0L, now);
        rollupStore.upsertIncrement(delta);
        rollupStore.upsertIncrement(delta);
        var rows = rollupStore.queryRange(
                tenantId, actorId, List.of(workspaceId), hourBucket, hourBucket + 3_600_000L, null, null);
        assertThat(rows).hasSize(1);
        assertThat(rows.getFirst().requestsTotal()).isEqualTo(2L);
        assertThat(rows.getFirst().promptTokens()).isEqualTo(2400L);

        // Owner-only usage lives in a separate row and is invisible to other actors.
        String privateModelKey = "d".repeat(64);
        RollupDelta privateDelta = new RollupDelta(
                tenantId, hourBucket, workspaceId, actorId, "main", privateModelKey, "private-model",
                3L, 3L, 0L, 300L, 60L, 0L, 300L, 3L,
                150L, 3L, 300L, 3L, 60L, 150L, 300L,
                0L, 0L, 0L, 0L, 0L, 0L, 0L, 0L, 0L, now);
        rollupStore.upsertIncrement(privateDelta);
        rollupStore.upsertIncrement(privateDelta);
        var ownerRows = rollupStore.queryRange(
                tenantId, actorId, List.of(workspaceId), hourBucket, hourBucket + 3_600_000L, null, null);
        assertThat(ownerRows).hasSize(2);
        assertThat(ownerRows.stream().mapToLong(row -> row.requestsTotal()).sum()).isEqualTo(8L);
        var otherRows = rollupStore.queryRange(
                tenantId, "other-actor-" + suffix, List.of(workspaceId),
                hourBucket, hourBucket + 3_600_000L, null, null);
        assertThat(otherRows).hasSize(1);
        assertThat(otherRows.getFirst().requestsTotal()).isEqualTo(2L);
        assertThat(rollupStore.queryRange(
                tenantId, "other-actor-" + suffix, List.of(workspaceId),
                hourBucket, hourBucket + 3_600_000L, null, privateModelKey)).isEmpty();

        // Exercise Surface A & Surface B read queries on real MySQL 8.4.
        assertThat(statusQueryStore.listReadableWorkspaces(tenantId, actorId, workspaceId)).hasSize(1);
        String boundSession = admittedSessions.getFirst();
        byte[] sessionContextRef = JdbcManagedWorkspaceRegistry.descriptorRef("cfg", "pol")
                .getBytes(java.nio.charset.StandardCharsets.UTF_8);
        jdbc.update("UPDATE ma_session SET workspace_id = ?, workspace_generation = 1,"
                        + " workspace_storage_id = ?, cwd_relative = '.', context_config_ref = ?,"
                        + " context_revision = 1, workspace_config_ref = ?, workspace_policy_ref = ?"
                        + " WHERE tenant_id = ? AND session_id = ?",
                workspaceId, storageId, sessionContextRef, cfg, pol, tenantId, boundSession);
        jdbc.update("UPDATE ma_turn SET retry_count = 2 WHERE tenant_id = ? AND session_id = ?",
                tenantId, boundSession);
        var visibleSessions = statusQueryStore.listVisibleSessions(tenantId, actorId, List.of(workspaceId));
        assertThat(visibleSessions).hasSize(1);
        assertThat(visibleSessions.getFirst().sessionId()).isEqualTo(boundSession);
        assertThat(visibleSessions.getFirst().retryCount()).isEqualTo(2);
        jdbc.update("UPDATE ma_turn SET phase_timings_json = ?"
                        + " WHERE tenant_id = ? AND session_id = ?",
                "{\"claimWaitMs\":120,\"environmentProvisionMs\":480}", tenantId, boundSession);
        var phaseSamples = rollupStore.queryTurnPhaseSamples(
                tenantId, actorId, List.of(workspaceId),
                now - 3_600_000L, now + 3_600_000L, null);
        assertThat(phaseSamples).hasSize(1);
        assertThat(phaseSamples.getFirst().claimWaitMs()).isEqualTo(120L);
        assertThat(phaseSamples.getFirst().runtimeProvisionMs()).isEqualTo(480L);
        var visibleUsage = statusQueryStore.measureVisibleUsage(
                tenantId, actorId, List.of(workspaceId));
        assertThat(visibleUsage.workspaces()).isEqualTo(1L);
        assertThat(visibleUsage.activeSessions()).isEqualTo(1L);
        assertThat(visibleUsage.concurrentTurns()).isGreaterThanOrEqualTo(1L);
        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id,"
                        + " kind, schema_version, byte_length, sha256, storage_kind, state, gmt_create)"
                        + " VALUES (?, NULL, ?, ?, 'artifact/1', 1, 700, ?, 'MYSQL_INLINE',"
                        + " 'REFERENCED', ?)",
                tenantId, boundSession, "res-live-" + suffix, "c".repeat(64), now);
        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id,"
                        + " kind, schema_version, byte_length, sha256, storage_kind, state, gmt_create)"
                        + " VALUES (?, ?, ?, ?, 'artifact/1', 1, 500, ?, 'MYSQL_INLINE',"
                        + " 'COLLECTED', ?)",
                tenantId, workspaceId, boundSession, "res-collected-" + suffix, "d".repeat(64), now);
        assertThat(statusQueryStore.measureVisibleUsage(
                tenantId, actorId, List.of(workspaceId)).storageBytes()).isEqualTo(700L);
        var cluster = opsQueryStore.queryClusterStoreSummary();
        assertThat(cluster.activeTurns()).isGreaterThanOrEqualTo(cap);
        assertThat(cluster.drainingHarnesses()).isGreaterThanOrEqualTo(1L);
        assertThat(cluster.activeTenantThrottles()).isGreaterThanOrEqualTo(1L);
        assertThat(opsQueryStore.queryHarnessFleet().instances()).isNotNull();
        assertThat(opsQueryStore.queryRecoveryInbox(null, 20).bindings()).isNotNull();
        assertThat(opsQueryStore.queryTopTenants("turns", 10)).isNotEmpty();
        assertThat(opsQueryStore.queryQueuesSummary().operationsByState()).isNotNull();
    }

    @Test
    void realMySqlLegacyReceiptPlanFillIsAtomicAndDeleteGuardPreservesPlan() throws Exception {
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        String tenantId = "tenant-receipt-" + suffix;
        String actorId = "actor-receipt-" + suffix;
        String channelId = "ch-receipt-" + suffix;
        String key = "idem-receipt-" + suffix;
        long now = Instant.now().toEpochMilli();
        String digest = ManagedSchemaKeys.key(
                "status-channel-batch-retry", tenantId, channelId, "auto");
        assertThat(statusQueryStore.tryReserveDeliveryRetryReceipt(
                tenantId, actorId, channelId, key, digest, null, now)).isTrue();

        String planA = "{\"result\":null,\"targetDeliveryIds\":[\"del-a\"]}";
        String planB = "{\"result\":null,\"targetDeliveryIds\":[\"del-b\"]}";
        CountDownLatch ready = new CountDownLatch(2);
        CountDownLatch go = new CountDownLatch(1);
        ExecutorService pool = Executors.newFixedThreadPool(2);
        try {
            Future<Boolean> first = pool.submit(() -> {
                ready.countDown();
                go.await();
                return statusQueryStore.fillPendingDeliveryRetryReceiptResultIfAbsent(
                        tenantId, actorId, channelId, key, digest, planA, now + 1);
            });
            Future<Boolean> second = pool.submit(() -> {
                ready.countDown();
                go.await();
                return statusQueryStore.fillPendingDeliveryRetryReceiptResultIfAbsent(
                        tenantId, actorId, channelId, key, digest, planB, now + 1);
            });
            assertThat(ready.await(5, TimeUnit.SECONDS)).isTrue();
            go.countDown();
            boolean firstUpdated = first.get(10, TimeUnit.SECONDS);
            boolean secondUpdated = second.get(10, TimeUnit.SECONDS);
            assertThat(firstUpdated ^ secondUpdated).isTrue();
        } finally {
            go.countDown();
            pool.shutdownNow();
        }

        var stored = statusQueryStore.findDeliveryRetryReceipt(tenantId, channelId, key)
                .orElseThrow();
        assertThat(stored.resultJson()).isIn(planA, planB);
        statusQueryStore.deletePendingDeliveryRetryReceipt(tenantId, channelId, key);
        var afterDelete = statusQueryStore.findDeliveryRetryReceipt(tenantId, channelId, key)
                .orElseThrow();
        assertThat(afterDelete.resultJson()).isEqualTo(stored.resultJson());
        assertThat(statusQueryStore.fillPendingDeliveryRetryReceiptResultIfAbsent(
                tenantId, actorId, channelId, key, digest,
                "{\"result\":null,\"targetDeliveryIds\":[\"del-c\"]}", now + 2)).isFalse();
    }
}
