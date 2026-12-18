package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore.DispatchRuntime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.lang3.StringUtils;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.util.LinkedHashMap;
import java.util.Map;

/** The child-dispatch Runtime receipt pair: the write guarded by the submitted
 * Turn's Workspace row, and the read the warm fallback uses to recover the
 * child's original binding. */
final class ChildDispatchRuntimeRelay {
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final String CHILD_DISPATCH = "CHILD_TURN_RUNTIME";

    private final JdbcTemplate jdbc;
    private final TransactionTemplate transactions;

    ChildDispatchRuntimeRelay(JdbcTemplate jdbc, TransactionTemplate transactions) {
        this.jdbc = jdbc;
        this.transactions = transactions;
    }

    private record SubmittedTurn(String id, Long completedAt, boolean submitted) { }

    void recordDispatchRuntime(String tenant, String child, String promptId, String workspaceId,
            long workspaceGeneration, DispatchRuntime runtime) {
        if (runtime == null || StringUtils.isBlank(runtime.bindingId()) || runtime.generation() <= 0) {
            throw new IllegalArgumentException("Invalid child dispatch Runtime");
        }
        String key = ManagedSchemaKeys.key(child, promptId);
        transactions.executeWithoutResult(transaction -> {
            // Lock ma_session before ma_turn to preserve the repository-wide session -> turn lock order.
            var sessions = jdbc.queryForList(
                    "SELECT session_id FROM ma_session WHERE tenant_id=? AND session_id=?"
                            + " AND parent_session_id IS NOT NULL AND workspace_id=? AND workspace_generation=?"
                            + " FOR UPDATE",
                    String.class, tenant, child, workspaceId, workspaceGeneration);
            if (sessions.size() != 1) {
                throw new IllegalStateException("No submitted child Turn in the selected Workspace");
            }
            var turns = jdbc.query(
                    "SELECT turn_id, completed_at, is_submission_attempted, harness_event_epoch"
                            + " FROM ma_turn WHERE tenant_id=? AND session_id=? AND prompt_id=? FOR UPDATE",
                    (row, index) -> new SubmittedTurn(row.getString("turn_id"), row.getObject("completed_at", Long.class),
                            row.getBoolean("is_submission_attempted") || row.getString("harness_event_epoch") != null),
                    tenant, child, promptId);
            if (turns.size() != 1) {
                throw new IllegalStateException("No submitted child Turn in the selected Workspace");
            }
            var original = dispatchRuntime(tenant, child, promptId);
            if (original != null) {
                if (!original.equals(runtime)) {
                    throw new IllegalStateException("Child dispatch Runtime changed");
                }
                return;
            }
            if (!turns.getFirst().submitted() || turns.getFirst().completedAt() != null) {
                throw new IllegalStateException("Child Turn is not awaiting a dispatch acknowledgement");
            }
            Map<String, Object> wire = new LinkedHashMap<>();
            wire.put("bindingId", runtime.bindingId());
            wire.put("generation", runtime.generation());
            String result = MAPPER.valueToTree(wire).toString();
            ManagedReceipts.insertCommand(jdbc, tenant, CHILD_DISPATCH, key, ManagedSchemaKeys.key(result),
                    child, turns.getFirst().id(), "COMPLETED", null, null, result, System.currentTimeMillis());
        });
    }

    DispatchRuntime dispatchRuntime(String tenant, String child, String promptId) {
        var receipt = ManagedReceipts.command(jdbc, tenant, CHILD_DISPATCH, ManagedSchemaKeys.key(child, promptId), false);
        if (receipt == null) {
            return null;
        }
        if (!child.equals(receipt.sessionId()) || !"COMPLETED".equals(receipt.state())) {
            throw new IllegalStateException("Invalid child dispatch receipt");
        }
        try {
            JsonNode node = MAPPER.readTree(receipt.resultJson());
            if (node == null || !node.isObject() || node.size() != 2
                    || !node.path("bindingId").isTextual() || StringUtils.isBlank(node.path("bindingId").asText())
                    || !node.path("generation").isIntegralNumber()
                    || !node.path("generation").canConvertToLong()
                    || node.path("generation").asLong() <= 0) {
                throw new IllegalStateException("Invalid child dispatch Runtime");
            }
            return new DispatchRuntime(node.path("bindingId").asText(), node.path("generation").asLong());
        } catch (IOException error) {
            throw new IllegalStateException("Invalid child dispatch Runtime", error);
        }
    }
}
