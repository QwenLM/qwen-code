-- Managed Agent schema V30 (backward-compatible): per-actor presentation order of Managed Workspaces.

CREATE TABLE ma_actor_workspace_order (
    tenant_id VARCHAR(36) NOT NULL COMMENT 'Tenant identity used for isolation.',
    actor_key VARCHAR(36) NOT NULL COMMENT 'Raw authenticated actor identity that owns the workspace order.',
    workspace_ids_json MEDIUMTEXT NOT NULL COMMENT 'Canonical JSON array of workspace IDs in preferred display order.',
    gmt_create BIGINT UNSIGNED NOT NULL COMMENT 'Record creation time in Unix epoch milliseconds.',
    gmt_modified BIGINT UNSIGNED NOT NULL COMMENT 'Last record update time in Unix epoch milliseconds.',
    CONSTRAINT uk_ma_actor_workspace_order_business_key UNIQUE (tenant_id, actor_key),
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'Database-generated identity of this row.',
    CONSTRAINT pk_ma_actor_workspace_order_id PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin COMMENT='Per-actor presentation order for Managed Workspaces.';
