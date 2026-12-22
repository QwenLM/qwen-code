-- Managed Agent schema V10: per-session and per-turn reasoning effort selection,
-- plus a non-secret capability flag for explicit Session model configurations
-- that specify generation_config.reasoning_effort.

ALTER TABLE ma_session
    ADD COLUMN reasoning_effort VARCHAR(16)
        COMMENT 'Selected reasoning effort tier for the catalog model selection.';

ALTER TABLE ma_session
    ADD COLUMN is_model_config_reasoning TINYINT UNSIGNED NOT NULL DEFAULT 0
        COMMENT 'Whether the explicit Session model configuration specifies generation_config.reasoning_effort.';

ALTER TABLE ma_session
    ADD CONSTRAINT ck_ma_session_reasoning_effort CHECK (
        reasoning_effort IS NULL
        OR (model_id IS NOT NULL AND model_revision >= 1
            AND (CASE reasoning_effort
                WHEN 'low' THEN 3
                WHEN 'medium' THEN 6
                WHEN 'high' THEN 4
                WHEN 'xhigh' THEN 5
                WHEN 'max' THEN 3
                ELSE -1 END = CHAR_LENGTH(reasoning_effort)))
    );

ALTER TABLE ma_session
    ADD CONSTRAINT ck_ma_session_model_config_reasoning CHECK (
        is_model_config_reasoning = 0
        OR (is_model_config_reasoning = 1 AND model_config_digest IS NOT NULL)
    );

ALTER TABLE ma_turn
    ADD COLUMN reasoning_effort VARCHAR(16)
        COMMENT 'Reasoning effort tier frozen for this Turn.';

ALTER TABLE ma_turn
    ADD CONSTRAINT ck_ma_turn_reasoning_effort CHECK (
        reasoning_effort IS NULL
        OR (model_id IS NOT NULL AND model_revision IS NOT NULL
            AND (CASE reasoning_effort
                WHEN 'low' THEN 3
                WHEN 'medium' THEN 6
                WHEN 'high' THEN 4
                WHEN 'xhigh' THEN 5
                WHEN 'max' THEN 3
                ELSE -1 END = CHAR_LENGTH(reasoning_effort)))
    );
