package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static com.alibaba.qwen.code.runtimebroker.persistence.ToolExecutionRows.mapExecution;
import static com.alibaba.qwen.code.runtimebroker.persistence.ToolExecutionRows.selectByExecutionId;
import static com.alibaba.qwen.code.runtimebroker.persistence.ToolExecutionRows.updateExecution;

/** How the process row of a background run ends: with the run's last entry, or on the proof that the run is lost. */
public final class BackgroundRunRows {
    private static final String PROCESS_SUFFIX = ":process";

    private BackgroundRunRows() {
    }

    public static void settle(Connection connection, String executionCallId, Map<String, Object> terminalEntry)
            throws SQLException {
        // A close requires this status to equal the Worker's output manifest, so a requested stop is
        // recorded by how the process exited. That it was requested is kept in the task record.
        Object rawStatus = terminalEntry.get("executionStatus");
        Object evidence = terminalEntry.get("evidence");
        String executionStatus;
        if ("cancelled".equals(rawStatus)) {
            executionStatus = "cancelled";
        } else if ("not_started".equals(rawStatus)) {
            executionStatus = "not_started";
        } else if (evidence instanceof Map<?, ?> ev && ev.containsKey("exitCode")) {
            Object exitCode = ev.get("exitCode");
            boolean zeroExit = exitCode instanceof Number num && num.intValue() == 0;
            executionStatus = zeroExit && !"error".equals(rawStatus) ? "success" : "error";
        } else {
            executionStatus = "success".equals(rawStatus) ? "success" : "error";
        }
        Map<String, Object> settledResult = new LinkedHashMap<>();
        settledResult.put("state", "not_started".equals(executionStatus) ? "not_started" : "exited");
        settledResult.put("evidence", evidence);
        settledResult.put("executionStatus", executionStatus);
        JdbcToolExecutionRepository.settleBackgroundProcessOnConnection(
                connection, executionCallId + PROCESS_SUFFIX, settledResult);
    }

    /** Ends the row of a run that this Runtime generation has lost; false when the run already ended. */
    public static boolean giveUp(Connection connection, String bindingId, long runtimeGeneration,
            String executionCallId, String evidenceId) throws SQLException {
        ToolExecutionRecord process = selectByExecutionId(connection, executionCallId + PROCESS_SUFFIX, true);
        if (process == null || !process.isBackgroundProcess() || !process.isFenceable()
                || !process.getBindingId().equals(bindingId)
                || process.getRuntimeGeneration() != runtimeGeneration) {
            return false;
        }
        updateExecution(connection, process.abandonFenced(evidenceId, JdbcRepositorySupport.databaseNow(connection))
                .withVersion(process.getVersion() + 1));
        return true;
    }

    /** The start calls whose run ended without a result and can no longer write to the Workspace. */
    public static List<String> findGivenUp(Connection connection, String tenantId, String harnessSessionId)
            throws SQLException {
        List<ToolExecutionRecord> abandoned = new ArrayList<>();
        try (PreparedStatement statement = connection.prepareStatement("SELECT "
                + ManagedSchemaProjection.TOOL_EXECUTION.columns("e")
                + " FROM ma_tool_execution e JOIN ma_runtime_binding b ON b.binding_id = e.binding_id"
                + " WHERE b.tenant_id = ? AND e.harness_session_id = ? AND e.execution_state = 'ABANDONED'"
                + " AND e.execution_call_id LIKE '%:process' ORDER BY e.execution_call_id")) {
            JdbcRepositorySupport.setIdentity(statement, 1, tenantId);
            JdbcRepositorySupport.setIdentity(statement, 2, harnessSessionId);
            try (ResultSet rows = statement.executeQuery()) {
                while (rows.next()) {
                    abandoned.add(mapExecution(rows));
                }
            }
        }
        List<String> runs = new ArrayList<>();
        for (ToolExecutionRecord process : abandoned) {
            if (process.isBackgroundProcess() && ToolExecutionStopProof.holds(connection, process)) {
                String id = process.getExecutionCallId();
                runs.add(id.substring(0, id.length() - PROCESS_SUFFIX.length()));
            }
        }
        return List.copyOf(runs);
    }
}
