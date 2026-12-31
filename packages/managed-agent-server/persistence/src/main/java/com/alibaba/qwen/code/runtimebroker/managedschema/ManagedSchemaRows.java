package com.alibaba.qwen.code.runtimebroker.managedschema;

import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.sql.Types;
import java.time.LocalDateTime;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/** Reads raw SQL rows while decoding only declared UTF-8 identity columns. */
public final class ManagedSchemaRows {
    private static final Set<String> BOOLEANS = Set.of(
            "has_activity_diagnostics",
            "is_accepted_complete",
            "is_activation_record",
            "is_archived",
            "is_ask_user_question_enabled",
            "owner_only",
            "is_cancel_requested",
            "is_catalog_listed",
            "is_default",
            "is_deleted",
            "is_drain_requested",
            "is_enabled",
            "is_rewind_pending",
            "is_paused",
            "is_plan_enabled",
            "is_projection_pending",
            "is_provision_seeded",
            "is_publication_retention_registered",
            "is_quarantined",
            "is_recovery_protected",
            "is_replay_floor_pending",
            "is_resource_gc_completed",
            "is_submission_attempted",
            "is_terminal",
            "is_truncated",
            "is_verification_ready",
            "is_wake_pending",
            "is_wake_scan_pending",
            "is_workspace_bound",
            "is_write_evidence");
    private static final Set<String> IDENTITIES =
            Set.of(
                    "tenant_id",
                    "workspace_id",
                    "session_id",
                    "memory_store_id",
                    "memory_id",
                    "parent_session_id",
                    "root_session_id",
                    "original_tenant",
                    "original_workspace",
                    "source_session_id",
                    "target_session_id",
                    "harness_session_id",
                    "operation_id",
                    "retirement_operation_id",
                    "fence_operation_id",
                    "idempotency_key",
                    "scope_id",
                    "target_id",
                    "agent_id",
                    "model_id",
                    "channel_id",
                    "schedule_id",
                    "record_id",
                    "resource_id",
                    "publication_id",
                    "capture_id",
                    "slot_key",
                    "event_id",
                    "source_key",
                    "stream_id",
                    "output_stream_id",
                    "resource_kind",
                    "sender_session_id",
                    "child_session_id",
                    "message_id",
                    "artifact_id",
                    "result_id",
                    "occurrence_key",
                    "turn_id",
                    "prompt_id",
                    "wake_seal_parked_prompt_id",
                    "item_id",
                    "action_id",
                    "task_id",
                    "decision_receipt_id",
                    "receipt_id",
                    "child_run_id",
                    "child_workspace_id",
                    "parent_workspace_id",
                    "segment_id",
                    "creation_key",
                    "lease_id",
                    "binding_id",
                    "active_binding_id",
                    "runtime_session_id",
                    "storage_id",
                    "isolation_key",
                    "workspace_generation",
                    "capability_digest",
                    "credential_key_id",
                    "runtime_credential_key_id",
                    "runtime_instance_id",
                    "runtime_lease_id",
                    "provision_request_id",
                    "operation_owner",
                    "dispatch_owner",
                    "loss_evidence_id",
                    "tool_call_id",
                    "execution_call_id",
                    "claim_owner",
                    "policy_version",
                    "kind",
                    "object_key",
                    "capture_object_key",
                    "object_version_id",
                    "encryption_key_id",
                    "publish_command_id",
                    "harness_boot_id",
                    "harness_instance_id",
                    "harness_owner_boot_id",
                    "harness_event_epoch",
                    "workspace_storage_id",
                    "context_config_ref",
                    "workspace_config_ref",
                    "workspace_policy_ref",
                    "parent_child_run_id",
                    "writer_id",
                    "latest_checkpoint_resource_id",
                    "activation_id",
                    "activation_worker_id",
                    "transaction_id",
                    "command_id",
                    "content_part_id",
                    "active_operation_id",
                    "finish_operation_id",
                    "finish_predecessor_id",
                    "terminal_resource_id",
                    "admission_resource_id",
                    "config_ref",
                    "policy_ref",
                    "account_id",
                    "route_id",
                    "sender_id",
                    "chat_id",
                    "thread_id",
                    "lease_owner",
                    "run_id",
                    "record_resource_id",
                    "actor_id",
                    "creator_actor_key",
                    "owner_actor_key",
                    "operation_ref",
                    "scope_ref",
                    "owner_ref",
                    "physical_id",
                    "holder_id",
                    "request_id",
                    "execution_storage_id",
                    "command_ref",
                    "actor_scope_ref",
                    "result_operation_ref",
                    "deletion_operation_ref",
                    "evidence_resource_ref",
                    "body_resource_ref",
                    "artifact_refs_resource_ref",
                    "manifest_resource_ref",
                    "seal_manifest_resource_ref",
                    "decision_scope",
                    "hook_once_key",
                    "hook_occurrence_id",
                    "hook_definition_id",
                    "source_scope_id",
                    "delivery_id",
                    "runtime_binding_id");

