package com.alibaba.qwen.code.runtimebroker.provisioning.external;

import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import org.junit.jupiter.api.Test;

class ExternalIdleReleaseMySqlIT {
    @Test
    void anIdleWorkspaceIsReleasedAndItsSessionsGoOn() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ExternalIdleReleaseTest.verifyRelease(database.source());
        }
    }

    @Test
    void aWorkspaceInUseIsNotReleased() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ExternalIdleReleaseTest.verifyBusy(database.source());
        }
    }

    @Test
    void aReleaseThatWasCutOffIsFinishedByTheNextRequest() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ExternalIdleReleaseTest.verifyInterrupted(database.source());
        }
    }

    @Test
    void aTurnAndAReleaseNeverOverlap() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ExternalIdleReleaseTest.verifyTurnAdmission(database.source());
        }
    }
}
