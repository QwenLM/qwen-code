package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;

import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

class AgentLockContractMySqlIT extends AgentLockContractTest {
    private IsolatedManagedSchemaMySqlTestDatabase database;

    @Override
    protected DataSource dataSource() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        trace = new StoreLockTrace(database.source());
        return trace;
    }

    @AfterEach
    void closeDatabase() {
        if (database != null) {
            database.close();
        }
    }

    @Test
    void bindHarnessDoesNotWaitOnHeldEventStreamLock() throws Exception {
        try (var holder = database.source().getConnection();
                var pool = Executors.newSingleThreadExecutor()) {
            holder.setAutoCommit(false);
            try (var lock = holder.prepareStatement("SELECT covered_sequence FROM ma_event_stream"
                    + " WHERE tenant_id = ? AND session_id = ? AND stream_kind = 'SESSION'"
                    + " AND stream_id = '' FOR UPDATE")) {
                lock.setString(1, TENANT);
                lock.setString(2, sessionId);
                try (var rows = lock.executeQuery()) {
                    assertThat(rows.next()).isTrue();
                }
                var bound = pool.submit(() -> transactions.execute(
                        status -> store.bindHarness(TENANT, sessionId, turnId, OWNER, "boot")));
                assertThat(bound.get(5, TimeUnit.SECONDS)).isTrue();
            } finally {
                holder.rollback();
            }
        }
    }
}
