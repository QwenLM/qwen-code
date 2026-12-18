ALTER TABLE ma_workspace
    MODIFY COLUMN workspace_id VARCHAR(128) NOT NULL COMMENT 'Workspace identity within the tenant.';
