package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;

import javax.sql.DataSource;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;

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

    static RuntimeScope mapScope(ResultSet result) throws SQLException {
        return new RuntimeScope(result.getString("tenant_id"),
                result.getString("workspace_id"),
                result.getString("workspace_generation"),
                result.getString("canonical_cwd"),
                result.getString("capability_digest"),
                result.getString("isolation_class"));
    }
}
