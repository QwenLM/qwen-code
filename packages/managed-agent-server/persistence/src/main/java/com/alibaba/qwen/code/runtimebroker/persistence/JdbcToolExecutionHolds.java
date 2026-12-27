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
            // Same windowing as findBackgroundProcesses, but scoped by the
            // harness session instead of one Runtime Session, and WITHOUT the
            // terminal-state filter: a hold row's settle discharges nothing —
            // only the Runtime Session's recorded release does, and that
            // filter is the caller's (#13930 R1-2 review). The projection is
            // narrowed to the two fields the caller reads: full
            // mapExecution would parse the result payload and re-verify three
            // digests for every scanned row, almost all of them non-hold
            // (#13986 review R1-7).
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
                            // The canonical schema compares identities
                            // byte-exactly, so the SQL's `=` is already
                            // exact; this fence keeps the exact Harness
                            // identity guarantee independent of the store's
                            // comparison semantics (#13986 review).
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
