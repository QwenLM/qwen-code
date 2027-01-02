package com.alibaba.qwen.code.runtimebroker.schema;

import java.util.Set;
import java.util.stream.Collectors;
import java.util.stream.Stream;

/** Closed persistence domains of the fresh Managed Agent schema. */
public final class ManagedSchemaContract {
    /** Trace-only sanitized phase-timings column added to {@code ma_turn} and {@code ma_tool_execution} in V7. */
    public static final String COLUMN_PHASE_TIMINGS_JSON = "phase_timings_json";

    /** Maximum length in characters/UTF-8 bytes for {@link #COLUMN_PHASE_TIMINGS_JSON}. */
    public static final int PHASE_TIMINGS_JSON_MAX_LENGTH = 1024;

    public static final Set<String> TABLES_V1 =
            Set.of(
                    "ma_session",
                    "ma_session_worktree",
                    "ma_session_head",
                    "ma_turn",
                    "ma_user_message_queue",
                    "ma_user_message",
                    "ma_user_message_command",
                    "ma_session_journal_tx",
                    "ma_event_stream",
                    "ma_public_event",
                    "ma_message",
                    "ma_session_record",
                    "ma_agent_definition",
                    "ma_extension_package",
                    "ma_extension_source_import",
                    "ma_extension_settings",
                    "ma_extension_operation",
                    "ma_journal_pack",
                    "ma_resource",
                    "ma_resource_ref",
                    "ma_output_capture",
                    "ma_artifact",
                    "ma_request_receipt",
                    "ma_memory_store",
                    "ma_memory_entry",
                    "ma_user_instructions",
                    "ma_default_user_instructions",
                    "ma_side_query",
                    "ma_operation",
                    "ma_operation_work",
                    "ma_workspace",
                    "ma_workspace_access",
                    "ma_storage",
                    "ma_runtime_slot",
                    "ma_runtime_binding",
                    "ma_runtime_session",
                    "ma_tool_execution",
                    "ma_runtime_stage",
                    "ma_tenant_guard",
                    "ma_storage_owner",
                    "ma_read_lease",
                    "ma_channel_instance",
                    "ma_channel_binding",
                    "ma_pr_watch_binding",
                    "ma_delivery",
                    "ma_channel_segment",
                    "ma_schedule",
                    "ma_schedule_occurrence",
                    "ma_client_files_binding",
                    "ma_client_files_request",
                    "ma_terminal_ticket",
                    "ma_harness_request",
                    "ma_harness_contract",
                    "ma_harness_boot",
                    "ma_acp_connection",
                    "ma_acp_session_binding",
                    "ma_acp_control_request",
                    "ma_acp_ticket",
                    "ma_hosted_cleanup_retry",
                    "ma_wake_recovery_proof",
                    "ma_recovery_image");

    public static final Set<String> TABLES =
            Stream.concat(
                            TABLES_V1.stream(),
                            Stream.of(
                                    "ma_session_deliverable",
                                    "ma_session_deliverable_turn",
                                    "ma_tenant_quota",
                                    "ma_usage_rollup_hourly",
                                    "ma_ops_audit_log",
                                    "ma_ops_harness_drain",
                                    "ma_ops_tenant_throttle",
                                    "ma_workspace_git_journal",
                                    "ma_model_catalog",
                                    "ma_clone_gate",
                                    "ma_clone_claim",
                                    "ma_actor_workspace_order",
                                    "ma_automation_scheduler",
                                    "ma_session_title_history"))
                    .collect(Collectors.toUnmodifiableSet());

    private ManagedSchemaContract() {}

    public enum OperationKind {
        CLOSE,
        ARCHIVE,
        DELETE,
        UNARCHIVE,
        RENAME,
        CWD_CHANGE,
        CONTEXT_COMPRESSION,
        ACTION_RESPONSE,
        TASK_CANCEL,
        CHILD_SESSION_START,
        CHILD_SESSION_CLOSE,
        CHILD_WORKSPACE,
        SESSION_WORKTREE,
        OUTPUT_UPLOAD,
        OUTPUT_VERIFY,
        OUTPUT_FINISH,
        OBJECT_PUT,
        TOOL_RESULT_PROJECTION,
        SESSION_RESOURCE_GC,
        CAPTURE_GC,
        WORKSPACE_OPERATOR_RECOVERY,
        WORKSPACE_RECOVERY,
        STORAGE_MIGRATION,
        WORKSPACE_RETIREMENT,
        WORKSPACE_UPLOAD,
        CHANNEL_INGRESS,
        PR_WATCH_INJECT,
        SUBMIT_INPUT,
        CANCEL,
        SESSION_IMPORT
    }

    public enum ReceiptNamespace {
        SESSION_COMMAND,
        SESSION_CREATE_MODE,
        SESSION_CREATE_ACTOR,
        AGENT_DEFINITION,
        SOURCE_DEFINITION_PREPARATION,
        AUTOMATION,
        CHANNEL_INGRESS,
        PR_WATCH_INJECT,
        ACTION_DECISION,
        WORKSPACE_CREATE,
        EXTERNAL_STORAGE,
        EXTERNAL_WORKSPACE,
        MEMORY,
        SIDE_QUERY,
        RESOURCE_ALLOCATE,
        SESSION_IMPORT
    }

    public enum ReceiptScope {
        TENANT,
        ACTOR,
        SESSION,
        CHANNEL
    }

    public enum WorkKind {
        SESSION,
        RESOURCE,
        EXECUTION_ACK,
        RUNTIME_BINDING,
        RECOVERY_EVIDENCE
    }

    public enum ResourceOwnerKind {
        JOURNAL,
        NATIVE_SNAPSHOT,
        CAPTURE,
        ARTIFACT,
        MESSAGE,
        SESSION_RECORD,
        EVENT_STREAM,
        OPERATION,
        OPERATION_WORK,
        RECOVERY,
        HOSTED_CLEANUP,
        SIDE_QUERY,
        RUNTIME_STAGE
    }

    public enum DeliveryKind {
        CHANNEL,
        SESSION_MESSAGE,
        CHILD_RESULT
    }

    public enum HeadKind {
        MANAGED_SESSION,
        HARNESS
    }

    public enum GuardDomain {
        RUNTIME_PLACEMENT("placement"),
        OUTPUT_PUBLICATION("publication");

        private final String value;

        GuardDomain(String value) {
            this.value = value;
        }

        public String value() {
            return value;
        }
    }
}
