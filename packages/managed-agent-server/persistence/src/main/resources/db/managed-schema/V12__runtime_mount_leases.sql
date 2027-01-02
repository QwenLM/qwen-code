ALTER TABLE ma_runtime_session
    ADD COLUMN mount_claim_hash CHAR(64)
        COMMENT 'Digest of the latest mount claim for this Runtime Session.' AFTER last_active_at;

ALTER TABLE ma_runtime_session
    ADD COLUMN mount_operation_id CHAR(36)
        COMMENT 'Fencing token of the Broker operation holding the mount.' AFTER mount_claim_hash;

ALTER TABLE ma_runtime_session
    ADD COLUMN mount_operation_until BIGINT UNSIGNED
        COMMENT 'Database-clock expiry of the mount operation in milliseconds.' AFTER mount_operation_id;
