package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;

import javax.sql.DataSource;

@Execution(ExecutionMode.SAME_THREAD)
class ExternalWorkspaceOwnershipMySqlIT extends ExternalWorkspaceOwnershipTest {
    @RegisterExtension
    static final ManagedSchemaMySqlDatabase mysql = new ManagedSchemaMySqlDatabase();

    @Override
    DataSource source() {
        return mysql.initializedSource();
    }

    @Test
    void externalPredicatesBoundTenantPlacementWait() throws Exception {
        verifyPlacementPredicateTimeouts();
    }
}
