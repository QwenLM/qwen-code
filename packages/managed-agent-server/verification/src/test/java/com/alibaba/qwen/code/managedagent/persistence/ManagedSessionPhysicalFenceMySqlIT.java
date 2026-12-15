package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;

import javax.sql.DataSource;

@Execution(ExecutionMode.SAME_THREAD)
class ManagedSessionPhysicalFenceMySqlIT extends ManagedSessionPhysicalFenceTest {
    @RegisterExtension
    static final ManagedSchemaMySqlDatabase database = new ManagedSchemaMySqlDatabase();

    @Override
    protected DataSource dataSource() {
        return database.initializedSource();
    }

    @Test
    void existingReadViewCannotHideAConcurrentPhysicalFreeze() {
        rejectsAConcurrentFenceAfterRepeatableReadSnapshot();
    }

    @Test
    void malformedUnicodeCannotCollapseIntoAnotherWorkspaceIdentity() {
        org.assertj.core.api.Assertions.assertThatThrownBy(
                        () ->
                                transactions.execute(
                                        status ->
                                                sessions.acquireWriter(
                                                        "unicode-tenant",
                                                        "unicode-session",
                                                        "unicode-writer-token-0123456789abcdef",
                                                        new ManagedSessionStoreModels
                                                                .AcquireWriterRequest(
                                                                "\ud800", "writer", 60_000L))))
                .isInstanceOf(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class);
        org.assertj.core.api.Assertions.assertThat(
                        jdbc.queryForObject(
                                "SELECT COUNT(*) FROM ma_session_head WHERE tenant_id = ?",
                                Integer.class,
                                "unicode-tenant"))
                .isZero();
    }
}
