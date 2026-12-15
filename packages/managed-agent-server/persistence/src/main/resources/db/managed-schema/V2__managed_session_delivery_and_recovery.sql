ALTER TABLE ma_session ADD COLUMN external_package_child_proof_json LONGTEXT COMMENT 'Immutable shared external-workspace binding and package proof persisted when admitting a depth-1 external package child Session.' AFTER public_child_agents_version;
ALTER TABLE ma_session ADD CONSTRAINT ck_ma_session_external_package_child_proof CHECK (external_package_child_proof_json IS NULL OR (parent_session_id IS NOT NULL AND child_depth = 1 AND OCTET_LENGTH(external_package_child_proof_json) <= 65536));

ALTER TABLE ma_workspace ADD COLUMN materialization_receipt_key CHAR(64) COMMENT 'Receipt that created this Workspace through external materialization.' AFTER policy_ref;

ALTER TABLE ma_request_receipt DROP CONSTRAINT ck_ma_request_namespace;
ALTER TABLE ma_request_receipt ADD CONSTRAINT ck_ma_request_namespace CHECK ((CASE namespace WHEN 'SESSION_COMMAND' THEN 15 WHEN 'SESSION_CREATE_MODE' THEN 19 WHEN 'SESSION_CREATE_ACTOR' THEN 20 WHEN 'AGENT_DEFINITION' THEN 16 WHEN 'SOURCE_DEFINITION_PREPARATION' THEN 29 WHEN 'AUTOMATION' THEN 10 WHEN 'CHANNEL_INGRESS' THEN 15 WHEN 'PR_WATCH_INJECT' THEN 15 WHEN 'ACTION_DECISION' THEN 15 WHEN 'WORKSPACE_CREATE' THEN 16 WHEN 'EXTERNAL_STORAGE' THEN 16 WHEN 'EXTERNAL_WORKSPACE' THEN 18 WHEN 'MEMORY' THEN 6 WHEN 'SIDE_QUERY' THEN 10 WHEN 'RESOURCE_ALLOCATE' THEN 17 ELSE -1 END = CHAR_LENGTH(namespace)));

