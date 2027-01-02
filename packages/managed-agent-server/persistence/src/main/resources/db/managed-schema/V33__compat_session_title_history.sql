-- Managed Agent schema V33 (backward-compatible): bounded session title history table plus title source/timestamp and immutable opening prompt columns on ma_session.

ALTER TABLE ma_session
    ADD COLUMN title_source VARCHAR(16) NULL COMMENT 'Source of current explicit title (manual or auto); NULL defaults to manual when title is set.'
        AFTER title_revision;

ALTER TABLE ma_session
    ADD COLUMN title_updated_at BIGINT UNSIGNED NULL COMMENT 'Database time in Unix epoch milliseconds when the current title took effect.'
        AFTER title_source;

ALTER TABLE ma_session
    ADD COLUMN opening_prompt VARCHAR(1024) NULL COMMENT 'Immutable bounded opening user prompt captured at session creation or admission.'
        AFTER title_updated_at;

CREATE TABLE ma_session_title_history (
    tenant_id VARCHAR(36) NOT NULL COMMENT 'Tenant identity used for isolation.',
    session_id VARCHAR(64) NOT NULL COMMENT 'Managed Session identity.',
    ordinal INT UNSIGNED NOT NULL COMMENT 'Monotonic per-session sequence of displaced titles.',
    title VARCHAR(512) NOT NULL COMMENT 'Displaced session title text.',
    title_source VARCHAR(16) NOT NULL COMMENT 'Source of the displaced title: prompt, auto, or manual.',
    recorded_at BIGINT UNSIGNED NOT NULL COMMENT 'Timestamp in Unix epoch milliseconds when the title was set.',
    CONSTRAINT uk_ma_session_title_history_business_key UNIQUE (tenant_id, session_id, ordinal),
    CONSTRAINT ck_ma_session_title_history_source CHECK ((CASE title_source WHEN 'prompt' THEN 6 WHEN 'auto' THEN 4 WHEN 'manual' THEN 6 ELSE -1 END = CHAR_LENGTH(title_source))),
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'Database-generated identity of this row.',
    CONSTRAINT pk_ma_session_title_history_id PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin COMMENT='Bounded history of displaced Managed Session titles for search and recovery.';

CREATE INDEX idx_ma_session_title_history_session ON ma_session_title_history (tenant_id, session_id, recorded_at);
