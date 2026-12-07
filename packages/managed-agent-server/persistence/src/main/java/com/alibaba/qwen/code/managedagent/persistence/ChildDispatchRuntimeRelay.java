package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore.DispatchRuntime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;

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
        String key = ManagedSchemaKeys.key(child, promptId);
        transactions.executeWithoutResult(transaction -> {
            var turns = jdbc.query("SELECT t.turn_id, t.completed_at, t.is_submission_attempted, t.harness_event_epoch FROM ma_turn t JOIN ma_session s"
                            + " ON s.tenant_id=t.tenant_id AND s.session_id=t.session_id"
                            + " WHERE t.tenant_id=? AND t.session_id=? AND t.prompt_id=? AND s.parent_session_id IS NOT NULL"
                            + " AND s.workspace_id=? AND s.workspace_generation=? FOR UPDATE",
                    (row, index) -> new SubmittedTurn(row.getString("turn_id"), row.getObject("completed_at", Long.class),
                            row.getBoolean("is_submission_attempted") || row.getString("harness_event_epoch") != null),
                    tenant, child, promptId, workspaceId, workspaceGeneration);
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
            String result = MAPPER.valueToTree(runtime).toString();
            ManagedReceipts.insertCommand(jdbc, tenant, CHILD_DISPATCH, key, ManagedSchemaKeys.key(result),
                    child, turns.getFirst().id(), "COMPLETED", null, System.currentTimeMillis());
            jdbc.update("UPDATE ma_request_receipt SET result_json=? WHERE receipt_key=?", result,
                    ManagedReceipts.commandKey(tenant, CHILD_DISPATCH, key));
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
            return MAPPER.readValue(receipt.resultJson(), DispatchRuntime.class);
        } catch (IOException error) {
            throw new IllegalStateException("Invalid child dispatch Runtime", error);
        }
    }
}
