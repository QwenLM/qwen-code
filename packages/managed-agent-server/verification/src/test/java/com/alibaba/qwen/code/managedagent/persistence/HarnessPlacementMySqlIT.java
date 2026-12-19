package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import javax.sql.DataSource;

/** Runs the placement/grant/release cases against the real canonical MySQL schema. */
@Execution(ExecutionMode.SAME_THREAD)
public class HarnessPlacementMySqlIT extends HarnessPlacementStoreTest {
    @RegisterExtension
    static final ManagedSchemaMySqlDatabase database = new ManagedSchemaMySqlDatabase();

    @Override
    protected DataSource source() {
        return database.initializedSource();
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void aLifecycleClaimNamesAHeldTenantGuardWithinItsBound(boolean placementGuard) throws Exception {
        requireBoundedLifecycleGuardWait(placementGuard);
    }
}