CREATE TABLE ma_session_deliverable (
    tenant_id VARCHAR(36) NOT NULL COMMENT 'Tenant identity used for isolation.',
    session_id VARCHAR(64) NOT NULL COMMENT 'Managed Session identity.',
    deliverable_id VARCHAR(64) NOT NULL COMMENT 'Stable Deliverable Artifact identity within the Session.',
    dedupe_key VARCHAR(64) NOT NULL COMMENT 'SHA-256 hex digest of the canonical storage and locator identity.',
    kind VARCHAR(32) NOT NULL COMMENT 'Deliverable kind aligned with Session Artifact kinds.',
    storage VARCHAR(32) NOT NULL COMMENT 'Deliverable storage locator kind.',
    source VARCHAR(32) NOT NULL COMMENT 'Latest producer source that created or updated the deliverable.',
    status VARCHAR(32) NOT NULL COMMENT 'Deliverable lifecycle status.',
    content_status VARCHAR(32) NOT NULL DEFAULT 'none' COMMENT 'Binary content availability state in object storage.',
    title VARCHAR(200) NOT NULL COMMENT 'Human-readable title of the deliverable.',
    description VARCHAR(2000) COMMENT 'Optional short description of the deliverable.',
    workspace_path VARCHAR(500) COMMENT 'Canonical workspace-root-relative path when storage is workspace.',
    managed_id VARCHAR(256) COMMENT 'Managed entity identifier when storage is managed.',
    url VARCHAR(2048) COMMENT 'Validated http(s) URL when storage is external_url or published.',
    mime_type VARCHAR(255) COMMENT 'Optional MIME type reported by the producer.',
    size_bytes BIGINT UNSIGNED COMMENT 'Byte length of the deliverable content when known.',
    sha256 CHAR(64) COMMENT 'SHA-256 hex digest of stored deliverable bytes when uploaded.',
    object_key VARCHAR(512) COMMENT 'Immutable object-storage key under the managed-deliverables prefix.',
    metadata_json LONGTEXT COMMENT 'Optional flat primitive metadata JSON map.',
    revision BIGINT UNSIGNED NOT NULL DEFAULT 1 COMMENT 'Monotonic positive revision incremented on material changes.',
    latest_turn_id VARCHAR(64) COMMENT 'Authoritative Turn identity of the latest create, update, reference, or removal.',
    tool_name VARCHAR(128) COMMENT 'Optional producing tool name.',
    tool_call_id VARCHAR(128) COMMENT 'Optional producing tool-call identifier.',
    hook_event_name VARCHAR(64) COMMENT 'Optional producing hook event name.',
    gmt_create BIGINT UNSIGNED NOT NULL COMMENT 'Creation timestamp in Unix epoch milliseconds.',
    gmt_modified BIGINT UNSIGNED NOT NULL COMMENT 'Last modification timestamp in Unix epoch milliseconds.',
    version BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Optimistic concurrency version for CAS updates.',
    CONSTRAINT uk_ma_session_deliverable_business_key UNIQUE (tenant_id, session_id, deliverable_id),
    CONSTRAINT uk_ma_session_deliverable_dedupe_key UNIQUE (tenant_id, session_id, dedupe_key),
    CONSTRAINT ck_ma_session_deliverable_kind CHECK ((CASE kind WHEN 'file' THEN 4 WHEN 'link' THEN 4 WHEN 'html' THEN 4 WHEN 'image' THEN 5 WHEN 'video' THEN 5 WHEN 'audio' THEN 5 WHEN 'pdf' THEN 3 WHEN 'notebook' THEN 8 WHEN 'document' THEN 8 WHEN 'other' THEN 5 ELSE -1 END = CHAR_LENGTH(kind))),
    CONSTRAINT ck_ma_session_deliverable_storage CHECK ((CASE storage WHEN 'workspace' THEN 9 WHEN 'managed' THEN 7 WHEN 'external_url' THEN 12 WHEN 'published' THEN 9 ELSE -1 END = CHAR_LENGTH(storage))),
    CONSTRAINT ck_ma_session_deliverable_source CHECK ((CASE source WHEN 'tool' THEN 4 WHEN 'hook' THEN 4 WHEN 'client' THEN 6 ELSE -1 END = CHAR_LENGTH(source))),
    CONSTRAINT ck_ma_session_deliverable_status CHECK ((CASE status WHEN 'available' THEN 9 WHEN 'removed' THEN 7 ELSE -1 END = CHAR_LENGTH(status))),
    CONSTRAINT ck_ma_session_deliverable_content_status CHECK ((CASE content_status WHEN 'none' THEN 4 WHEN 'available' THEN 9 WHEN 'oversized' THEN 9 WHEN 'unavailable' THEN 11 ELSE -1 END = CHAR_LENGTH(content_status))),
    CONSTRAINT ck_ma_session_deliverable_revision CHECK (revision >= 1 AND revision <= 9007199254740991),
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'Database-generated identity of this row.',
    CONSTRAINT pk_ma_session_deliverable_id PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin COMMENT='Session-scoped deliverable artifacts independent from stdout/stderr tool-output captures.';

CREATE INDEX idx_ma_session_deliverable_session_order ON ma_session_deliverable (tenant_id, session_id, status, gmt_modified, deliverable_id);

CREATE TABLE ma_session_deliverable_turn (
    tenant_id VARCHAR(36) NOT NULL COMMENT 'Tenant identity used for isolation.',
    session_id VARCHAR(64) NOT NULL COMMENT 'Managed Session identity.',
    deliverable_id VARCHAR(64) NOT NULL COMMENT 'Deliverable Artifact identity within the Session.',
    turn_id VARCHAR(64) NOT NULL COMMENT 'Authoritative Turn identity attributed to this deliverable.',
    action VARCHAR(32) NOT NULL COMMENT 'Attribution action recorded for this Turn.',
    revision BIGINT UNSIGNED NOT NULL COMMENT 'Deliverable revision associated with this Turn action.',
    source VARCHAR(32) NOT NULL COMMENT 'Producer source that recorded this Turn action.',
    tool_name VARCHAR(128) COMMENT 'Optional producing tool name for this Turn action.',
    tool_call_id VARCHAR(128) COMMENT 'Optional producing tool-call identifier for this Turn action.',
    hook_event_name VARCHAR(64) COMMENT 'Optional producing hook event name for this Turn action.',
    occurred_at BIGINT UNSIGNED NOT NULL COMMENT 'Timestamp of this Turn attribution in Unix epoch milliseconds.',
    CONSTRAINT uk_ma_session_deliverable_turn_business_key UNIQUE (tenant_id, session_id, deliverable_id, turn_id),
    CONSTRAINT ck_ma_session_deliverable_turn_action CHECK ((CASE action WHEN 'created' THEN 7 WHEN 'updated' THEN 7 WHEN 'referenced' THEN 10 WHEN 'removed' THEN 7 ELSE -1 END = CHAR_LENGTH(action))),
    CONSTRAINT ck_ma_session_deliverable_turn_source CHECK ((CASE source WHEN 'tool' THEN 4 WHEN 'hook' THEN 4 WHEN 'client' THEN 6 ELSE -1 END = CHAR_LENGTH(source))),
    CONSTRAINT ck_ma_session_deliverable_turn_revision CHECK (revision >= 1 AND revision <= 9007199254740991),
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'Database-generated identity of this row.',
    CONSTRAINT pk_ma_session_deliverable_turn_id PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin COMMENT='Cross-turn attribution history for Session-scoped deliverable artifacts.';

CREATE INDEX idx_ma_session_deliverable_turn_lookup ON ma_session_deliverable_turn (tenant_id, session_id, turn_id, deliverable_id);

CREATE TABLE ma_recovery_image (
    tenant_id VARCHAR(36) NOT NULL COMMENT 'Tenant identity used for isolation.',
    workspace_id VARCHAR(512) NOT NULL COMMENT 'Workspace identity within the tenant.',
    session_id VARCHAR(64) NOT NULL COMMENT 'Managed Session identity.',
    image_id VARCHAR(128) NOT NULL COMMENT 'Stable image identity chosen by the publishing writer.',
    covered_journal_revision BIGINT UNSIGNED NOT NULL COMMENT 'Last journal revision the image covers.',
    committed_sequence BIGINT UNSIGNED NOT NULL COMMENT 'Committed private event sequence at the covered revision.',
    last_commit_digest CHAR(64) NOT NULL COMMENT 'Commit digest of the covered revision.',
    activation_epoch BIGINT UNSIGNED NOT NULL COMMENT 'Activation generation at the covered revision.',
    latest_checkpoint_resource_id VARBINARY(2048) COMMENT 'Resource identity of the latest committed checkpoint at the covered revision.',
    format VARCHAR(64) NOT NULL COMMENT 'Format of the image body.',
    schema_version INT UNSIGNED NOT NULL COMMENT 'Version of the image body schema.',
    byte_length BIGINT UNSIGNED NOT NULL COMMENT 'Length of the image body in bytes.',
    sha256 CHAR(64) NOT NULL COMMENT 'SHA-256 digest of the image body.',
    image_bytes MEDIUMBLOB NOT NULL COMMENT 'Restore state of the covered journal prefix after restore-time eviction.',
    writer_generation BIGINT UNSIGNED NOT NULL COMMENT 'Writer generation that published the image.',
    gmt_create BIGINT UNSIGNED NOT NULL COMMENT 'Record creation time in Unix epoch milliseconds.',
    CONSTRAINT uk_ma_recovery_image_business_key UNIQUE (tenant_id, session_id, image_id),
    CONSTRAINT ck_ma_recovery_image_bytes CHECK (OCTET_LENGTH(image_bytes) = byte_length),
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'Database-generated identity of this row.',
    CONSTRAINT pk_ma_recovery_image_id PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin COMMENT='The newest Harness-published recovery image of each Hosted Session, restored with the journal tail after it.';
