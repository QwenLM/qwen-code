package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;

import javax.sql.DataSource;

import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

@Execution(ExecutionMode.SAME_THREAD)
class AgentLockContractMySqlIT extends AgentLockContractTest {
    @RegisterExtension
    static final ManagedSchemaMySqlDatabase database = new ManagedSchemaMySqlDatabase();

    @Override
    protected DataSource dataSource() {
        trace = new StoreLockTrace(database.source());
        return trace;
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
