-- Managed Agent schema V20: narrow ten proven bounded Group B, C, and E columns across six tables from LONGTEXT to MEDIUMTEXT (16,777,215 bytes max).
-- Not marked compatible: column type narrowing is outside the additive compat policy, so older builds refuse a V20 catalog.

ALTER TABLE ma_session
    MODIFY COLUMN external_package_child_proof_json MEDIUMTEXT NULL
        COMMENT 'Immutable shared external-workspace binding and package proof persisted when admitting a depth-1 external package child Session.';

ALTER TABLE ma_message
    MODIFY COLUMN parts_json MEDIUMTEXT NOT NULL
        COMMENT 'Ordered public content parts for the Item.';

ALTER TABLE ma_message
    MODIFY COLUMN attributes_json MEDIUMTEXT NOT NULL
        COMMENT 'Serialized Item attributes outside its content parts.';

ALTER TABLE ma_public_event
    MODIFY COLUMN text MEDIUMTEXT NULL
        COMMENT 'Projected text payload for a Task event.';

ALTER TABLE ma_runtime_binding
    MODIFY COLUMN resource_handle_json MEDIUMTEXT NULL
        COMMENT 'Durable provisioner resource handle for lookup, stop, and recovery.';

ALTER TABLE ma_runtime_binding
    MODIFY COLUMN loss_evidence_json MEDIUMTEXT NULL
        COMMENT 'Evidence that the original Runtime was lost.';

ALTER TABLE ma_runtime_binding
    MODIFY COLUMN stop_evidence_json MEDIUMTEXT NULL
        COMMENT 'Evidence that the original Runtime was stopped.';

ALTER TABLE ma_runtime_binding
    MODIFY COLUMN drain_receipt_json MEDIUMTEXT NULL
        COMMENT 'Durable receipt of the Runtime drain operation.';

ALTER TABLE ma_side_query
    MODIFY COLUMN answer_text MEDIUMTEXT NULL
        COMMENT 'Visible answer or partial text retained after input collection.';

ALTER TABLE ma_operation_work
    MODIFY COLUMN payload_json MEDIUMTEXT NOT NULL
        COMMENT 'Serialized work or delivery payload.';
