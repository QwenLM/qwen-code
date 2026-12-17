package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.ToolHoldRow;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedHoldFamily;

import javax.sql.DataSource;

import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/** Keyset-paginated hold inventory queries extracted from {@link JdbcToolExecutionRepository}. */
final class JdbcToolExecutionHolds {
    private final DataSource dataSource;

    JdbcToolExecutionHolds(DataSource dataSource) {
        this.dataSource = JdbcRepositorySupport.requireDataSource(dataSource);
    }

    List<ToolHoldRow> findActiveToolHolds(String harnessSessionId,
            String afterExecutionCallId, int limit) {
        if (harnessSessionId == null || limit < 1 || limit > 100) {
            throw new IllegalArgumentException(
                    "harnessSessionId and limit in [1, 100] are required");
        }
        String after = afterExecutionCallId == null ? ""
                : BrokerValues.requireId(afterExecutionCallId, "cursor");
        return JdbcRepositorySupport.read(dataSource, connection -> {
            List<ToolHoldRow> matches = new ArrayList<>();
            String cursor = after;
            for (;;) {
                String sql = "SELECT execution_call_id, harness_session_id, "
                        + "runtime_session_id, reference_json FROM ma_tool_execution "
                        + "WHERE harness_session_id = ? AND execution_call_id > ? "
                        + "ORDER BY execution_call_id LIMIT ?";
                List<ToolHoldRow> batch = new ArrayList<>();
                int scanned = 0;
                String lastScanned = null;
                try (PreparedStatement statement = connection.prepareStatement(sql)) {
                    JdbcRepositorySupport.setIdentity(statement, 1, harnessSessionId);
                    JdbcRepositorySupport.setIdentity(statement, 2, cursor);
                    statement.setInt(3, limit);
                    try (ResultSet result = statement.executeQuery()) {
                        while (result.next()) {
                            scanned++;
                            lastScanned = result.getString("execution_call_id");
                            if (!harnessSessionId.equals(
                                    result.getString("harness_session_id"))) {
                                continue;
                            }
                            Map<String, Object> reference =
                                    ToolExecutionRows.fromJson(result.getString("reference_json"));
                            if (ManagedHoldFamily.ofDispatchMode(
                                    reference.get("dispatchMode")) == null) {
                                continue;
                            }
                            batch.add(new ToolHoldRow(
                                    result.getString("execution_call_id"),
                                    result.getString("runtime_session_id")));
                        }
                    }
                }
                if (scanned == 0) {
                    return List.copyOf(matches);
                }
                matches.addAll(batch);
                if (matches.size() >= limit) {
                    return List.copyOf(matches.subList(0, limit));
                }
                if (scanned < limit) {
                    return List.copyOf(matches);
                }
                cursor = lastScanned;
            }
        });
    }
}
