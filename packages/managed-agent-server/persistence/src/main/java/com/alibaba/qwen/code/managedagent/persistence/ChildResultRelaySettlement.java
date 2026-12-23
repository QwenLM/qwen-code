package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore.RelayRow;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.List;
import java.util.Set;

final class ChildResultRelaySettlement {
    private ChildResultRelaySettlement() {
    }

    static void retainCloseDebt(JdbcTemplate jdbc, TransactionTemplate transactions, ObjectMapper mapper,
            RelayRow row, String owner, String classification, String childSessionId,
            long retryDelayMillis, String lastError, long leaseMillis, long now) {
        if (!Set.of("done", "unknown").contains(classification)) {
            throw new IllegalArgumentException("Unknown close-debt classification " + classification);
        }
        if ("CHILD_SESSION_CLOSE".equals(row.operationKind())) {
            throw new IllegalArgumentException("A close-debt row cannot retain another close debt");
        }
        BrokerValues.requireChildRunId(row.childRunId(), "childRunId");
        BrokerValues.requireOperationId(row.childRunId(), "childRunId");
        transactions.executeWithoutResult(status -> {
            int changed = jdbc.update("UPDATE ma_operation SET state = ?, claim_owner = NULL, claim_until = NULL,"
                            + " result_json = ?, gmt_modified = ? WHERE operation_ref = ? AND claim_owner = ?"
                            + " AND claim_generation = ?",
                    classification, JdbcChildResultRelayStore.resultBody(childSessionId, lastError), now,
                    ManagedSchemaKeys.identity(JdbcChildResultRelayStore.operationKey(
                            row.operationKind(), row.tenantId(), row.parentSessionId(), row.childRunId())),
                    owner, row.claimGeneration());
            if (changed != 1) {
                return;
            }
            String request = mapper.createObjectNode().put("version", 1).put("creationKey", row.creationKey()).toString();
            jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_kind, operation_id,"
                            + " tenant_id, session_id, target_kind, target_id, request_digest, request_json, result_json,"
                            + " state, phase, claim_owner, claim_generation, claim_until, available_at, gmt_create, gmt_modified)"
                            + " VALUES (?, ?, ?, 'CHILD_SESSION_CLOSE', ?, ?, ?, 'CHILD_RUN', ?, ?, ?, ?,"
                            + " 'close_debt', 'CLOSING', ?, 1, " + ManagedSchemaTime.SQL_NOW + " + ?, " + ManagedSchemaTime.SQL_NOW + " + ?, ?, ?)",
                    ManagedSchemaKeys.identity(JdbcChildResultRelayStore.operationKey(
                            "CHILD_SESSION_CLOSE", row.tenantId(), row.parentSessionId(), row.childRunId())),
                    "SESSION", ManagedSchemaKeys.identity(row.parentSessionId()), row.childRunId(), row.tenantId(),
                    row.parentSessionId(), ManagedSchemaKeys.identity(row.childRunId()),
                    ManagedSchemaKeys.key(request), request,
                    JdbcChildResultRelayStore.resultBody(childSessionId, lastError), owner, leaseMillis, retryDelayMillis, now, now);
            recordDelivery(jdbc, row, childSessionId, "done".equals(classification) ? "delivered" : classification, now);
        });
    }

    static void classify(JdbcTemplate jdbc, TransactionTemplate transactions,
            RelayRow row, String owner, String state, String lastError, long now) {
        if (!Set.of("done", "orphaned", "unknown").contains(state)) {
            throw new IllegalArgumentException("Unknown child result classification " + state);
        }
        transactions.executeWithoutResult(status -> {
            int changed = jdbc.update("UPDATE ma_operation SET state = ?, result_json = ?, claim_owner = NULL,"
                            + " claim_until = NULL, gmt_modified = ?, completed_at = ? WHERE operation_ref = ?"
                            + " AND claim_owner = ? AND claim_generation = ?",
                    state, JdbcChildResultRelayStore.resultBody(row.childSessionId(), lastError), now, now,
                    ManagedSchemaKeys.identity(JdbcChildResultRelayStore.operationKey(
                            row.operationKind(), row.tenantId(), row.parentSessionId(), row.childRunId())),
                    owner, row.claimGeneration());
            if (changed == 1 && !"CHILD_SESSION_CLOSE".equals(row.operationKind())) {
                recordDelivery(jdbc, row, row.childSessionId(), "done".equals(state) ? "delivered" : state, now);
            }
        });
    }

    private static void recordDelivery(JdbcTemplate jdbc, RelayRow row, String child, String transport, long now) {
        String delivery = lockedDeliveryState(jdbc, row.tenantId(), row.parentSessionId(), row.childRunId());
        String reception = Set.of("accepted", "consumed").contains(delivery == null ? "" : delivery) ? "accepted" : "pending";
        String consumption = "consumed".equals(delivery) ? "consumed" : "pending";
        byte[] sourceScopeId = ManagedSchemaKeys.identity(row.parentSessionId());
        int updated = jdbc.update("UPDATE ma_delivery SET transport_state = ?, reception_state = ?,"
                        + " consumption_state = ?, gmt_modified = ?"
                        + " WHERE delivery_kind = 'CHILD_RESULT' AND tenant_id = ?"
                        + " AND source_scope_id = ? AND delivery_id = ?",
                transport, reception, consumption, now,
                row.tenantId(), sourceScopeId, row.childRunId());
        if (updated == 0) {
            jdbc.update("INSERT INTO ma_delivery (delivery_kind, tenant_id, source_scope_id, source_session_id,"
                            + " target_session_id, delivery_id, creation_key, payload_json, transport_state, reception_state,"
                            + " consumption_state, gmt_create, gmt_modified) VALUES ('CHILD_RESULT', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                            + " ON DUPLICATE KEY UPDATE transport_state = VALUES(transport_state),"
                            + " reception_state = VALUES(reception_state), consumption_state = VALUES(consumption_state),"
                            + " gmt_modified = VALUES(gmt_modified)",
                    row.tenantId(), sourceScopeId,
                    child == null ? row.parentSessionId() : child, row.parentSessionId(),
                    row.childRunId(), row.creationKey(), JdbcChildResultRelayStore.resultBody(child, null),
                    transport, reception, consumption, now, now);
        }
    }

    private static String lockedDeliveryState(JdbcTemplate jdbc, String tenantId,
            String parentSessionId, String childRunId) {
        List<String> rows = jdbc.query(
                "SELECT delivery_state FROM ma_session_record WHERE tenant_id = ? AND session_id = ?"
                        + " AND domain = 'child_run' AND record_id = ? FOR UPDATE",
                (result, row) -> result.getString("delivery_state"),
                tenantId, parentSessionId, childRunId);
        return rows.isEmpty() ? null : rows.getFirst();
    }
}
