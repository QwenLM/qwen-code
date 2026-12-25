package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;

import javax.sql.DataSource;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

final class SessionListBindings {
    private SessionListBindings() {
    }

    interface Mapper {
        RuntimeBindingRecord map(ResultSet row) throws SQLException;
    }

    static Map<String, RuntimeBindingRecord> latestReady(DataSource source, String tenant,
            List<String> sessions, Mapper mapper) {
        if (sessions.isEmpty()) {
            return Map.of();
        }
        Set<String> requested = Set.copyOf(sessions);
        return JdbcRepositorySupport.read(source, connection -> {
            Map<String, RuntimeBindingRecord> latest = new HashMap<>();
            Set<String> invalid = new HashSet<>();
            String keys = String.join(", ", Collections.nCopies(sessions.size(), "?"));
            try (var statement = connection.prepareStatement("SELECT " + JdbcRepositorySupport.BINDING_COLUMNS
                    + " FROM ma_runtime_binding WHERE tenant_id = ? AND isolation_class = 'session'"
                    + " AND isolation_key IN (" + keys + ") AND binding_id > ''")) {
                // Connector/J otherwise buffers the combined history of every Session on the page.
                if ("MySQL".equals(connection.getMetaData().getDatabaseProductName())) {
                    statement.setFetchSize(Integer.MIN_VALUE);
                }
                JdbcRepositorySupport.setIdentity(statement, 1, tenant);
                for (int i = 0; i < sessions.size(); i++) {
                    JdbcRepositorySupport.setIdentity(statement, i + 2, sessions.get(i));
                }
                try (var rows = statement.executeQuery()) {
                    while (rows.next()) {
                        String id = rows.getString("isolation_key");
                        if (!tenant.equals(rows.getString("tenant_id")) || !requested.contains(id)) {
                            continue;
                        }
                        try {
                            var binding = mapper.map(rows);
                            if (binding.getState() == RuntimeBindingRecord.State.READY) {
                                latest.merge(id, binding, (a, b) -> a.getBindingId().compareTo(b.getBindingId()) > 0 ? a : b);
                            }
                        } catch (RuntimeException | SQLException unreadable) {
                            // The scalar read refuses the entire Session, not just the malformed binding.
                            invalid.add(id);
                        }
                    }
                }
            }
            latest.keySet().removeAll(invalid);
            return latest;
        });
    }
}
