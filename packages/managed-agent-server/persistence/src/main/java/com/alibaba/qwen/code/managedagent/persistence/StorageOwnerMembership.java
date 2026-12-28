package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses.LockMode;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.springframework.jdbc.core.ConnectionCallback;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.sql.Connection;
import java.sql.SQLException;
import java.util.Set;

public final class StorageOwnerMembership {
    private StorageOwnerMembership() {
    }

    private static final String GIT_PREFIX = "workspace-git:";

    static String gitHolder(String digest) {
        return GIT_PREFIX + digest;
    }

    static void rejectGitHolder(JdbcTemplate jdbc, String physical, String lock) {
        rejectGitHolder(jdbc.queryForObject("SELECT holder_id FROM ma_storage_owner WHERE physical_id = ?" + lock,
                (row, index) -> ManagedSchemaRows.identity(row, "holder_id"), ManagedSchemaKeys.identity(physical)));
    }

    public static void rejectGitHolder(String holder) {
        if (holder != null && holder.startsWith(GIT_PREFIX)) {
            throw JdbcWorkspaceExecutionStore.busy();
        }
    }

    static boolean membersAllowed(JdbcTemplate jdbc, String key) {
        return membersAllowed(jdbc, key,
                TransactionSynchronizationManager.isActualTransactionActive() ? LockMode.UPDATE : LockMode.NONE);
    }

    static boolean membersAllowed(JdbcTemplate jdbc, String key, LockMode mode) {
        return Boolean.TRUE.equals(jdbc.execute((ConnectionCallback<Boolean>) connection ->
                membersAllowed(connection, key, mode)));
    }

    public static boolean membersAllowed(Connection connection, String key, boolean lock) throws SQLException {
        return membersAllowed(connection, key, lock ? LockMode.UPDATE : LockMode.NONE);
    }

    public static boolean membersAllowed(Connection connection, String key, LockMode mode) throws SQLException {
        try (var statement = connection.prepareStatement("SELECT storage_kind, holder_id, maintenance_id, maintenance_generation"
                + " FROM ma_storage_owner WHERE physical_id = ?" + JdbcLockClauses.clause(connection, mode))) {
            statement.setBytes(1, ManagedSchemaKeys.identity(key));
            try (var rows = statement.executeQuery()) {
                if (!rows.next() || !Set.of("LOCAL", "SSH_LOCAL").contains(rows.getString("storage_kind"))) {
                    return false;
                }
                String holder = ManagedSchemaRows.identity(rows, "holder_id");
                String maintenance = rows.getString("maintenance_id");
                if (holder == null && maintenance == null) {
                    return true;
                }
                long generation = rows.getLong("maintenance_generation");
                return Set.of("LOCAL", "SSH_LOCAL").contains(rows.getString("storage_kind"))
                        && maintenance != null && generation > 0
                        && maintenanceHolderKey(maintenance, generation).equals(holder)
                        && isWorktreePreparation(connection, key, maintenance, generation);
            }
        }
    }

    static boolean isWorktreePreparation(Connection connection, String physical, String maintenance, long generation)
            throws SQLException {
        // Identity survives BLOCKED/expired claims. Do not lock the operation after its owner row.
        boolean h2 = "H2".equals(connection.getMetaData().getDatabaseProductName());
        try (var statement = connection.prepareStatement("SELECT 1 FROM ma_session_worktree w JOIN ma_operation o"
                + " ON o.tenant_id = w.tenant_id AND o.session_id = w.session_id AND o.operation_id = w.worktree_id"
                + " AND o.physical_id = w.physical_id AND o.target_id = "
                + ManagedSchemaJdbcTemplate.binaryIdentity("w.storage_id", h2)
                + " WHERE o.operation_kind = 'SESSION_WORKTREE' AND o.target_kind = 'STORAGE'"
                + " AND w.worktree_id = ? AND w.physical_id = ? AND o.claim_generation = ?")) {
            statement.setString(1, maintenance);
            statement.setBytes(2, ManagedSchemaKeys.identity(physical));
            statement.setLong(3, generation);
            try (var rows = statement.executeQuery()) {
                return rows.next() && !rows.next();
            }
        }
    }

    static String maintenanceHolderKey(String maintenanceId, long claimGeneration) {
        return ManagedIdentityRefs.ref(ManagedIdentityRefs.HOLDER_REF_BYTES,
                "child-workspace", maintenanceId, Long.toString(claimGeneration));
    }
}
