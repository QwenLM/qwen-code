package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses.LockMode;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.util.Set;

final class WorkspaceStorageKeys {
    private WorkspaceStorageKeys() {
    }

    static String storageKey(JdbcTemplate jdbc, ContextBinding binding) {
        return storageKey(jdbc, binding.getTenantId(), binding.getStorageId(),
                TransactionSynchronizationManager.isActualTransactionActive() ? LockMode.UPDATE : LockMode.NONE);
    }

    static String storageKey(JdbcTemplate jdbc, String tenant, String storage, LockMode mode) {
        String lock = JdbcLockClauses.clause(jdbc, mode);
        var rows = WorkspaceOperations.rows(jdbc, "SELECT tenant_id, storage_id, storage_kind, registration_state,"
                + " physical_id, fence_operation_id FROM ma_storage WHERE tenant_id = ? AND storage_id = ?" + lock,
                tenant, storage);
        if (rows.isEmpty()) {
            throw WorkspaceExecutionStore.unavailable();
        }
        var row = rows.getFirst();
        if ("SSH_LOCAL".equals(row.get("storage_kind"))) {
            JdbcSshWorkspaceStore.requireOwner(jdbc, tenant, storage, row, lock);
            return (String) row.get("physical_id");
        }
        if ("PERSONAL".equals(row.get("storage_kind"))) {
            JdbcPersonalWorkerWorkspaceStore.requireOwner(jdbc, tenant, storage, row, lock);
            return (String) row.get("physical_id");
        }
        if (!tenant.equals(row.get("tenant_id")) || !storage.equals(row.get("storage_id"))
                || !Set.of("LOCAL", "UNREGISTERED").contains(row.get("storage_kind"))) {
            throw WorkspaceExecutionStore.unavailable();
        }
        LocalStorageOwners.requireOwner(jdbc, row, lock);
        return (String) row.get("physical_id");
    }
}
