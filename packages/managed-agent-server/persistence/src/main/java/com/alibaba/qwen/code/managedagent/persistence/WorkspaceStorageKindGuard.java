package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import org.springframework.jdbc.core.ConnectionCallback;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.util.Arrays;
import java.util.TreeSet;

final class WorkspaceStorageKindGuard {
    private WorkspaceStorageKindGuard() {
    }

    static void requireFreshTransaction() {
        if (TransactionSynchronizationManager.isActualTransactionActive()) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    static void lockDomain(JdbcTemplate jdbc, String tenantId) {
        lockDomain(jdbc, tenantId, 0);
    }

    static void lockDomains(JdbcTemplate jdbc, String... tenants) {
        for (String tenant : new TreeSet<>(Arrays.asList(tenants))) {
            lockDomain(jdbc, tenant);
        }
    }

    // Bounded variant: caps each lock acquisition statement at timeoutSeconds
    // so a caller cannot be frozen behind a long holder of the guard row.
    static void lockDomain(JdbcTemplate jdbc, String tenantId, int timeoutSeconds) {
        jdbc.execute((ConnectionCallback<Void>) connection -> {
            JdbcRuntimeBindingRepository.lockPlacementDomain(connection, tenantId, timeoutSeconds);
            return null;
        });
    }

    static void requireLocalAlias(JdbcTemplate jdbc, String tenantId, String storageId) {
        if (jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage WHERE tenant_id = ? AND storage_id = ? AND storage_kind IN ('SSH_LOCAL', 'EXTERNAL', 'EPHEMERAL')",
                Long.class, tenantId, storageId) != 0) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    static void requireExecutionAlias(JdbcTemplate jdbc, String tenantId, String storageId) {
        if (jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage WHERE tenant_id = ? AND storage_id = ? AND storage_kind IN ('EXTERNAL', 'EPHEMERAL')",
                Long.class, tenantId, storageId) != 0) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    // Session worktrees also prepare over SSH_LOCAL; both storage kinds use
    // the same physical owner row and claim generation for the maintenance
    // hold, while EXTERNAL and EPHEMERAL never take one.
    static void requireMaintenanceAlias(JdbcTemplate jdbc, String tenantId, String storageId) {
        if (jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage WHERE tenant_id = ? AND storage_id = ? AND storage_kind IN ('EXTERNAL', 'EPHEMERAL')",
                Long.class, tenantId, storageId) != 0) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }
}
