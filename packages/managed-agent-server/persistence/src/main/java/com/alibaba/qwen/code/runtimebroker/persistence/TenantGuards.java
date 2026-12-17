package com.alibaba.qwen.code.runtimebroker.persistence;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;

/** Tenant-wide lock rows in {@code ma_tenant_guard}: one row per tenant and guard domain. */
public final class TenantGuards {
    private TenantGuards() {
    }

    public static void lockPlacement(Connection connection, String tenantId, int timeoutSeconds)
            throws SQLException {
        lock(connection, tenantId, "runtime_placement", timeoutSeconds);
    }

    public static void lockPublication(Connection connection, String tenantId, int timeoutSeconds)
            throws SQLException {
        lock(connection, tenantId, "output_publication", timeoutSeconds);
    }

    /**
     * Locks the existing row and inserts it only when missing, so a held guard
     * keeps a record lock alone. An upsert reaches the duplicate on every call,
     * and a duplicate found through a secondary unique key also locks the
     * neighbouring gaps and, under REPEATABLE READ, the AUTO_INCREMENT tail
     * (#21129). A concurrent creator turns the insert into a duplicate, after
     * which the locking read finds the row.
     */
    private static void lock(Connection connection, String tenantId, String domain, int timeoutSeconds)
            throws SQLException {
        if (lockExisting(connection, tenantId, domain, timeoutSeconds)) {
            return;
        }
        try (PreparedStatement insert = connection.prepareStatement(
                "INSERT INTO ma_tenant_guard (tenant_id, guard_domain) VALUES (?, '" + domain + "')")) {
            insert.setQueryTimeout(timeoutSeconds);
            insert.setString(1, tenantId);
            insert.executeUpdate();
        } catch (SQLException failure) {
            if (!JdbcRepositorySupport.isConstraintViolation(failure)
                    || !lockExisting(connection, tenantId, domain, timeoutSeconds)) {
                throw failure;
            }
        }
    }

    private static boolean lockExisting(Connection connection, String tenantId, String domain,
            int timeoutSeconds) throws SQLException {
        try (PreparedStatement lock = connection.prepareStatement(
                "SELECT tenant_id FROM ma_tenant_guard WHERE tenant_id = ? AND guard_domain = '"
                        + domain + "' FOR UPDATE")) {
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
