package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;

import javax.sql.DataSource;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;

import static com.alibaba.qwen.code.runtimebroker.persistence.JdbcRepositorySupport.BINDING_COLUMNS;

final class JdbcActiveBindingQuery {
    interface BindingMapper {
        RuntimeBindingRecord map(ResultSet rows) throws SQLException;
    }

    private JdbcActiveBindingQuery() {
    }

    static List<RuntimeBindingRecord> findActiveByStorage(DataSource dataSource, String tenantId,
            String storageId, String afterBindingId, int limit, BindingMapper mapper) {
        if (limit < 1 || limit > 100) {
            throw new IllegalArgumentException("Active storage batch must contain 1-100 bindings");
        }
        return JdbcRepositorySupport.read(dataSource, connection -> {
            List<RuntimeBindingRecord> values = new ArrayList<>();
            try (PreparedStatement statement = connection.prepareStatement(
                    "SELECT " + BINDING_COLUMNS
                            + " FROM ma_runtime_binding WHERE tenant_id = ? AND storage_id = ?"
                            + " AND CAST(tenant_id AS BINARY(2048)) = CAST(? AS BINARY(2048))"
                            + " AND CAST(storage_id AS BINARY(2048)) = CAST(? AS BINARY(2048))"
                            + " AND binding_state NOT IN ('FAILED','RELEASED')"
                            + " AND binding_id > ? ORDER BY binding_id LIMIT ?")) {
                JdbcRepositorySupport.setIdentity(statement, 1, tenantId);
                JdbcRepositorySupport.setIdentity(statement, 2, storageId);
                JdbcRepositorySupport.setIdentity(statement, 3, tenantId);
                JdbcRepositorySupport.setIdentity(statement, 4, storageId);
                JdbcRepositorySupport.setIdentity(statement, 5,
                        afterBindingId == null ? "" : afterBindingId);
                statement.setInt(6, limit);
                try (ResultSet rows = statement.executeQuery()) {
                    while (rows.next()) {
                        values.add(mapper.map(rows));
                    }
                }
            }
            return List.copyOf(values);
        });
    }

    static Optional<RuntimeBindingRecord> findActiveByLeaseId(DataSource dataSource, String tenantId,
            String storageId, String leaseId, BindingMapper mapper) {
        if (tenantId == null || storageId == null || leaseId == null) {
            return Optional.empty();
        }
        return JdbcRepositorySupport.read(dataSource, connection -> {
            try (PreparedStatement statement = connection.prepareStatement("SELECT " + BINDING_COLUMNS
                    + " FROM ma_runtime_binding WHERE tenant_id = ? AND storage_id = ?"
                    + " AND (runtime_lease_id = ? OR runtime_lease_id IS NULL)"
                    + " AND binding_state NOT IN ('FAILED','RELEASED')"
                    + " AND CAST(tenant_id AS BINARY(2048)) = CAST(? AS BINARY(2048))"
                    + " AND CAST(storage_id AS BINARY(2048)) = CAST(? AS BINARY(2048))")) {
                JdbcRepositorySupport.setIdentity(statement, 1, tenantId);
                JdbcRepositorySupport.setIdentity(statement, 2, storageId);
                JdbcRepositorySupport.setIdentity(statement, 3, leaseId);
                JdbcRepositorySupport.setIdentity(statement, 4, tenantId);
                JdbcRepositorySupport.setIdentity(statement, 5, storageId);
                RuntimeBindingRecord match = null;
                try (ResultSet rows = statement.executeQuery()) {
                    while (rows.next()) {
                        RuntimeBindingRecord r = mapper.map(rows);
                        if ((r.getLease() != null && leaseId.equals(r.getLease().getLeaseId()))
                                || (r.getProvisionSeed() != null && leaseId.equals(r.getProvisionSeed().getLeaseId()))) {
                            if (match != null) {
                                return Optional.empty();
                            }
                            match = r;
                        }
                    }
                }
                return Optional.ofNullable(match);
            }
        });
    }
}
