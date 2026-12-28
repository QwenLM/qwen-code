package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.repository.HostedCleanupDebtStore.CleanupDebt;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

/** Real-MySQL concurrency verification for shared Hosted cleanup claim leases and backoff. */
class CleanupDebtStoreMySqlIT {
    private static final String TENANT = "tenant-cleanup-mysql";
    private static final String WORKSPACE = "workspace-cleanup-mysql";

    private IsolatedManagedSchemaMySqlTestDatabase database;
    private ManagedSchemaJdbcTemplate jdbc;
    private JdbcHostedCleanupDebtStore store;

    @BeforeEach
    void setup() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        ManagedSchema.initialize(database.source());
        jdbc = new ManagedSchemaJdbcTemplate(database.source());
        store = new JdbcHostedCleanupDebtStore(jdbc);
    }

    @AfterEach
    void tearDown() {
        if (database != null) {
            database.close();
        }
    }

    @Test
    void concurrentReplicasClaimColdStartAndExpiredDebtsWithoutDeadlock() throws Exception {
        String session = "session-" + UUID.randomUUID();
        String prompt = UUID.randomUUID().toString();
        seedDebt(session, prompt);
        CleanupDebt debt = store.findOwed(10, -1, "").debts().getFirst();

        // Cold-start race across 4 replicas: exactly one inserts and claims without deadlock.
        assertThat(raceClaims(debt, 4)).isEqualTo(1);
        assertThat(new JdbcHostedCleanupDebtStore(jdbc).findOwed(10, -1, "").debts()).isEmpty();

        // Shared backoff increments across replicas.
        assertThat(store.recordFailure(debt, 10_000, 300_000)).isEqualTo(1);
        assertThat(new JdbcHostedCleanupDebtStore(jdbc).recordFailure(debt, 10_000, 300_000)).isEqualTo(2);

        // Expired lease race across 4 replicas: exactly one wins the conditional UPDATE without deadlock.
        jdbc.update("UPDATE ma_hosted_cleanup_retry SET claim_lease_until = 1 WHERE tenant_id = ? AND owner_ref = ?",
                TENANT, ManagedSchemaKeys.identity(debt.ownerKey()));
        assertThat(raceClaims(debt, 4)).isEqualTo(1);

        // Session retirement deletes residual retry rows cleanly.
        var transactions = new TransactionTemplate(new DataSourceTransactionManager(database.source()));
        jdbc.update("UPDATE ma_session SET retired_at = 1 WHERE tenant_id = ? AND session_id = ?", TENANT, session);
        jdbc.update("INSERT INTO ma_session_head (tenant_id, workspace_id, session_id, harness_session_id,"
                        + " head_kind, state, writer_generation, journal_revision, committed_sequence,"
                        + " activation_epoch, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, 'MANAGED_SESSION', 'DELETED', 1, 0, 0, 0, 1, 1)",
                TENANT, WORKSPACE, session, session);
        Boolean cleaned = transactions.execute(status -> {
            boolean progress = false;
            while (ManagedSessionRetirementStore.deleteOwnerBatch(jdbc, TENANT, session, 16)) {
                progress = true;
            }
            return progress;
        });
        assertThat(cleaned).isTrue();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_hosted_cleanup_retry WHERE tenant_id = ?",
                Integer.class, TENANT)).isZero();
    }

    private int raceClaims(CleanupDebt debt, int threads) throws Exception {
        var ready = new CountDownLatch(threads);
        var start = new CountDownLatch(1);
        var pool = Executors.newFixedThreadPool(threads);
        try {
            List<Future<Boolean>> futures = new ArrayList<>();
            for (int index = 0; index < threads; index++) {
                futures.add(pool.submit(() -> {
                    var replica = new JdbcHostedCleanupDebtStore(jdbc);
                    ready.countDown();
                    if (!start.await(5, TimeUnit.SECONDS)) {
                        throw new IllegalStateException("claim race did not start");
                    }
                    return replica.claim(debt, 30_000);
                }));
            }
            assertThat(ready.await(5, TimeUnit.SECONDS)).isTrue();
            start.countDown();
            int winners = 0;
            for (var future : futures) {
                if (Boolean.TRUE.equals(future.get(10, TimeUnit.SECONDS))) {
                    winners++;
                }
            }
            return winners;
        } finally {
            start.countDown();
            pool.shutdownNow();
        }
    }

    private void seedDebt(String session, String prompt) {
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified)"
                + " VALUES (?, ?, 'qwen-code', 1, 1)", TENANT, session);
        String resourceId = "cleanup-" + UUID.randomUUID();
        byte[] body = ("{\"v\":1,\"sessionKey\":{\"tenantId\":\"" + TENANT + "\",\"workspaceId\":\""
                + WORKSPACE + "\",\"sessionId\":\"" + session + "\"},\"promptId\":\"" + prompt
                + "\",\"runtimeSessionId\":\"" + prompt + "\",\"bindingId\":\"binding\","
                + "\"generation\":\"1\",\"workspaceGeneration\":\"1\","
                + "\"fileHistoryTurnId\":\"" + prompt + "\"}")
                .getBytes(StandardCharsets.UTF_8);
        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id, kind,"
                        + " schema_version, byte_length, sha256, storage_kind, inline_bytes, state, gmt_create)"
                        + " VALUES (?, ?, ?, ?, 'hosted-turn-cleanup', 1, ?, 'd', 'MYSQL_INLINE', ?,"
                        + " 'REFERENCED', 1)",
                TENANT, WORKSPACE, session, resourceId, body.length, body);
        jdbc.update("INSERT INTO ma_resource_ref (owner_kind, owner_ref, owner_revision, tenant_id,"
                        + " workspace_id, session_id, journal_revision, resource_id, gmt_create, runtime_binding_id)"
                        + " VALUES ('HOSTED_CLEANUP', ?, 1, ?, ?, ?, 1, ?, 1, ?)",
                ManagedSchemaKeys.identity(ManagedIdentityRefs.ref(
                        ManagedIdentityRefs.OWNER_REF_BYTES, "hosted-cleanup", prompt)),
                TENANT, WORKSPACE, session, resourceId, "binding-" + UUID.randomUUID());
    }
}
