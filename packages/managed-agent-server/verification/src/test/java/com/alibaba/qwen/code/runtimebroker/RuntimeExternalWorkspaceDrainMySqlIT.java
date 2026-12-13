package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import org.junit.jupiter.api.Test;

class RuntimeExternalWorkspaceDrainMySqlIT {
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
