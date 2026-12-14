package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import org.junit.jupiter.api.Test;

class RuntimeExternalWorkspaceDrainMySqlIT {
    @Test
    void warmReattestsTheOriginalBlockedWorkspaceBeforeItsFirstLease() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            RuntimeExternalWorkspaceDrainTest.verifyBlockedWorkspaceWarm(database.source());
        }
    }

    @Test
    void explicitRetryReattestsTheOriginalWorkspaceBeforeItsFirstLease() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            RuntimeExternalWorkspaceDrainTest.verifyFirstLeaseRetry(database.source());
        }
    }

    @Test
    void sessionDrainResumesOriginalAfterTheOtherBrokerReleasesItsClaim() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            RuntimeExternalWorkspaceDrainTest.verifySessionDrainResumesOriginal(database.source());
        }
    }

    @Test
    void storageRetirementRetriesTheSameSharedWorkerAfterFailedAttestation() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            RuntimeExternalWorkspaceDrainTest.verifyStorageRetirementResumesOriginal(database.source());
        }
    }
}
