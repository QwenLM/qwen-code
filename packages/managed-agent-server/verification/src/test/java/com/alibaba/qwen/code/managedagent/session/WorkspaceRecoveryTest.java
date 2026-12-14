package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRecoveryContract;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;

import javax.sql.DataSource;

@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:workspace-recovery;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver", "spring.datasource.username=sa", "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
class WorkspaceRecoveryTest {
    @Autowired private DataSource source;
    @Qualifier("managedJdbcTemplate")
    @Autowired private JdbcTemplate jdbc;
    @Autowired private ManagedAgentStore store;
    @Autowired private JdbcWorkspaceExecutionStore authority;

    @Test
    void lateMountOperationsCannotChangeSuccessorMembership() {
        WorkspaceRecoveryContract.verifyMountFence(source, jdbc, store, authority);
    }

    @Test
    void sharedExecutionRetainsEveryPhysicalMaintenanceBlocker() throws Exception {
        WorkspaceRecoveryContract.verifySharedExecution(source, jdbc, store, authority);
    }

    @Test
    void cleanupUsesOriginalPhysicalOwnershipAndFencesLateAcquisition() throws Exception {
        WorkspaceRecoveryContract.verify(source, jdbc, store, authority);
    }

    @Test
    void operatorPreparationBlocksPlacementAndOrdinaryRecovery() throws Exception {
        WorkspaceRecoveryContract.verifyOperatorPrepare(source, jdbc, store, authority);
    }
}
