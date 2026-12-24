package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.MySqlLockProbe;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Reply;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

/** Runs the holder request cases against the real canonical MySQL schema. */
@Execution(ExecutionMode.SAME_THREAD)
public class HarnessRequestStoreMySqlIT extends HarnessRequestStoreTest {
    @RegisterExtension
    static final ManagedSchemaMySqlDatabase database = new ManagedSchemaMySqlDatabase();

    @Override
    protected DataSource source() {
        return database.initializedSource();
    }

    @Test
    void eachDeliveryQueryReadsItsIndexInIdOrderOnMySql() {
        session("backlog");
        var owner = assign("backlog", "pod-a", "boot-a");
        String seed = "INSERT INTO ma_harness_request (tenant_id, request_id, session_id, placement_epoch,"
                + " holder_boot_id, method, path, headers_json, state, deadline, timeout_millis, is_turn_start,"
                + " gmt_create, gmt_modified) WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n"
                + " WHERE i < 800) SELECT ?, CONCAT(?, i), ?, ?, ?, 'POST', '/relay', '{}', 'PENDING',"
                + " " + ManagedSchemaTime.SQL_NOW + " + 600000, ?, i % 2, 1, 1 FROM n";
        jdbc.update(seed, owner.tenantId(), "addressed-", owner.sessionId(), owner.epoch(), owner.bootId(), 30_000);
        jdbc.update(seed, owner.tenantId(), "unaddressed-", null, 0, null, null);
        jdbc.execute("ANALYZE TABLE ma_harness_request");

        // A poll without a Turn limit, and Session-free work, take any kind oldest first; a limited poll's
        // two passes each take one kind. None may read the whole backlog and sort it.
        String due = "SELECT id FROM ma_harness_request WHERE state = 'PENDING' AND deadline > "
                + ManagedSchemaTime.SQL_NOW;
        assertThat(plan(due + " AND holder_boot_id = 'boot-a' ORDER BY id LIMIT 100"))
                .contains("idx_ma_harness_request_delivery").doesNotContain("Sort");
        assertThat(plan(due + " AND holder_boot_id IS NULL ORDER BY id LIMIT 8"))
                .contains("idx_ma_harness_request_delivery").doesNotContain("Sort");
        assertThat(plan(due + " AND holder_boot_id = 'boot-a' AND is_turn_start = 1 ORDER BY id LIMIT 100"))
                .contains("idx_ma_harness_request_turn_delivery").doesNotContain("Sort");
        assertThat(plan(due + " AND holder_boot_id = 'boot-a' AND is_turn_start = 0 ORDER BY id LIMIT 100"))
                .contains("idx_ma_harness_request_turn_delivery").doesNotContain("Sort");
    }

    @Test
    void returningOrAnsweringAnItemLocksNoDeliveryIndexEntryOnMySql() {
        session("answering");
        var owner = assign("answering", "pod-a", "boot-a");
        // Enough answered items for an intersection of the business key and the delivery index to look cheapest.
        jdbc.update("INSERT INTO ma_harness_request (tenant_id, request_id, session_id, placement_epoch,"
                + " holder_boot_id, method, path, headers_json, state, delivered_at, reply_status, deadline,"
                + " timeout_millis, gmt_create, gmt_modified) WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL"
                + " SELECT i + 1 FROM n WHERE i < 800) SELECT ?, CONCAT('answered-', i), ?, ?, ?, 'POST', '/relay',"
                + " '{}', 'ANSWERED', 1, 200, " + ManagedSchemaTime.SQL_NOW + " + 600000, 30000, 1, 1 FROM n",
                owner.tenantId(), owner.sessionId(), owner.epoch(), owner.bootId());
        jdbc.execute("ANALYZE TABLE ma_harness_request");
        tx.executeWithoutResult(status -> requests.enqueue(owner, "live", exchange("/relay"), 60_000));

        var returned = tx.execute(status -> requests.deliver("boot-a", 32, 16L << 20, null));
        assertThat(returned).hasSize(1);
        tx.executeWithoutResult(status -> {
            requests.undeliver("boot-a", returned);
            assertThat(deliveryIndexLocks()).isZero();
        });
        var answered = tx.execute(status -> requests.deliver("boot-a", 32, 16L << 20, null));
        assertThat(answered).hasSize(1);
        tx.executeWithoutResult(status -> {
            assertThat(requests.reply(owner.tenantId(), "live", "boot-a", new Reply(200, Map.of(), null))).isTrue();
            assertThat(deliveryIndexLocks()).isZero();
        });
    }

    private int deliveryIndexLocks() {
        return jdbc.queryForObject("SELECT COUNT(*) FROM performance_schema.data_locks"
                + " WHERE THREAD_ID = PS_CURRENT_THREAD_ID() AND INDEX_NAME = 'idx_ma_harness_request_delivery'",
                Integer.class);
    }

    private String plan(String query) {
        return String.join("\n", jdbc.queryForList("EXPLAIN FORMAT=TREE " + query, String.class));
    }

    @Test
    void sweepSkipsLockedSessionsWithoutWaitingOnMySql() throws Exception {
        session("locked-session");
        session("unlocked-session");
        var lockedOwner = assign("locked-session", "pod-a", "boot-a");
        var unlockedOwner = assign("unlocked-session", "pod-b", "boot-b");
        tx.executeWithoutResult(status -> {
            requests.enqueue(lockedOwner, "locked-old", exchange("/relay"), 60_000);
            requests.enqueue(unlockedOwner, "unlocked-old", exchange("/relay"), 60_000);
        });
        long expired = JdbcHarnessPlacementStore.now(jdbc) - JdbcHarnessRequestStore.RETENTION_MILLIS - 1_000;
        jdbc.update("UPDATE ma_harness_request SET deadline = ?", expired);

        String schema = jdbc.queryForObject("SELECT DATABASE()", String.class);
        TransactionTemplate readCommittedTx = new TransactionTemplate(
                new DataSourceTransactionManager(database.source()));
        readCommittedTx.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
        CountDownLatch holderLocked = new CountDownLatch(1);
        CountDownLatch releaseHolder = new CountDownLatch(1);
        try (var pool = Executors.newSingleThreadExecutor()) {
            Future<Void> holder = pool.submit(() -> {
                tx.executeWithoutResult(status -> {
                    jdbc.queryForObject(
                            "SELECT session_id FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE",
                            String.class, lockedOwner.tenantId(), lockedOwner.sessionId());
                    holderLocked.countDown();
                    try {
                        assertThat(releaseHolder.await(10, TimeUnit.SECONDS)).isTrue();
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                        throw new AssertionError(interrupted);
                    }
                });
                return null;
            });
            try {
                assertThat(holderLocked.await(5, TimeUnit.SECONDS)).isTrue();
                Integer deleted = readCommittedTx.execute(status -> requests.sweep(100));
                assertThat(deleted).isEqualTo(1);
                assertThat(MySqlLockProbe.lockWaits(jdbc, schema)).isZero();
                assertThat(jdbc.queryForList(
                        "SELECT request_id FROM ma_harness_request ORDER BY request_id", String.class))
                        .containsExactly("locked-old");
            } finally {
                releaseHolder.countDown();
                holder.get(10, TimeUnit.SECONDS);
            }
        }
        Integer remainingDeleted = readCommittedTx.execute(status -> requests.sweep(100));
        assertThat(remainingDeleted).isEqualTo(1);
        assertThat(jdbc.queryForList("SELECT request_id FROM ma_harness_request", String.class)).isEmpty();
    }
}
