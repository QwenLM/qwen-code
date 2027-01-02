-- Managed Agent schema V33 (compatible): clear wake flags on terminal Sessions and index wake discovery by state, lease and writer.

UPDATE ma_session_head
SET is_wake_pending = 0,
    wake_head_revision = journal_revision
WHERE head_kind = 'MANAGED_SESSION'
  AND is_wake_scan_pending = 1
  AND EXISTS (
      SELECT 1 FROM ma_session s
      WHERE s.tenant_id = ma_session_head.tenant_id
        AND s.session_id = ma_session_head.session_id
        AND (s.status IN ('CLOSED', 'ARCHIVED', 'DELETED') OR s.retired_at IS NOT NULL)
  );

CREATE INDEX idx_ma_head_wake_state
    ON ma_session_head (
        head_kind,
        is_wake_scan_pending,
        compacted_through_revision,
        is_wake_pending,
        state,
        wake_retry_at,
        tenant_id,
        harness_session_id
    );

CREATE INDEX idx_ma_head_wake_active_lease
    ON ma_session_head (
        head_kind,
        is_wake_scan_pending,
        compacted_through_revision,
        is_wake_pending,
        state,
        writer_lease_until,
        wake_retry_at,
        tenant_id,
        harness_session_id
    );

CREATE INDEX idx_ma_head_wake_writer
    ON ma_session_head (
        head_kind,
        is_wake_scan_pending,
        compacted_through_revision,
        is_wake_pending,
        state,
        writer_id,
        writer_boot_epoch,
        wake_retry_at,
        tenant_id,
        harness_session_id
    );
