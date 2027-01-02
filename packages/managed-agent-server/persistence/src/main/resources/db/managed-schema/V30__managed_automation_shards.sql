-- Managed Agent schema V30: partition scheduled discovery, recovery and backlog by virtual shard.
ALTER TABLE ma_schedule
    ADD COLUMN shard_id INT UNSIGNED NOT NULL DEFAULT 0
        COMMENT 'Virtual shard from the first hex byte of a generated schedule ID.';

UPDATE ma_schedule
SET shard_id = 16 * (LOCATE(LOWER(SUBSTRING(schedule_id, 6, 1)), '0123456789abcdef') - 1)
    + LOCATE(LOWER(SUBSTRING(schedule_id, 7, 1)), '0123456789abcdef') - 1
WHERE SUBSTRING(schedule_id, 1, 5) = 'asch_' AND CHAR_LENGTH(schedule_id) >= 7
    AND LOCATE(LOWER(SUBSTRING(schedule_id, 6, 1)), '0123456789abcdef') > 0
    AND LOCATE(LOWER(SUBSTRING(schedule_id, 7, 1)), '0123456789abcdef') > 0;

CREATE INDEX idx_ma_schedule_scan_shard
    ON ma_schedule (state, is_enabled, shard_id, next_fire_at, schedule_id, tenant_id, lease_until);

ALTER TABLE ma_schedule_occurrence
    ADD COLUMN shard_id INT UNSIGNED NOT NULL DEFAULT 0
        COMMENT 'Virtual shard copied from the schedule under its lease.';

UPDATE ma_schedule_occurrence
SET shard_id = COALESCE((
    SELECT s.shard_id FROM ma_schedule s
    WHERE s.tenant_id = ma_schedule_occurrence.tenant_id
        AND s.schedule_id = ma_schedule_occurrence.schedule_id
), 0);

CREATE INDEX idx_ma_occurrence_shard_ready
    ON ma_schedule_occurrence (outcome, shard_id, next_retry_at, tenant_id, schedule_id);

CREATE INDEX idx_ma_occurrence_shard_backlog
    ON ma_schedule_occurrence (outcome, shard_id, tenant_id, gmt_create, next_retry_at);

CREATE TABLE ma_automation_scheduler (
    node_id VARCHAR(128) NOT NULL COMMENT 'Scanner instance identity.',
    lease_until BIGINT UNSIGNED NOT NULL COMMENT 'Heartbeat expiry in Unix epoch milliseconds.',
    gmt_create BIGINT UNSIGNED NOT NULL COMMENT 'Creation time in Unix epoch milliseconds.',
    gmt_modified BIGINT UNSIGNED NOT NULL COMMENT 'Last heartbeat in Unix epoch milliseconds.',
    CONSTRAINT uk_ma_automation_scheduler_business_key UNIQUE (node_id),
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'Database-generated identity of this row.',
    CONSTRAINT pk_ma_automation_scheduler_id PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin COMMENT='Automation scheduler membership for virtual shards.';

CREATE INDEX idx_ma_automation_scheduler_expiry ON ma_automation_scheduler (lease_until);