    private ManagedSchemaRows() {}

    public static Map<String, Object> read(ResultSet result) throws SQLException {
        var columns = result.getMetaData();
        Map<String, Object> row = new LinkedHashMap<>();
        for (int index = 1; index <= columns.getColumnCount(); index++) {
            String label = columns.getColumnLabel(index).toLowerCase(Locale.ROOT);
            Object value = value(result, index, columns.getColumnType(index), label);
            if (value instanceof byte[] bytes && IDENTITIES.contains(label)) {
                value = utf8(bytes, label);
            } else if (value instanceof LocalDateTime timestamp) {
                value = Timestamp.valueOf(timestamp);
            }
            row.put(label, value);
        }
        return row;
    }

    public static String identity(ResultSet result, String label) throws SQLException {
        byte[] bytes = result.getBytes(label);
        return bytes == null ? null : utf8(bytes, label);
    }

    private static Object value(ResultSet result, int index, int type, String label)
            throws SQLException {
        Object value;
        if (type == Types.TINYINT && BOOLEANS.contains(label)) {
            value = result.getBoolean(index);
        } else {
            value = switch (type) {
                case Types.BOOLEAN, Types.BIT -> result.getBoolean(index);
                case Types.BIGINT -> result.getLong(index);
                case Types.INTEGER, Types.SMALLINT, Types.TINYINT -> result.getInt(index);
                case Types.DECIMAL, Types.NUMERIC -> result.getBigDecimal(index);
                case Types.BINARY, Types.VARBINARY, Types.LONGVARBINARY, Types.BLOB ->
                        result.getBytes(index);
                case Types.CHAR, Types.VARCHAR, Types.LONGVARCHAR, Types.CLOB ->
                        result.getString(index);
                case Types.TIMESTAMP -> timestamp(result, index);
                default -> result.getObject(index);
            };
        }
        return result.wasNull() ? null : value;
    }

    private static Timestamp timestamp(ResultSet result, int index) throws SQLException {
        if ("DATETIME".equalsIgnoreCase(result.getMetaData().getColumnTypeName(index))) {
            var local = result.getObject(index, LocalDateTime.class);
            return local == null ? null : Timestamp.valueOf(local);
        }
        return result.getTimestamp(index);
    }

    private static String utf8(byte[] bytes, String label) throws SQLException {
        try {
            return StandardCharsets.UTF_8
                    .newDecoder()
                    .onMalformedInput(CodingErrorAction.REPORT)
                    .onUnmappableCharacter(CodingErrorAction.REPORT)
                    .decode(ByteBuffer.wrap(bytes))
                    .toString();
        } catch (CharacterCodingException exception) {
            throw new SQLException("Identity column is not valid UTF-8: " + label, exception);
        }
    }
}
