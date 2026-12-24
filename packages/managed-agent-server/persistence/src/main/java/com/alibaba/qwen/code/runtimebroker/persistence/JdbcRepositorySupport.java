package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeRequestKeys;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.StoreFailureException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;

import javax.sql.DataSource;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Types;
import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.Collection;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

public final class JdbcRepositorySupport {
    static final String BINDING_COLUMNS =
            String.join(
                    ", ",
                    "binding_id",
                    "request_id",
                    "scope_id",
                    "tenant_id",
                    "workspace_id",
                    "workspace_generation",
                    "canonical_cwd",
                    "capability_digest",
                    "isolation_class",
                    "isolation_key",
                    "provisioner_kind",
                    "runtime_generation",
                    "binding_state",
                    "provision_request_id",
                    "provision_seed_ciphertext",
                    "credential_key_id",
                    "resource_handle_version",
                    "resource_handle_json",
                    "runtime_instance_id",
                    "runtime_endpoint",
                    "runtime_lease_id",
                    "runtime_epoch",
                    "runtime_credential_ciphertext",
                    "runtime_credential_key_id",
                    "attestation_generation",
                    "is_drain_requested",
                    "operation_owner",
                    "operation_lease_until",
                    "operation_generation",
                    "record_version",
                    "last_health_at",
                    "last_reconciled_at",
                    "last_active_at",
                    "storage_id",
                    "loss_evidence_json",
                    "stop_evidence_json",
                    "drain_receipt_json");

    private JdbcRepositorySupport() {
    }

    static void setScope(PreparedStatement statement, int start,
            RuntimeScope scope) throws SQLException {
        setIdentity(statement, start, scope.getTenantId());
        setIdentity(statement, start + 1, scope.getWorkspaceId());
        setIdentity(statement, start + 2, scope.getWorkspaceGeneration());
        statement.setString(start + 3, scope.getCanonicalCwd());
        setIdentity(statement, start + 4, scope.getCapabilityDigest());
        statement.setString(start + 5, scope.getIsolationClass());
    }

    static RuntimeScope mapScope(ResultSet result)
            throws SQLException {
        return new RuntimeScope(result.getString("tenant_id"),
                result.getString("workspace_id"),
                result.getString("workspace_generation"),
                result.getString("canonical_cwd"),
                result.getString("capability_digest"),
                result.getString("isolation_class"));
    }

    static DataSource requireDataSource(DataSource dataSource) {
        if (dataSource == null) {
            throw new IllegalArgumentException("dataSource is required");
        }
        return dataSource;
    }

    static String requestKey(RuntimeProvisionRequest request) {
        return RuntimeRequestKeys.requestKey(request);
    }

    static String scopeKey(RuntimeScope scope) {
        return RuntimeRequestKeys.scopeKey(scope);
    }

    public static String valueKey(String value) {
        return RuntimeRequestKeys.valueKey(value);
    }

    static Duration requireDuration(Duration duration) {
        if (duration == null || duration.isZero() || duration.isNegative()) {
            throw new IllegalArgumentException(
                    "leaseDuration must be positive");
        }
        Duration normalized = duration.truncatedTo(ChronoUnit.MICROS);
        if (normalized.isZero()) {
            throw new IllegalArgumentException(
                    "leaseDuration must be at least one microsecond");
        }
        return normalized;
    }

    /** Prepares a statement bounded by the default 10 second query timeout. */
    static PreparedStatement statement(Connection connection, String sql) throws SQLException {
        PreparedStatement statement = connection.prepareStatement(sql);
        statement.setQueryTimeout(10);
        return statement;
    }

    static Instant databaseNow(Connection connection) throws SQLException {
        return databaseNowPrecise(connection).truncatedTo(
                ChronoUnit.SECONDS);
    }

    static Instant databaseNowPrecise(Connection connection)
            throws SQLException {
        try (PreparedStatement statement = connection.prepareStatement(
                "SELECT UNIX_TIMESTAMP(),"
                        + " EXTRACT(MICROSECOND FROM CURRENT_TIMESTAMP(6))")) {
            try (ResultSet result = statement.executeQuery()) {
                if (!result.next()) {
                    throw new SQLException("database returned no clock row");
                }
                long epochSeconds = result.getLong(1);
                if (result.wasNull()) {
                    throw new SQLException("database returned a null clock");
                }
                long micros = result.getLong(2);
                if (result.wasNull() || micros < 0 || micros >= 1_000_000) {
                    throw new SQLException(
                            "database returned invalid clock precision");
                }
                return Instant.ofEpochSecond(epochSeconds, micros / 1_000L * 1_000_000L);
            }
        }
    }

    static Instant leaseUntil(Instant now, Duration duration) {
        Instant deadline = now.plus(duration);
        return deadline.getNano() == 0 ? deadline
                : deadline.truncatedTo(ChronoUnit.SECONDS).plusSeconds(1);
    }

    static void setInstant(PreparedStatement statement, int index,
            Instant value) throws SQLException {
        if (value == null) {
            statement.setNull(index, Types.BIGINT);
        } else {
            long millis;
            try {
                millis = value.toEpochMilli();
            } catch (ArithmeticException error) {
                throw new SQLException("Managed timestamp exceeds the epoch millisecond range", error);
            }
            if (millis < 0) {
                throw new SQLException("Managed timestamp precedes the epoch");
            }
            statement.setLong(index, millis);
        }
    }

