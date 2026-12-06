package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.MySqlLockProbe;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

/** Runs the holder request cases against the real canonical MySQL schema. */
public class HarnessRequestStoreMySqlIT extends HarnessRequestStoreTest {
    private IsolatedManagedSchemaMySqlTestDatabase database;

    @Override
    protected DataSource source() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        return database.source();
    }

    @AfterEach
    void cleanup() {
        if (database != null) {
            database.close();
        }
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
