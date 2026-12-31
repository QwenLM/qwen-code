package com.alibaba.qwen.code.runtimebroker.provisioning.external;

import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import org.junit.jupiter.api.Test;

class ExternalWorkerTerminationMySqlIT {
    @Test
    void aTerminatedWorkerIsReplacedOnTheSameStorage() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ExternalWorkerTerminationTest.verifyReplacement(database.source());
        }
    }

    @Test
    void aSessionClosesOnATerminatedWorkerWithoutStartingAnother() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ExternalWorkerTerminationTest.verifyCloseFirst(database.source());
        }
    }

    @Test
    void aFailedCancelEndsTheLostCall() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ExternalWorkerTerminationTest.verifyCancelNoticesTheLoss(database.source());
        }
    }

    @Test
    void twoBrokersStartOneReplacement() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ExternalWorkerTerminationTest.verifyTwoBrokers(database.source());
        }
    }
}
