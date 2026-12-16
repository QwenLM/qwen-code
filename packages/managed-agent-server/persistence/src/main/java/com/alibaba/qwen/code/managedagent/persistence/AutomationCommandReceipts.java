package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.AutomationLedgerStore.CommandRow;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptNamespace;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptScope;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.Optional;

final class AutomationCommandReceipts {
    private final JdbcTemplate jdbc;
    private final TransactionTemplate commands;

    AutomationCommandReceipts(JdbcTemplate jdbc, TransactionTemplate commands) {
        this.jdbc = jdbc;
        this.commands = commands;
    }

    // Called under the Session lock. A delayed create must not become the recipient's schedule.
    String projectionActor(String tenantId, String sessionId, String scheduleId) {
        String owner = jdbc.query("SELECT COALESCE(owner_actor_key, creator_actor_key) FROM ma_session"
                        + " WHERE tenant_id = ? AND session_id = ?",
                (row, index) -> row.getString(1) == null ? "" : row.getString(1), tenantId, sessionId)
                .stream().findFirst().orElse("");
        if (!jdbc.queryForList("SELECT 1 FROM ma_request_receipt r JOIN ma_session s"
                + " ON r.tenant_id = s.tenant_id AND r.session_id = s.session_id"
                + " WHERE r.tenant_id = ? AND r.session_id = ? AND r.schedule_id = ?"
                + " AND r.namespace = 'AUTOMATION' AND r.state = 'PENDING'"
                + " AND s.execution_actor_key IS NOT NULL AND r.actor_id <> s.execution_actor_key"
                + " LIMIT 1 FOR UPDATE", tenantId, sessionId, scheduleId).isEmpty()) {
            throw new ManagedAgentException(403, "session_operation_forbidden",
                    "The automation was requested by a previous Session owner.");
        }
        return owner;
    }

    Optional<CommandRow> findCommand(String tenantId,
            String idempotencyKey) {
        return jdbc
                .query(
                        "SELECT " + ManagedSchemaProjection.REQUEST_RECEIPT.columns() + " FROM ma_request_receipt WHERE receipt_key = ? AND namespace = 'AUTOMATION' AND tenant_id = ? AND idempotency_key = ?",
                        (result, row) ->
                                new CommandRow(
                                        result.getString("tenant_id"),
                                        result.getString("idempotency_key"),
                                        result.getString("actor_id"),
                                        result.getString("request_digest"),
                                        result.getString("schedule_id"),
                                        result.getString("result_json")),
                        receiptKey(tenantId, idempotencyKey),
                        tenantId,
                        idempotencyKey)
                .stream()
                .findFirst();
    }

    void recordCommand(CommandRow command, long now) {
        insertCommand(null, command, now, command.resultJson());
    }

    /**
     * Claims (tenant, key) for one request before any side effect: the unique business key arbitrates, so
     * only one concurrent or retried caller owns the identity; the row's empty result marks it
     * unanswered. A claim whose requester dies mid-flight stays durable, which is what lets a
     * different request under the same key conflict instead of repeating the side effect.
     */
    boolean claimCommand(String sessionId, CommandRow command, long now) {
        return Boolean.TRUE.equals(commands.execute(status -> {
            // Serialize an automation claim with handover, which fences pending claims under this row lock.
            var transfers = jdbc.queryForList("SELECT execution_actor_key FROM ma_session"
                            + " WHERE tenant_id = ? AND session_id = ? FOR UPDATE",
                    String.class, command.tenantId(), sessionId);
            if (!transfers.isEmpty() && transfers.getFirst() != null
                    && !command.actorId().equals(transfers.getFirst())) {
                throw new ManagedAgentException(403, "session_operation_forbidden",
                        "Only the Session owner manages its automations.");
            }
            if (insertCommand(sessionId, command, now, "") == 1) {
                return true;
            }
            // A matching retry starts a fresh claim wait. Never rebind the durable idempotency key.
            jdbc.update("UPDATE ma_request_receipt SET gmt_modified = ? WHERE receipt_key = ?"
                            + " AND namespace = 'AUTOMATION' AND tenant_id = ? AND session_id = ?"
                            + " AND actor_id = ? AND request_digest = ? AND state = 'PENDING'",
                    now, receiptKey(command.tenantId(), command.idempotencyKey()), command.tenantId(),
                    sessionId, command.actorId(), command.requestDigest());
            return false;
        }));
    }

    /**
     * Fills in the answer of a claim, guarded both ways: only the row's own request writes its
     * answer, and only while it stays unanswered — a late re-driven mutation can neither steal
     * another request's row nor overwrite a completed result.
     */
    boolean settleCommand(String tenantId, String idempotencyKey,
            String requestDigest, String actorId, String resultJson) {
        return jdbc.update(
                        "UPDATE ma_request_receipt SET gmt_modified = " + ManagedSchemaTime.SQL_NOW + ", result_json = ?, state = 'COMPLETED' WHERE"
                            + " receipt_key = ? AND namespace = 'AUTOMATION' AND tenant_id = ? AND"
                            + " idempotency_key = ? AND request_digest = ? AND actor_id = ? AND"
                            + " result_json = ''",
                        resultJson,
                        receiptKey(tenantId, idempotencyKey),
                        tenantId,
                        idempotencyKey,
                        requestDigest,
                        actorId)
                > 0;
    }

    /**
     * Releases a claim whose operation the Harness definitively refused: a 4xx answer commits
     * nothing, so the key goes back to its owner rather than burning it — guarded the same way, so
     * only the claim's own unanswered row is ever removed.
     */
    boolean releaseCommand(String tenantId, String idempotencyKey,
            String requestDigest, String actorId) {
        return jdbc.update(
                        "DELETE FROM ma_request_receipt WHERE receipt_key = ? AND namespace ="
                                + " 'AUTOMATION' AND tenant_id = ? AND idempotency_key = ? AND"
                                + " request_digest = ? AND actor_id = ? AND result_json = ''",
                        receiptKey(tenantId, idempotencyKey),
                        tenantId,
                        idempotencyKey,
                        requestDigest,
                        actorId)
                > 0;
    }

    private static String receiptKey(String tenantId, String idempotencyKey) {
        return ManagedSchemaKeys.receiptKey(ReceiptNamespace.AUTOMATION, tenantId,
                ReceiptScope.TENANT, tenantId, idempotencyKey);
    }

    private int insertCommand(String sessionId, CommandRow command, long now, String result) {
        return jdbc.update(
                "INSERT IGNORE INTO ma_request_receipt (receipt_key, namespace, tenant_id, scope_kind, scope_ref, scope_id,"
                        + " idempotency_key, idempotency_digest, actor_id, request_digest, schedule_id, session_id, state,"
                        + " result_json, gmt_create, gmt_modified)"
                        + " VALUES (?, 'AUTOMATION', ?, 'TENANT', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                receiptKey(command.tenantId(), command.idempotencyKey()),
                command.tenantId(),
                ManagedSchemaKeys.identity(ManagedIdentityRefs.receiptScopeRef(command.tenantId(), command.tenantId())),
                ManagedSchemaKeys.identity(command.tenantId()),
                command.idempotencyKey(),
                ManagedSchemaKeys.key(command.idempotencyKey()),
                command.actorId(),
                command.requestDigest(),
                command.scheduleId(),
                sessionId,
                result.isEmpty() ? "PENDING" : "COMPLETED",
                result,
                now,
                now);
    }
}
