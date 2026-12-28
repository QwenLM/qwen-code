package com.alibaba.qwen.code.managedagent.extensions;

import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaMySqlDatabase;
import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;

@Execution(ExecutionMode.SAME_THREAD)
class ManagedExtensionSourcesMySqlIT extends ManagedExtensionPackageServiceTest {
    @RegisterExtension
    static final ManagedSchemaMySqlDatabase database = new ManagedSchemaMySqlDatabase();

    @Override
    protected javax.sql.DataSource dataSource() {
        return database.initializedSource();
    }
}
