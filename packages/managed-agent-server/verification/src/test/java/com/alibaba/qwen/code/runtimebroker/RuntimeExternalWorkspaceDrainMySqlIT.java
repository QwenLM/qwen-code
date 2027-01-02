package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class RuntimeExternalWorkspaceDrainMySqlIT {
    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(strings = {"expired", "empty", "successor", "receipt"})
    void interruptedIdleRelease(String fault) {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            RuntimeExternalWorkspaceDrainTest.verifyExternalRelease(database.source(), false, false, true, fault);
        }
    }

    @Test
    void idleExternalReleasePreservesSessionAndAllowsReacquisition() {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            RuntimeExternalWorkspaceDrainTest.verifyExternalRelease(database.source(), false, false, true);
        }
    }

    @Test
    void deniedAcquisitionReleasesOnlyItsOwnSession() {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            RuntimeExternalWorkspaceDrainTest.verifyDeniedAcquisitionRelease(database.source());
        }
    }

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

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void sharedExternalRetirementAcknowledgesDeletedSessionToolsAndAdmitsRetiredDelete(boolean extensionProfile) {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            RuntimeExternalWorkspaceDrainTest.verifySharedExternalRetirementWithDeletedSession(
                    database.source(), extensionProfile);
        }
    }

    @Test
    void sharedExternalRetirementAckWithLifecycleAuthorityFailsClosedWhileUnscopedRetirementSucceeds() {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            RuntimeExternalWorkspaceDrainTest.verifySharedExternalRetirementAckLifecycleAuthorityBoundary(
                    database.source());
        }
    }
}
