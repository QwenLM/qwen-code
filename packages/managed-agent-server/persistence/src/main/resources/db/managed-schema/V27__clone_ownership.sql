-- Managed Agent schema V27: dedicated LOCAL Clone startup ownership gate (ma_clone_gate) and permanent consumption history (ma_clone_claim).
-- Not marked compatible: older writers must not ignore the closed gate, so older builds refuse a V27 catalog.
CREATE TABLE ma_clone_gate (
    domain_id INT UNSIGNED NOT NULL COMMENT 'Fixed catalog-wide Clone domain.',
    generation BIGINT UNSIGNED NOT NULL COMMENT 'Highest consumed startup generation or zero.',
    approved_digest VARCHAR(64) COMMENT 'One independently cleared successor commitment or NULL when closed.',
    gmt_create BIGINT UNSIGNED NOT NULL COMMENT 'Creation time in Unix epoch milliseconds.',
    gmt_modified BIGINT UNSIGNED NOT NULL COMMENT 'Last transition in Unix epoch milliseconds.',
    CONSTRAINT uk_ma_clone_gate_business_key UNIQUE (domain_id),
    CONSTRAINT ck_ma_clone_gate_domain CHECK (domain_id = 1),
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'Database-generated identity of this row.',
    CONSTRAINT pk_ma_clone_gate_id PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin COMMENT='Dedicated catalog Clone startup gate.';

CREATE TABLE ma_clone_claim (
    generation BIGINT UNSIGNED NOT NULL COMMENT 'Consumed startup generation.',
    instance_id VARBINARY(256) NOT NULL COMMENT 'Exact UTF-8 instance identity.',
    inventory_digest CHAR(64) NOT NULL COMMENT 'Verified launch inventory SHA-256.',
    gmt_create BIGINT UNSIGNED NOT NULL COMMENT 'Consumption time in Unix epoch milliseconds.',
    gmt_modified BIGINT UNSIGNED NOT NULL COMMENT 'Consumption time in Unix epoch milliseconds.',
    CONSTRAINT uk_ma_clone_claim_business_key UNIQUE (generation),
    CONSTRAINT uk_ma_clone_claim_instance UNIQUE (instance_id),
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'Database-generated identity of this row.',
    CONSTRAINT pk_ma_clone_claim_id PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin COMMENT='Permanent Clone startup consumption history.';

INSERT INTO ma_clone_gate (domain_id, generation, gmt_create, gmt_modified)
VALUES (1, 0, CAST(UNIX_TIMESTAMP() AS DECIMAL(20, 0)) * 1000, CAST(UNIX_TIMESTAMP() AS DECIMAL(20, 0)) * 1000);
