package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.RegisterExtension;

class CloneOwnershipBoundaryMySqlIT {
    @RegisterExtension
    static final ManagedSchemaMySqlDatabase database = new ManagedSchemaMySqlDatabase();

    @Test
    void inputBoundaries() throws Exception {
        CloneOwnershipBoundaryTest.checkInputBoundaries(database.source());
    }

    @Test
    void gateUpdateRollback() throws Exception {
        CloneOwnershipBoundaryTest.checkGateUpdateRollback(database.source());
    }

    @Test
    void lostCommitReply() throws Exception {
        CloneOwnershipBoundaryTest.checkLostCommitReply(database.source());
    }

    @Test
    void flywayUpgrade() throws Exception {
        CloneOwnershipBoundaryTest.checkFlywayUpgrade(database.source());
    }
}
