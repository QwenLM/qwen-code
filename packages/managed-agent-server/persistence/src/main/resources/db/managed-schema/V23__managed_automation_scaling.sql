-- Managed Agent schema V23: due-indexed automation schedules and backlog scans.
ALTER TABLE ma_schedule
    ADD COLUMN next_fire_at BIGINT UNSIGNED NULL
        COMMENT 'Next cron slot hint in Unix epoch milliseconds; nullable and rebuildable.';

CREATE INDEX idx_ma_schedule_scan_due
    ON ma_schedule (state, is_enabled, next_fire_at, lease_until, gmt_modified, schedule_id);

CREATE INDEX idx_ma_occurrence_backlog
    ON ma_schedule_occurrence (outcome, gmt_create);
