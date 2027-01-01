-- Managed Agent schema V19: narrow the remaining 18 proven bounded Group A columns across 13 tables from LONGTEXT to TEXT (65,535 bytes max).
-- Not marked compatible: column type narrowing is outside the additive compat policy, so older builds refuse a V19 catalog.

ALTER TABLE ma_session
    MODIFY COLUMN model_config_ciphertext TEXT NULL
        COMMENT 'Encrypted Session model configuration.';

ALTER TABLE ma_session_deliverable
    MODIFY COLUMN metadata_json TEXT NULL
        COMMENT 'Optional flat primitive metadata JSON map.';

ALTER TABLE ma_session_journal_tx
    MODIFY COLUMN operation TEXT NOT NULL
        COMMENT 'Private journal operation associated with the transaction.';

ALTER TABLE ma_pr_watch_binding
    MODIFY COLUMN events_json TEXT NOT NULL
        COMMENT 'Serialized enabled PR-watch transition set.';

ALTER TABLE ma_ops_audit_log
    MODIFY COLUMN result_json TEXT NOT NULL
        COMMENT 'Serialized response payload replayed for matching idempotent retries.';

ALTER TABLE ma_side_query
    MODIFY COLUMN source_json TEXT NOT NULL
        COMMENT 'Frozen journal prefix and conversation boundaries.';

ALTER TABLE ma_operation
    MODIFY COLUMN verification_request_json TEXT NULL
        COMMENT 'Frozen request used for asynchronous output verification.';

ALTER TABLE ma_extension_package
    MODIFY COLUMN manifest_json TEXT NOT NULL
        COMMENT 'Validated extension package manifest.';

ALTER TABLE ma_extension_package
    MODIFY COLUMN source_json TEXT NULL
        COMMENT 'External source identity, exact business revision and verified source digest, null for direct uploads.';

ALTER TABLE ma_extension_package
    MODIFY COLUMN standalone_skill_json TEXT NULL
        COMMENT 'Compiled standalone Skill metadata for the initial Session catalog.';

ALTER TABLE ma_extension_source_import
    MODIFY COLUMN request_json TEXT NOT NULL
        COMMENT 'Original exact source reference and target, without locations or credentials.';

ALTER TABLE ma_extension_settings
    MODIFY COLUMN encrypted_values TEXT NOT NULL
        COMMENT 'Encrypted serialized extension setting values.';

ALTER TABLE ma_extension_settings
    MODIFY COLUMN configured_keys_json TEXT NOT NULL
        COMMENT 'Configured setting names, without their secret values.';

ALTER TABLE ma_runtime_binding
    MODIFY COLUMN provision_seed_ciphertext TEXT NULL
        COMMENT 'Encrypted provisioning seed retained for idempotent provisioning.';

ALTER TABLE ma_runtime_binding
    MODIFY COLUMN runtime_credential_ciphertext TEXT NULL
        COMMENT 'Encrypted credential used to contact the Runtime.';

ALTER TABLE ma_channel_segment
    MODIFY COLUMN provider_receipt_json TEXT NULL
        COMMENT 'Write-once provider receipt for the segment, null until receipted.';

ALTER TABLE ma_delivery
    MODIFY COLUMN provider_receipt_json TEXT NULL
        COMMENT 'Receipt returned by the external delivery provider.';

ALTER TABLE ma_delivery
    MODIFY COLUMN payload_json TEXT NOT NULL
        COMMENT 'Serialized work or delivery payload.';
