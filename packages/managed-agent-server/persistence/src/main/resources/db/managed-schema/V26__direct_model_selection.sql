-- Managed Agent schema V26: a model selected directly by the embedding host, the reasoning declaration
-- of a selected model, and "none" as the reasoning effort that turns thinking off. "none" needs a
-- declaration, because the Harness refuses it without one.
-- Not marked compatible: an older server would change the model without clearing the grant, and would
-- admit Turns without their declaration.
-- On MySQL only the two ADD CONSTRAINT statements copy their table, once each; writes wait meanwhile.

ALTER TABLE ma_session
    ADD COLUMN model_reasoning VARCHAR(512)
        COMMENT 'Reasoning declaration of the selected model as JSON.';

ALTER TABLE ma_session
    ADD COLUMN model_grant_actor_key VARCHAR(36)
        COMMENT 'Actor for whom the host selected the model directly; NULL for a catalog selection.';

ALTER TABLE ma_session DROP CONSTRAINT ck_ma_session_reasoning_effort;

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
                WHEN 'none' THEN CASE WHEN model_reasoning IS NULL THEN -1 ELSE 4 END
                ELSE -1 END = CHAR_LENGTH(reasoning_effort)))
    );

ALTER TABLE ma_turn
    ADD COLUMN model_reasoning VARCHAR(512)
        COMMENT 'Reasoning declaration frozen for this Turn as JSON.';

ALTER TABLE ma_turn DROP CONSTRAINT ck_ma_turn_reasoning_effort;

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
                WHEN 'none' THEN CASE WHEN model_reasoning IS NULL THEN -1 ELSE 4 END
                ELSE -1 END = CHAR_LENGTH(reasoning_effort)))
    );
