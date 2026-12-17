package com.alibaba.qwen.code.runtimebroker.persistence;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;

/** Tenant-wide lock rows in {@code ma_tenant_guard}: one row per tenant and guard domain. */
public final class TenantGuards {
    private static final String LOCK_PLACEMENT = "SELECT tenant_id FROM ma_tenant_guard"
            + " WHERE tenant_id = ? AND guard_domain = 'runtime_placement' FOR UPDATE";
    private static final String CREATE_PLACEMENT =
            "INSERT INTO ma_tenant_guard (tenant_id, guard_domain) VALUES (?, 'runtime_placement')";
    private static final String LOCK_PUBLICATION = "SELECT tenant_id FROM ma_tenant_guard"
            + " WHERE tenant_id = ? AND guard_domain = 'output_publication' FOR UPDATE";
    private static final String CREATE_PUBLICATION =
            "INSERT INTO ma_tenant_guard (tenant_id, guard_domain) VALUES (?, 'output_publication')";

    private TenantGuards() {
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
     * Locks the existing row and inserts it only when missing, so a held guard
     * keeps a record lock alone. An upsert reaches the duplicate on every call,
     * and a duplicate found through a secondary unique key also locks the
     * neighbouring gaps and, under REPEATABLE READ, the AUTO_INCREMENT tail
     * (#21129). A concurrent creator turns the insert into a duplicate, after
     * which the locking read finds the row.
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
        } catch (SQLException failure) {
            if (!JdbcRepositorySupport.isConstraintViolation(failure)
                    || !lockExisting(connection, tenantId, lockSql, timeoutSeconds)) {
                throw failure;
            }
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
