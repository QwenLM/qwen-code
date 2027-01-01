package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.RegisterExtension;

class CloneOwnershipMySqlIT {
    @RegisterExtension
    static final ManagedSchemaMySqlDatabase database = new ManagedSchemaMySqlDatabase();

    @Test
    void coldOwnership() throws Exception {
        CloneOwnershipTest.verifyOwnership(database.initializedSource());
    }
}
