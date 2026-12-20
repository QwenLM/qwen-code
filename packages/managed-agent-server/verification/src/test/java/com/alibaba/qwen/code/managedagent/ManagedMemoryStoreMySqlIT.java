package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaMySqlDatabase;
import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;

import javax.sql.DataSource;

@Execution(ExecutionMode.SAME_THREAD)
class ManagedMemoryStoreMySqlIT extends ManagedMemoryStoreTest {
    @RegisterExtension
    static final ManagedSchemaMySqlDatabase database = new ManagedSchemaMySqlDatabase();

    @Override
    protected DataSource datasource() {
        return database.initializedSource();
    }
}
