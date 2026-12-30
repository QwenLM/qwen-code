-- Managed Agent schema V21: additional instructions supplied by the host, per Session and frozen per Turn.
-- Not marked compatible: an older server would admit Turns and drop their text without any sign.

ALTER TABLE ma_session
    ADD COLUMN host_instructions_resource_id VARCHAR(256)
        COMMENT 'Session resource with the host instructions, or NULL when there are none.';

ALTER TABLE ma_session
    ADD COLUMN host_instructions_revision BIGINT UNSIGNED NOT NULL DEFAULT 0
        COMMENT 'Revision of the host instructions; zero when never used.';

ALTER TABLE ma_turn
    ADD COLUMN host_instructions_resource_id VARCHAR(256)
        COMMENT 'Session resource with the host instructions frozen for this Turn, or NULL when there are none.';
