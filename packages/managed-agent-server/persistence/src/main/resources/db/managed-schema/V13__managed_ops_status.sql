-- Managed Agent schema V13: multi-tenant Service Status rollups, quotas, and platform Fleet Ops audit/override tables.
-- Incremental migration so shipped V1..V12 H2/MySQL catalogs upgrade without rewriting V1.

-- S1: managed-status-summary
CREATE TABLE ma_tenant_quota (
    tenant_id VARCHAR(36) NOT NULL COMMENT 'Tenant identity used for isolation.',
    max_active_sessions INT UNSIGNED NOT NULL DEFAULT 100 COMMENT 'Maximum concurrent active Sessions permitted for this tenant.',
    max_concurrent_turns INT UNSIGNED NOT NULL DEFAULT 32 COMMENT 'Maximum concurrent active Turns permitted for this tenant.',
    max_workspaces INT UNSIGNED NOT NULL DEFAULT 50 COMMENT 'Maximum non-removed Workspaces permitted for this tenant.',
    max_storage_bytes BIGINT UNSIGNED NOT NULL DEFAULT 10737418240 COMMENT 'Maximum cumulative capture and workspace storage bytes permitted for this tenant.',
    gmt_create BIGINT UNSIGNED NOT NULL COMMENT 'Record creation time in Unix epoch milliseconds.',
    gmt_modified BIGINT UNSIGNED NOT NULL COMMENT 'Last record update time in Unix epoch milliseconds.',
    CONSTRAINT uk_ma_tenant_quota_business_key UNIQUE (tenant_id),
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'Database-generated identity of this row.',
    CONSTRAINT pk_ma_tenant_quota_id PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin COMMENT='Per-tenant status quotas for active Sessions, concurrent Turns, Workspaces, and storage.';

CREATE INDEX idx_ma_turn_tenant_status_modified ON ma_turn (tenant_id, status, gmt_modified);

CREATE INDEX idx_ma_runtime_workspace_active ON ma_runtime_binding (tenant_id, workspace_id, last_active_at);

-- S2: managed-usage-rollup
CREATE TABLE ma_usage_rollup_hourly (
    tenant_id VARCHAR(36) NOT NULL COMMENT 'Tenant identity used for isolation.',
    bucket_hour_ms BIGINT UNSIGNED NOT NULL COMMENT 'UTC hour start timestamp in Unix epoch milliseconds.',
    workspace_id VARCHAR(128) NOT NULL COMMENT 'Workspace identity within the tenant.',
    source_kind VARCHAR(32) NOT NULL COMMENT 'Rollup traffic source: main, side_query, sub_session, or schedule.',
    model_key CHAR(64) NOT NULL COMMENT 'Canonical opaque model key within the tenant.',
    owner_actor_key VARCHAR(36) NOT NULL DEFAULT '' COMMENT 'Owner-only Session actor key; empty for shared workspace usage.',
    model_display_name VARCHAR(256) NOT NULL COMMENT 'Safe user-visible model display name.',
    requests_total BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Total settled model requests in this hourly bucket.',
    requests_success BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Total succeeded model requests in this hourly bucket.',
    requests_error BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Total non-success model requests in this hourly bucket.',
    prompt_tokens BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Accumulated prompt tokens across settled requests.',
    output_tokens BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Accumulated output tokens across settled requests.',
    cached_tokens BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Accumulated cached input tokens reported by cache-aware models.',
    cache_known_prompt_tokens BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Accumulated prompt tokens for requests that reported cache metrics.',
    cache_known_requests BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Count of requests that reported cache metrics.',
    total_ttft_ms BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Accumulated time-to-first-token in milliseconds.',
    ttft_count BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Count of requests contributing to total_ttft_ms.',
    total_generation_ms BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Accumulated generation duration in milliseconds.',
    generation_count BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Count of requests contributing to total_generation_ms.',
    throughput_output_tokens BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Accumulated output tokens for requests with valid timing windows.',
    throughput_ttft_ms BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Accumulated TTFT in milliseconds for requests with valid timing windows.',
    throughput_generation_ms BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Accumulated generation duration in milliseconds for requests with valid timing windows.',
    backoff_retries BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Total backoff retry attempts recorded in this hourly bucket.',
    failures_429 BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Total HTTP 429 rate-limit failures in this hourly bucket.',
    failures_5xx BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Total HTTP 5xx provider failures in this hourly bucket.',
    failures_timeout BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Total timeout failures in this hourly bucket.',
    failures_other BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Total other failures in this hourly bucket.',
    runtime_provision_ms_sum BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Accumulated runtime provision duration in milliseconds.',
    runtime_provision_count BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Count of runtime provision samples in this hourly bucket.',
    claim_wait_ms_sum BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Accumulated queue claim wait duration in milliseconds.',
    claim_wait_count BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Count of queue claim wait samples in this hourly bucket.',
    gmt_create BIGINT UNSIGNED NOT NULL COMMENT 'Record creation time in Unix epoch milliseconds.',
    gmt_modified BIGINT UNSIGNED NOT NULL COMMENT 'Last record update time in Unix epoch milliseconds.',
    CONSTRAINT uk_ma_usage_rollup_hourly_business_key UNIQUE (tenant_id, bucket_hour_ms, workspace_id, source_kind, model_key, owner_actor_key),
    CONSTRAINT ck_ma_usage_rollup_hourly_source CHECK ((CASE source_kind WHEN 'main' THEN 4 WHEN 'side_query' THEN 10 WHEN 'sub_session' THEN 11 WHEN 'schedule' THEN 8 ELSE -1 END = CHAR_LENGTH(source_kind))),
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'Database-generated identity of this row.',
    CONSTRAINT pk_ma_usage_rollup_hourly_id PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin COMMENT='Hourly pre-aggregated tenant and Workspace model usage and performance SLO rollup.';

CREATE INDEX idx_ma_usage_rollup_tenant_hour ON ma_usage_rollup_hourly (tenant_id, bucket_hour_ms);
CREATE INDEX idx_ma_usage_rollup_tenant_ws_hour ON ma_usage_rollup_hourly (tenant_id, workspace_id, bucket_hour_ms);

-- S4: managed-ops-audit

CREATE TABLE ma_ops_audit_log (
    audit_id VARCHAR(64) NOT NULL COMMENT 'Stable immutable identity of the platform operator audit entry.',
    operator_principal VARCHAR(128) NOT NULL COMMENT 'Operator principal claimed via X-Qwen-Operator-Id (or fallback source) recorded for the mutation.',
    action_kind VARCHAR(64) NOT NULL COMMENT 'Machine-readable operator mutation kind, such as HARNESS_DRAIN or TENANT_THROTTLE.',
    target_scope VARCHAR(32) NOT NULL COMMENT 'Scope of the target entity, such as HARNESS or TENANT.',
    target_id VARCHAR(128) NOT NULL COMMENT 'Identity of the mutated target entity.',
    idempotency_key VARCHAR(128) NOT NULL COMMENT 'Caller-supplied idempotency key preventing duplicate mutations on retry.',
    request_digest CHAR(71) NOT NULL COMMENT 'Canonical SHA-256 digest of the normalized mutation request.',
    reason VARCHAR(512) NOT NULL COMMENT 'Human-readable operational reason supplied with the mutation.',
    outcome VARCHAR(32) NOT NULL COMMENT 'Mutation outcome recorded when the audit row is written.',
    result_json LONGTEXT NOT NULL COMMENT 'Serialized response payload replayed for matching idempotent retries.',
    gmt_create BIGINT UNSIGNED NOT NULL COMMENT 'Record creation time in Unix epoch milliseconds.',
    CONSTRAINT uk_ma_ops_audit_log_business_key UNIQUE (audit_id),
    CONSTRAINT uk_ma_ops_audit_log_idempotency UNIQUE (action_kind, target_scope, target_id, idempotency_key),
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'Database-generated identity of this row.',
    CONSTRAINT pk_ma_ops_audit_log_id PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin COMMENT='Immutable platform operator mutation audit log and idempotency receipts.';

CREATE INDEX idx_ma_ops_audit_target ON ma_ops_audit_log (target_scope, target_id, gmt_create);

CREATE INDEX idx_ma_ops_audit_created ON ma_ops_audit_log (gmt_create);

CREATE TABLE ma_ops_harness_drain (
    instance_id VARCHAR(128) NOT NULL COMMENT 'Harness pool instance identity controlled by the drain override.',
    is_draining TINYINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Whether new Session and Turn admission should drain off this Harness instance.',
    reason VARCHAR(512) NOT NULL COMMENT 'Most recent operational reason for the drain state change.',
    operator_principal VARCHAR(128) NOT NULL COMMENT 'Operator principal claimed via X-Qwen-Operator-Id (or fallback source) that last updated this drain state.',
    last_audit_id VARCHAR(64) NOT NULL COMMENT 'Audit log identity of the mutation that produced this state.',
    gmt_create BIGINT UNSIGNED NOT NULL COMMENT 'Record creation time in Unix epoch milliseconds.',
    gmt_modified BIGINT UNSIGNED NOT NULL COMMENT 'Last record update time in Unix epoch milliseconds.',
    CONSTRAINT uk_ma_ops_harness_drain_business_key UNIQUE (instance_id),
    CONSTRAINT ck_ma_ops_harness_drain_boolean_values CHECK ((is_draining >= 0 AND is_draining <= 1)),
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'Database-generated identity of this row.',
    CONSTRAINT pk_ma_ops_harness_drain_id PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin COMMENT='Operator-managed Harness instance drain overrides.';

CREATE TABLE ma_ops_tenant_throttle (
    tenant_id VARCHAR(36) NOT NULL COMMENT 'Tenant identity subject to the temporary operator throttle override.',
    max_active_turns INT UNSIGNED COMMENT 'Temporary active Turn cap for the tenant, or NULL when lifted.',
    expires_at BIGINT UNSIGNED COMMENT 'Expiry time of the temporary throttle in Unix epoch milliseconds, or NULL when lifted.',
    reason VARCHAR(512) NOT NULL COMMENT 'Most recent operational reason for the throttle state change.',
    operator_principal VARCHAR(128) NOT NULL COMMENT 'Operator principal claimed via X-Qwen-Operator-Id (or fallback source) that last updated this throttle.',
    last_audit_id VARCHAR(64) NOT NULL COMMENT 'Audit log identity of the mutation that produced this state.',
    gmt_create BIGINT UNSIGNED NOT NULL COMMENT 'Record creation time in Unix epoch milliseconds.',
    gmt_modified BIGINT UNSIGNED NOT NULL COMMENT 'Last record update time in Unix epoch milliseconds.',
    CONSTRAINT uk_ma_ops_tenant_throttle_business_key UNIQUE (tenant_id),
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'Database-generated identity of this row.',
    CONSTRAINT pk_ma_ops_tenant_throttle_id PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin COMMENT='Operator-managed temporary per-tenant admission throttle overrides.';

CREATE INDEX idx_ma_ops_tenant_throttle_expiry ON ma_ops_tenant_throttle (expires_at);
