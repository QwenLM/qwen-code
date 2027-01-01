package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.OperationKind;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptNamespace;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptScope;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.UUID;

/** Writes the durable operation and the decision slot of one admitted Action response. */
final class ActionResponseAdmission {
    private ActionResponseAdmission() {
    }

    static String insert(JdbcTemplate jdbc, TraceContext trace, String tenantId, String sessionId,
            String actionId, long inputRevision, String actionScope, String actorDigest, String key,
            String requestDigest, String requestJson, String decision, long now) {
        String op = "op_" + UUID.randomUUID().toString().replace("-", "");
        String operationRef = ManagedIdentityRefs.operationRef(OperationKind.ACTION_RESPONSE.name(),
                tenantId, "SESSION", sessionId, sessionId, op);
        jdbc.update(
                "INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, target_kind, target_id, tenant_id, session_id, operation_id, operation_kind, actor_digest, idempotency_key, idempotency_digest, request_digest, request_json, phase, state, admission_stage, delivery_state, session_status_before, available_at, gmt_create, gmt_modified, action_id, traceparent, tracestate) VALUES (?, ?, ?, 'SESSION', ?, ?, ?, ?, 'ACTION_RESPONSE', ?, ?, ?, ?, ?, 'PENDING', 'PENDING', 'JAVA_DURABLE', 'PENDING', 'ACTIVE', ?, ?, ?, ?, ?, ?)",
                ManagedSchemaKeys.identity(operationRef), "SESSION", ManagedSchemaKeys.identity(sessionId), ManagedSchemaKeys.identity(sessionId), tenantId, sessionId, op,
                actorDigest, key, ManagedSchemaKeys.key(key), requestDigest, requestJson, now, now, now, actionId,
                trace == null ? null : trace.traceparent(),
                trace == null ? null : trace.tracestate());
        jdbc.update(
                "INSERT INTO ma_request_receipt (receipt_key, namespace, tenant_id, scope_kind, scope_ref, scope_id, idempotency_key, idempotency_digest, request_digest, state, session_id, action_id, action_version, result_operation_ref, gmt_create, gmt_modified) VALUES (?, 'ACTION_DECISION', ?, 'SESSION', ?, ?, ?, ?, ?, 'ADMITTED', ?, ?, ?, ?, ?, ?)",
                ManagedSchemaKeys.receiptKey(ReceiptNamespace.ACTION_DECISION, tenantId, ReceiptScope.SESSION, actionScope, actionId),
                tenantId, ManagedSchemaKeys.identity(ManagedIdentityRefs.receiptScopeRef(tenantId, actionScope)), ManagedSchemaKeys.identity(actionScope), actionId, ManagedSchemaKeys.key(actionId), decision,
                sessionId, actionId, inputRevision, ManagedSchemaKeys.identity(operationRef), now, now);
        return op;
    }
}
