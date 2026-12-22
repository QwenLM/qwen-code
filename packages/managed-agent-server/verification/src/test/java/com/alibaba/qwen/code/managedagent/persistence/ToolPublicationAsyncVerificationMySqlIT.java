package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;

import javax.sql.DataSource;

@Execution(ExecutionMode.SAME_THREAD)
class ToolPublicationAsyncVerificationMySqlIT extends ToolPublicationAsyncVerificationTest {
    @RegisterExtension
    static final ManagedSchemaMySqlDatabase database = ManagedSchemaMySqlDatabase.serverDefaults();

    @Override
    protected DataSource dataSource() {
        return database.initializedSource();
    }
}
