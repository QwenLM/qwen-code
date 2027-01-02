package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaMySqlDatabase;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;

import javax.sql.DataSource;

@Execution(ExecutionMode.SAME_THREAD)
class WakeRecoveryScalingMySqlIT extends WakeRecoveryScalingTest {
    @RegisterExtension
    static final ManagedSchemaMySqlDatabase shared = new ManagedSchemaMySqlDatabase();
    private IsolatedManagedSchemaMySqlTestDatabase isolated;

    @Override
    DataSource emptySource() {
        isolated = new IsolatedManagedSchemaMySqlTestDatabase();
        return isolated.source();
    }

    @Override
    DataSource initializedSource() {
        return shared.initializedSource();
    }

    @AfterEach
    void closeIsolated() {
        if (isolated != null) {
            isolated.close();
            isolated = null;
        }
    }
}
