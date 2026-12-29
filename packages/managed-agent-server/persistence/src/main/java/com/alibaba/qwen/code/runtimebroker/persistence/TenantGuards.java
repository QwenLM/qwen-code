package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.SQLTimeoutException;
import java.sql.SQLTransactionRollbackException;

/** Tenant-wide lock rows in {@code ma_tenant_guard}: one row per tenant and guard domain. */
public final class TenantGuards {
    private static final String LOCK_PLACEMENT = "SELECT tenant_id FROM ma_tenant_guard"
            + " WHERE tenant_id = ? AND guard_domain = 'placement' FOR UPDATE";
    private static final String CREATE_PLACEMENT =
            "INSERT INTO ma_tenant_guard (tenant_id, guard_domain) VALUES (?, 'placement')"
                    + " ON DUPLICATE KEY UPDATE tenant_id = tenant_id";
    private static final String LOCK_PUBLICATION = "SELECT tenant_id FROM ma_tenant_guard"
            + " WHERE tenant_id = ? AND guard_domain = 'publication' FOR UPDATE";
    private static final String CREATE_PUBLICATION =
            "INSERT INTO ma_tenant_guard (tenant_id, guard_domain) VALUES (?, 'publication')"
                    + " ON DUPLICATE KEY UPDATE tenant_id = tenant_id";

    private TenantGuards() {
    }

    public static final int PLACEMENT_TIMEOUT_SECONDS = 5;

    static void lockExternalPlacement(Connection connection, String tenant, int placementTimeoutSeconds)
            throws SQLException {
        try {
            lockPlacement(connection, tenant, placementTimeoutSeconds);
        } catch (SQLException contention) {
            if (placementTimeoutSeconds == 0 || !isContention(contention)) {
                throw contention;
            }
            throw new RuntimeBrokerException(503, "tenant_guard_contended",
                    "Tenant placement guard is contended; retry.", true, contention);
        }
    }

    private static boolean isContention(SQLException error) {
        // Some drivers report lock wait timeout and deadlock only by MySQL error code.
        return error instanceof SQLTimeoutException || error instanceof SQLTransactionRollbackException
                || error.getErrorCode() == 1205 || error.getErrorCode() == 1213;
    }

    public static void lockPlacement(Connection connection, String tenantId, int timeoutSeconds)
            throws SQLException {
        lock(connection, tenantId, LOCK_PLACEMENT, CREATE_PLACEMENT, timeoutSeconds);
    }

    public static void lockPublication(Connection connection, String tenantId, int timeoutSeconds)
            throws SQLException {
        lock(connection, tenantId, LOCK_PUBLICATION, CREATE_PUBLICATION, timeoutSeconds);
    }

    /**
     * Locks the existing row first and upserts only when missing, so a held
     * guard keeps a record lock alone (#21129). On the cold miss path, using
     * {@code ON DUPLICATE KEY UPDATE} under {@code READ COMMITTED} acquires the
     * exclusive record lock directly on a concurrent first-creation race instead
     * of sharing an {@code S} duplicate-check lock that deadlocks on {@code S -> X}
     * upgrade, and the follow-up locking read confirms the row is held.
     */
    private static void lock(Connection connection, String tenantId, String lockSql, String createSql,
            int timeoutSeconds) throws SQLException {
        if (lockExisting(connection, tenantId, lockSql, timeoutSeconds)) {
            return;
        }
        try (PreparedStatement insert = connection.prepareStatement(createSql)) {
            insert.setQueryTimeout(timeoutSeconds);
            insert.setString(1, tenantId);
            insert.executeUpdate();
        }
        if (!lockExisting(connection, tenantId, lockSql, timeoutSeconds)) {
            throw new IllegalStateException("Tenant guard missing after create");
        }
    }

    private static boolean lockExisting(Connection connection, String tenantId, String lockSql,
            int timeoutSeconds) throws SQLException {
        try (PreparedStatement lock = connection.prepareStatement(lockSql)) {
            lock.setQueryTimeout(timeoutSeconds);
            lock.setString(1, tenantId);
            try (ResultSet result = lock.executeQuery()) {
                if (!result.next()) {
                    return false;
                }
                if (!tenantId.equals(result.getString("tenant_id"))) {
                    throw new IllegalStateException("Tenant guard conflict");
                }
                return true;
            }
        }
    }
}
