CREATE TABLE ma_personal_worker_node (
    tenant_id VARCHAR(36) NOT NULL COMMENT 'Tenant identity used for isolation.',
    actor_id VARCHAR(36) NOT NULL COMMENT 'Owning authenticated actor identity.',
    node_id VARCHAR(64) NOT NULL COMMENT 'Stable personal worker device identity within the tenant.',
    display_name VARCHAR(256) NOT NULL COMMENT 'Human-readable device label shown in Web Shell.',
    token_hash CHAR(64) NOT NULL COMMENT 'SHA-256 hex digest of the active device bearer token.',
    token_generation BIGINT UNSIGNED NOT NULL DEFAULT 1 COMMENT 'Monotonic credential generation fencing revoked or rotated tokens.',
    state VARCHAR(16) NOT NULL DEFAULT 'ACTIVE' COMMENT 'Lifecycle state: ACTIVE or REVOKED.',
    online_state VARCHAR(16) NOT NULL DEFAULT 'OFFLINE' COMMENT 'Presence state: ONLINE or OFFLINE.',
    connection_id VARCHAR(64) COMMENT 'Current active outbound poll or stream connection identity.',
    agent_boot_id VARCHAR(64) COMMENT 'Local worker supervisor boot identity changing on daemon restart.',
    host_boot_id VARCHAR(128) COMMENT 'Operating system boot identity reported by the worker when available.',
    protocol_version INT UNSIGNED NOT NULL DEFAULT 1 COMMENT 'Negotiated personal worker wire protocol version.',
    client_version VARCHAR(64) NOT NULL DEFAULT '' COMMENT 'Semantic version reported by the local worker CLI.',
    platform VARCHAR(32) NOT NULL DEFAULT '' COMMENT 'Operating system platform: darwin, linux, or win32.',
    capabilities_json LONGTEXT NOT NULL COMMENT 'JSON array of capabilities advertised by the local worker.',
    allowed_roots_json LONGTEXT NOT NULL COMMENT 'Advisory JSON array of canonical roots configured locally on the worker.',
    connected_at BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Most recent online transition time in Unix epoch milliseconds.',
    last_heartbeat_at BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Most recent worker poll or heartbeat time in Unix epoch milliseconds.',
    revoked_at BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Device revocation time in Unix epoch milliseconds, or 0 while active.',
    gmt_create BIGINT UNSIGNED NOT NULL COMMENT 'Record creation time in Unix epoch milliseconds.',
    gmt_modified BIGINT UNSIGNED NOT NULL COMMENT 'Last record update time in Unix epoch milliseconds.',
    CONSTRAINT uk_ma_pw_node_business_key UNIQUE (tenant_id, node_id),
    CONSTRAINT uk_ma_pw_node_token_hash UNIQUE (token_hash),
    CONSTRAINT ck_ma_pw_node_state CHECK ((CASE state WHEN 'ACTIVE' THEN 6 WHEN 'REVOKED' THEN 7 ELSE -1 END = CHAR_LENGTH(state))),
    CONSTRAINT ck_ma_pw_node_online CHECK ((CASE online_state WHEN 'ONLINE' THEN 6 WHEN 'OFFLINE' THEN 7 ELSE -1 END = CHAR_LENGTH(online_state))),
    CONSTRAINT ck_ma_pw_node_token_gen CHECK (token_generation >= 1),
    CONSTRAINT ck_ma_pw_node_proto CHECK (protocol_version >= 1),
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'Database-generated identity of this row.',
    CONSTRAINT pk_ma_pw_node_id PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin COMMENT='Personal NAT worker devices enrolled by individual actors.';

CREATE INDEX idx_ma_pw_node_owner ON ma_personal_worker_node (tenant_id, actor_id, state);

CREATE INDEX idx_ma_pw_node_heartbeat ON ma_personal_worker_node (state, online_state, last_heartbeat_at);

CREATE TABLE ma_personal_worker_pairing (
    pairing_id VARCHAR(64) NOT NULL COMMENT 'Unique pairing session or one-time enrollment record identity.',
    kind VARCHAR(24) NOT NULL COMMENT 'Enrollment flow kind: DEVICE_CODE or ENROLLMENT_TOKEN.',
    device_code_hash CHAR(64) NOT NULL COMMENT 'SHA-256 hex digest of the device poll code or one-time enrollment token.',
    user_code_hash CHAR(64) COMMENT 'SHA-256 hex digest of the human-readable user pairing code for DEVICE_CODE.',
    tenant_id VARCHAR(36) COMMENT 'Bound tenant identity once approved or pre-issued.',
    actor_id VARCHAR(36) COMMENT 'Bound owning actor identity once approved or pre-issued.',
    display_name VARCHAR(256) NOT NULL DEFAULT '' COMMENT 'Proposed or pre-assigned device display name.',
    platform VARCHAR(32) NOT NULL DEFAULT '' COMMENT 'Reported worker platform.',
    client_version VARCHAR(64) NOT NULL DEFAULT '' COMMENT 'Reported worker CLI version.',
    protocol_version INT UNSIGNED NOT NULL DEFAULT 1 COMMENT 'Reported worker wire protocol version.',
    state VARCHAR(16) NOT NULL DEFAULT 'PENDING' COMMENT 'Pairing state: PENDING, APPROVED, CONSUMED, DENIED, or EXPIRED.',
    node_id VARCHAR(64) COMMENT 'Assigned personal worker node identity once consumed.',
    attempt_count INT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Number of poll or verification attempts recorded.',
    expires_at BIGINT UNSIGNED NOT NULL COMMENT 'Expiration timestamp in Unix epoch milliseconds.',
    gmt_create BIGINT UNSIGNED NOT NULL COMMENT 'Record creation time in Unix epoch milliseconds.',
    gmt_modified BIGINT UNSIGNED NOT NULL COMMENT 'Last record update time in Unix epoch milliseconds.',
    CONSTRAINT uk_ma_pw_pairing_business_key UNIQUE (pairing_id),
    CONSTRAINT uk_ma_pw_pairing_device_code UNIQUE (device_code_hash),
    CONSTRAINT ck_ma_pw_pairing_kind CHECK ((CASE kind WHEN 'DEVICE_CODE' THEN 11 WHEN 'ENROLLMENT_TOKEN' THEN 16 ELSE -1 END = CHAR_LENGTH(kind))),
    CONSTRAINT ck_ma_pw_pairing_state CHECK ((CASE state WHEN 'PENDING' THEN 7 WHEN 'APPROVED' THEN 8 WHEN 'CONSUMED' THEN 8 WHEN 'DENIED' THEN 6 WHEN 'EXPIRED' THEN 7 ELSE -1 END = CHAR_LENGTH(state))),
    CONSTRAINT ck_ma_pw_pairing_proto CHECK (protocol_version >= 1),
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'Database-generated identity of this row.',
    CONSTRAINT pk_ma_pw_pairing_id PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin COMMENT='Ephemeral device-code pairings and one-time enrollment tokens for personal NAT workers.';

CREATE INDEX idx_ma_pw_pairing_user_code ON ma_personal_worker_pairing (state, user_code_hash);

CREATE INDEX idx_ma_pw_pairing_expiry ON ma_personal_worker_pairing (state, expires_at);

CREATE INDEX idx_ma_pw_pairing_cleanup ON ma_personal_worker_pairing (state, gmt_modified);

CREATE TABLE ma_personal_worker_request (
    tenant_id VARCHAR(36) NOT NULL COMMENT 'Tenant identity used for isolation.',
    node_id VARCHAR(64) NOT NULL COMMENT 'Target personal worker device identity.',
    request_id VARCHAR(64) NOT NULL COMMENT 'Unique relay request identity within the node.',
    binding_id VARCHAR(128) COMMENT 'Optional Runtime Broker binding identity associated with this request.',
    runtime_generation BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Optional Runtime Broker generation fencing stale deliveries.',
    kind VARCHAR(32) NOT NULL COMMENT 'Relay operation kind: RUNTIME_HTTP, PROVISION, OBSERVE, PROBE_DIR, or REGISTER_STORAGE.',
    method VARCHAR(8) NOT NULL COMMENT 'HTTP method or logical operation verb.',
    path VARCHAR(2048) NOT NULL COMMENT 'Target runtime or node-control path.',
    headers_json LONGTEXT NOT NULL COMMENT 'Serialized JSON map of non-secret request headers.',
    body_ciphertext LONGTEXT COMMENT 'Optional encrypted or serialized request body payload.',
    credential_key_id VARBINARY(2048) COMMENT 'Optional Broker encryption key identifier for body_ciphertext.',
    state VARCHAR(16) NOT NULL DEFAULT 'QUEUED' COMMENT 'Relay request state: QUEUED, CLAIMED, ANSWERED, FAILED, or EXPIRED.',
    claimed_connection_id VARCHAR(64) COMMENT 'Worker connection identity that claimed this request.',
    response_status INT UNSIGNED COMMENT 'HTTP status code returned by the local worker.',
    response_headers_json LONGTEXT COMMENT 'Serialized JSON map of response headers returned by the worker.',
    response_body LONGTEXT COMMENT 'Serialized response body returned by the worker.',
    error_code VARCHAR(128) COMMENT 'Machine-readable relay or local failure code.',
    expires_at BIGINT UNSIGNED NOT NULL COMMENT 'Request expiration deadline in Unix epoch milliseconds.',
    gmt_create BIGINT UNSIGNED NOT NULL COMMENT 'Record creation time in Unix epoch milliseconds.',
    gmt_modified BIGINT UNSIGNED NOT NULL COMMENT 'Last record update time in Unix epoch milliseconds.',
    CONSTRAINT uk_ma_pw_req_business_key UNIQUE (tenant_id, node_id, request_id),
    CONSTRAINT ck_ma_pw_req_kind CHECK ((CASE kind WHEN 'RUNTIME_HTTP' THEN 12 WHEN 'PROVISION' THEN 9 WHEN 'OBSERVE' THEN 7 WHEN 'PROBE_DIR' THEN 9 WHEN 'REGISTER_STORAGE' THEN 16 ELSE -1 END = CHAR_LENGTH(kind))),
    CONSTRAINT ck_ma_pw_req_state CHECK ((CASE state WHEN 'QUEUED' THEN 6 WHEN 'CLAIMED' THEN 7 WHEN 'ANSWERED' THEN 8 WHEN 'FAILED' THEN 6 WHEN 'EXPIRED' THEN 7 ELSE -1 END = CHAR_LENGTH(state))),
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'Database-generated identity of this row.',
    CONSTRAINT pk_ma_pw_req_id PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin COMMENT='Bounded TTL outbound relay queue for personal NAT worker control and runtime requests.';

CREATE INDEX idx_ma_pw_req_drain ON ma_personal_worker_request (tenant_id, node_id, state, id);

CREATE INDEX idx_ma_pw_req_expiry ON ma_personal_worker_request (state, expires_at);
