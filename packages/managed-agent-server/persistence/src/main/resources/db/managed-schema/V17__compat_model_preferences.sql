CREATE TABLE ma_model_preference (
    tenant_id VARCHAR(36) NOT NULL COMMENT 'Tenant identity used for isolation.',
    actor_id VARCHAR(36) NOT NULL COMMENT 'Authenticated actor owning the preference.',
    workspace_id VARCHAR(128) NOT NULL COMMENT 'Workspace identity or empty for the personal default.',
    model_id VARCHAR(128) NOT NULL COMMENT 'Selected catalog model for new Sessions.',
    reasoning_effort VARCHAR(16) COMMENT 'Optional reasoning tier for the selected model.',
    CONSTRAINT uk_ma_model_preference_key UNIQUE (tenant_id, actor_id, workspace_id),
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'Database-generated identity of this row.',
    CONSTRAINT pk_ma_model_preference_id PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin COMMENT='Actor-owned model choices for new Workspace Sessions.';
