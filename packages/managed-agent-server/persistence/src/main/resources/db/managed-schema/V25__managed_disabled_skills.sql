-- Managed Agent schema V25: Skills that the host disabled, per Session and frozen per Turn.
-- Not marked compatible: an older server would admit Turns and offer the disabled Skills without any sign.

ALTER TABLE ma_session
    ADD COLUMN disabled_skills_json TEXT
        COMMENT 'JSON array of the Skill names that the host disabled, or NULL when there are none.';

ALTER TABLE ma_session
    ADD COLUMN disabled_skills_revision BIGINT UNSIGNED NOT NULL DEFAULT 0
        COMMENT 'Revision of the disabled Skills; zero when never used.';

ALTER TABLE ma_turn
    ADD COLUMN disabled_skills_json TEXT
        COMMENT 'JSON array of the Skill names disabled for this Turn, or NULL when there are none.';
