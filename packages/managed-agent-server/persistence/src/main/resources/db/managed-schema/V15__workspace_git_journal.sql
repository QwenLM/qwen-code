CREATE TABLE ma_workspace_git_journal (
    tenant_id VARCHAR(36) NOT NULL COMMENT 'Authenticated tenant.',
    actor_id VARCHAR(36) NOT NULL COMMENT 'Authenticated actor within the tenant.',
    request_id VARCHAR(128) NOT NULL COMMENT 'Actor scoped idempotency key.',
    operation_id CHAR(32) NOT NULL COMMENT 'Server generated operation and maintenance identity.',
    operation_kind VARCHAR(32) NOT NULL COMMENT 'Git operation bound at admission.',
    target_key VARCHAR(256) NOT NULL COMMENT 'Opaque target, creation scope or source job.',
    request_digest CHAR(64) NOT NULL COMMENT 'Canonical request SHA-256 before reservation.',
    retry_of CHAR(32) COMMENT 'Single successor of a stopped clone job.',
    generation BIGINT UNSIGNED NOT NULL COMMENT 'Exclusive execution generation.',
    state VARCHAR(16) NOT NULL COMMENT 'Durable Git operation state.',
    data_json MEDIUMTEXT NOT NULL COMMENT 'Canonical intent, cumulative evidence and sanitized outcome.',
    gmt_create BIGINT UNSIGNED NOT NULL COMMENT 'Admission time in Unix epoch milliseconds.',
    gmt_modified BIGINT UNSIGNED NOT NULL COMMENT 'Last transition time in Unix epoch milliseconds.',
    CONSTRAINT uk_ma_workspace_git_journal_business_key UNIQUE (operation_id),
    CONSTRAINT uk_ma_workspace_git_journal_request UNIQUE (tenant_id, actor_id, request_id),
    CONSTRAINT uk_ma_workspace_git_journal_retry UNIQUE (retry_of),
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'Database-generated identity of this row.',
    CONSTRAINT pk_ma_workspace_git_journal_id PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin COMMENT='Workspace Git execution journal and clone receipts.';

CREATE INDEX idx_ma_workspace_git_journal_pending ON ma_workspace_git_journal (state, gmt_modified, id);
