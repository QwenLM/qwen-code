-- Managed Agent schema V22: narrow fifteen hardened Group B, C, and E columns across twelve tables from LONGTEXT to TEXT (65,535 bytes max) or MEDIUMTEXT (16,777,215 bytes max) after writer and config bounds hardening (PR #23343).
-- Not marked compatible: column type narrowing is outside the additive compat policy, so older builds refuse a V22 catalog.

-- Six columns narrowed from LONGTEXT to TEXT (65,535 bytes max).

ALTER TABLE ma_event_stream
    MODIFY COLUMN output_ranges_json TEXT NULL
        COMMENT 'Serialized output ranges referenced by the stream projection.';

ALTER TABLE ma_operation
    MODIFY COLUMN lifecycle_effects_receipt_json TEXT NULL
        COMMENT 'Durable receipt describing completed lifecycle side effects.';

ALTER TABLE ma_storage
    MODIFY COLUMN registration_json TEXT NULL
        COMMENT 'Verified storage registration and backend-specific identity.';

ALTER TABLE ma_side_query
    MODIFY COLUMN usage_json TEXT NULL
        COMMENT 'Safe provider usage accounting, absent when unknown.';

ALTER TABLE ma_session_worktree
    MODIFY COLUMN plan_json TEXT NOT NULL
        COMMENT 'Frozen worktree creation or removal plan.';

ALTER TABLE ma_session_worktree
    MODIFY COLUMN identity_json TEXT NULL
        COMMENT 'Verified Git worktree and filesystem identity.';

-- Nine columns narrowed from LONGTEXT to MEDIUMTEXT (16,777,215 bytes max).

ALTER TABLE ma_session_record
    MODIFY COLUMN options_json MEDIUMTEXT NULL
        COMMENT 'Serialized choices offered by a public approval Action.';

ALTER TABLE ma_workspace
    MODIFY COLUMN conflict_paths MEDIUMTEXT NULL
        COMMENT 'Serialized paths involved in a child Workspace merge conflict.';

ALTER TABLE ma_extension_package
    MODIFY COLUMN permission_declarations_json MEDIUMTEXT NULL
        COMMENT 'Compiled extension permission declarations (such as skill allowedTools) for policy evaluation.';

ALTER TABLE ma_tool_execution
    MODIFY COLUMN reference_json MEDIUMTEXT NOT NULL
        COMMENT 'Serialized execution reference pinned at admission.';

ALTER TABLE ma_tool_execution
    MODIFY COLUMN result_json MEDIUMTEXT NULL
        COMMENT 'Serialized durable result returned on completion or replay.';

ALTER TABLE ma_runtime_stage
    MODIFY COLUMN entry_json MEDIUMTEXT NOT NULL
        COMMENT 'Serialized delivery entry with resource references; bytes live in the resource store.';

ALTER TABLE ma_channel_instance
    MODIFY COLUMN policy_json MEDIUMTEXT NOT NULL
        COMMENT 'Serialized channel routing and execution policy.';

ALTER TABLE ma_client_files_request
    MODIFY COLUMN payload_json MEDIUMTEXT NOT NULL
        COMMENT 'Opaque JSON-RPC request forwarded to the browser, size-bounded by the service.';

ALTER TABLE ma_client_files_request
    MODIFY COLUMN response_json MEDIUMTEXT NULL
        COMMENT 'Opaque JSON-RPC response returned by the browser, size-bounded by the service.';