    static Instant getInstant(ResultSet result, String column)
            throws SQLException {
        var timestamp = ManagedSchemaTime.timestamp(result, column);
        return timestamp == null ? null : timestamp.toInstant();
    }

    static <T> T read(DataSource dataSource, SqlWork<T> work) {
        try (Connection connection = dataSource.getConnection()) {
            return work.run(connection);
        } catch (SQLException exception) {
            throw failure(exception);
        }
    }

    static <T> T transaction(DataSource dataSource, SqlWork<T> work) {
        try (Connection connection = dataSource.getConnection()) {
            boolean autoCommit = connection.getAutoCommit();
            connection.setAutoCommit(false);
            try {
                T result = work.run(connection);
                connection.commit();
                return result;
            } catch (SQLException exception) {
                rollback(connection, exception);
                throw failure(exception);
            } catch (RuntimeException exception) {
                rollback(connection, exception);
                throw exception;
            } finally {
                connection.setAutoCommit(autoCommit);
            }
        } catch (SQLException exception) {
            throw failure(exception);
        }
    }

    static boolean isConstraintViolation(Throwable failure) {
        Throwable current = failure;
        while (current != null) {
            if (current instanceof SQLException) {
                SQLException sqlFailure = (SQLException) current;
                String state = sqlFailure.getSQLState();
                if (state != null && state.startsWith("23")) {
                    return true;
                }
                SQLException next = sqlFailure.getNextException();
                if (next != null && next != current
                        && isConstraintViolation(next)) {
                    return true;
                }
            }
            current = current.getCause();
        }
        return false;
    }

    public static void setIdentity(PreparedStatement statement, int index, String value) throws SQLException {
        // Connector/J does not support ParameterMetaData by default; only H2
        // needs the binary-column probe. MySQL binds text through the driver.
        if ("H2".equals(statement.getConnection().getMetaData().getDatabaseProductName())) {
            int type = statement.getParameterMetaData().getParameterType(index);
            if (type == Types.BINARY
                    || type == Types.VARBINARY
                    || type == Types.LONGVARBINARY) {
                statement.setBytes(index, value == null ? null
                        : ManagedSchemaKeys.identity(value));
                return;
            }
        }
        statement.setString(index, value);
    }

    static void setStringParameter(PreparedStatement statement, int index, String value)
            throws SQLException {
        if ("H2".equals(statement.getConnection().getMetaData().getDatabaseProductName())) {
            int type = statement.getParameterMetaData().getParameterType(index);
            if (type == Types.BINARY
                    || type == Types.VARBINARY
                    || type == Types.LONGVARBINARY) {
                setIdentity(statement, index, value);
                return;
            }
        }
        statement.setString(index, value);
    }

    static RuntimeBrokerException unverifiedWorkspaceHolder() {
        return new RuntimeBrokerException(
                409,
                "workspace_close_identity_unverified",
                "Original Workspace holder differs",
                false);
    }

    static StoreFailureException failure(SQLException exception) {
        return new StoreFailureException(
                "Runtime Broker database operation failed", exception);
    }

    static Map<String, String> findActiveProvisionRequests(
            DataSource dataSource, Collection<String> bindingIds) {
        if (bindingIds == null || bindingIds.isEmpty()) {
            return Map.of();
        }
        Set<String> ids = new LinkedHashSet<>();
        for (String bindingId : bindingIds) {
            ids.add(BrokerValues.requireBindingId(bindingId, "bindingId"));
        }
        List<String> ordered = List.copyOf(ids);
        return read(dataSource, connection -> {
            Map<String, String> active = new HashMap<>();
            for (int from = 0; from < ordered.size(); from += 100) {
                List<String> chunk = ordered.subList(
                        from, Math.min(from + 100, ordered.size()));
                String placeholders = String.join(", ",
                        Collections.nCopies(chunk.size(), "?"));
                String sql = "SELECT binding_id, provision_request_id"
                        + " FROM ma_runtime_binding"
                        + " WHERE binding_id IN (" + placeholders + ")"
                        + " AND binding_state NOT IN ('RELEASED', 'FAILED')"
                        + " AND provision_request_id IS NOT NULL";
                try (PreparedStatement statement = statement(connection, sql)) {
                    for (int index = 0; index < chunk.size(); index++) {
                        setIdentity(statement, index + 1, chunk.get(index));
                    }
                    try (ResultSet rows = statement.executeQuery()) {
                        while (rows.next()) {
                            String id = rows.getString("binding_id");
                            String requestId = rows.getString("provision_request_id");
                            if (ids.contains(id) && requestId != null) {
                                active.put(id, requestId);
                            }
                        }
                    }
                }
            }
            return Map.copyOf(active);
        });
    }

    private static void rollback(Connection connection,
            Exception original) {
        try {
            connection.rollback();
        } catch (SQLException rollbackFailure) {
            original.addSuppressed(rollbackFailure);
        }
    }

    @FunctionalInterface
    interface SqlWork<T> {
        T run(Connection connection) throws SQLException;
    }
}
