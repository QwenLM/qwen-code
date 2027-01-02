-- Managed Agent schema V16: per-tenant runtime host model catalog and per-session / per-turn
-- frozen model context-window and reasoning-capability snapshots.

CREATE TABLE ma_model_catalog (
    tenant_id VARCHAR(36) NOT NULL COMMENT 'Tenant identity used for isolation.',
    revision BIGINT UNSIGNED NOT NULL COMMENT 'Optimistic concurrency revision of the dynamic model catalog.',
    catalog_json MEDIUMTEXT NOT NULL COMMENT 'Canonical JSON array of host-published model catalog entries.',
    gmt_create BIGINT UNSIGNED NOT NULL COMMENT 'Record creation time in Unix epoch milliseconds.',
    gmt_modified BIGINT UNSIGNED NOT NULL COMMENT 'Last record update time in Unix epoch milliseconds.',
    CONSTRAINT uk_ma_model_catalog_business_key UNIQUE (tenant_id),
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'Database-generated identity of this row.',
    CONSTRAINT pk_ma_model_catalog_id PRIMARY KEY (id),
    CONSTRAINT ck_ma_model_catalog_revision CHECK (revision >= 1 AND revision <= 9007199254740991)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin COMMENT='Host-published per-tenant runtime model catalog.';

ALTER TABLE ma_session
    ADD COLUMN model_context_window BIGINT UNSIGNED
        COMMENT 'Context window size in tokens for the selected catalog model.';

ALTER TABLE ma_session
    ADD COLUMN model_reasoning_efforts VARCHAR(64)
        COMMENT 'Comma-separated supported reasoning effort tiers declared by the catalog for the selected model.';

ALTER TABLE ma_session
    ADD COLUMN is_host_catalog_model TINYINT UNSIGNED NOT NULL DEFAULT 0
        COMMENT 'Whether the selected model came from the runtime host model catalog.';

ALTER TABLE ma_session
    ADD CONSTRAINT ck_ma_session_model_context_window CHECK (
        model_context_window IS NULL
        OR (model_id IS NOT NULL AND model_revision >= 1
            AND model_context_window >= 1 AND model_context_window <= 9007199254740991)
    );

ALTER TABLE ma_session
    ADD CONSTRAINT ck_ma_session_model_reasoning_efforts CHECK (
        model_reasoning_efforts IS NULL
        OR (model_id IS NOT NULL AND model_revision >= 1
            AND CHAR_LENGTH(model_reasoning_efforts) >= 3 AND CHAR_LENGTH(model_reasoning_efforts) <= 64)
    );

ALTER TABLE ma_session
    ADD CONSTRAINT ck_ma_session_host_catalog_model CHECK (
        is_host_catalog_model = 0
        OR (is_host_catalog_model = 1 AND model_id IS NOT NULL AND model_revision >= 1)
    );

ALTER TABLE ma_turn
    ADD COLUMN model_context_window BIGINT UNSIGNED
        COMMENT 'Context window size in tokens frozen for this Turn.';

ALTER TABLE ma_turn
    ADD COLUMN model_reasoning_efforts VARCHAR(64)
        COMMENT 'Comma-separated supported reasoning effort tiers frozen for this Turn.';

ALTER TABLE ma_turn
    ADD COLUMN is_host_catalog_model TINYINT UNSIGNED NOT NULL DEFAULT 0
        COMMENT 'Whether the frozen Turn model came from the runtime host model catalog.';

ALTER TABLE ma_turn
    ADD CONSTRAINT ck_ma_turn_model_context_window CHECK (
        model_context_window IS NULL
        OR (model_id IS NOT NULL AND model_revision IS NOT NULL
            AND model_context_window >= 1 AND model_context_window <= 9007199254740991)
    );

ALTER TABLE ma_turn
    ADD CONSTRAINT ck_ma_turn_model_reasoning_efforts CHECK (
        model_reasoning_efforts IS NULL
        OR (model_id IS NOT NULL AND model_revision IS NOT NULL
            AND CHAR_LENGTH(model_reasoning_efforts) >= 3 AND CHAR_LENGTH(model_reasoning_efforts) <= 64)
    );

ALTER TABLE ma_turn
    ADD CONSTRAINT ck_ma_turn_host_catalog_model CHECK (
        is_host_catalog_model = 0
        OR (is_host_catalog_model = 1 AND model_id IS NOT NULL AND model_revision IS NOT NULL)
    );
