-- Managed Agent schema V28: due-indexed automation schedules and backlog scans.
ALTER TABLE ma_schedule
    ADD COLUMN next_fire_at BIGINT UNSIGNED NULL
        COMMENT 'Next cron slot hint in Unix epoch milliseconds; nullable and rebuildable.';

CREATE INDEX idx_ma_schedule_scan_due
    ON ma_schedule (state, is_enabled, next_fire_at, schedule_id, tenant_id, lease_until);

-- Within the null hint range, initialize the least recently touched schedules first.
CREATE INDEX idx_ma_schedule_scan_init
    ON ma_schedule (state, is_enabled, next_fire_at, gmt_modified, schedule_id, tenant_id);

CREATE INDEX idx_ma_occurrence_backlog
    ON ma_schedule_occurrence (outcome, tenant_id, gmt_create, next_retry_at);
