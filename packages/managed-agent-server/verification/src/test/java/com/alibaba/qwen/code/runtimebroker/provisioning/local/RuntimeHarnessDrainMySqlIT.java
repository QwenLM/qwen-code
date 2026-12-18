package com.alibaba.qwen.code.runtimebroker.provisioning.local;

import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaMySqlDatabase;
import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;

@Execution(ExecutionMode.SAME_THREAD)
class RuntimeHarnessDrainMySqlIT extends RuntimeHarnessDrainTest {
    @RegisterExtension
    static final ManagedSchemaMySqlDatabase database = ManagedSchemaMySqlDatabase.serverDefaults();

    @Override
    javax.sql.DataSource createSource() {
        return database.initializedSource();
    }
}
