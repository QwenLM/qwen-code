package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;

import javax.sql.DataSource;

@Execution(ExecutionMode.SAME_THREAD)
class WorkspaceFileUploadMySqlIT extends WorkspaceFileUploadStoreTest {
    @RegisterExtension
    static final ManagedSchemaMySqlDatabase database = ManagedSchemaMySqlDatabase.serverDefaults();

    @Override
    protected DataSource source() {
        return database.initializedSource();
    }
}
