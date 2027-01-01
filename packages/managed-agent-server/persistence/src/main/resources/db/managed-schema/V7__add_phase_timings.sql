-- Managed Agent schema V7: sanitized per-phase timing diagnostics for Turn and Tool execution rows.
-- Trace-only diagnostic columns; strictly excluded from all payload/request digests, canonical JSON,
-- journal hash chains, and idempotency checks.

ALTER TABLE ma_turn
    ADD COLUMN phase_timings_json VARCHAR(1024)
        COMMENT 'Trace-only sanitized JSON object of non-negative Turn phase timings; excluded from all digests and idempotency checks.';

ALTER TABLE ma_tool_execution
    ADD COLUMN phase_timings_json VARCHAR(1024)
        COMMENT 'Trace-only sanitized JSON object of non-negative Tool execution phase timings; excluded from all digests and idempotency checks.';
