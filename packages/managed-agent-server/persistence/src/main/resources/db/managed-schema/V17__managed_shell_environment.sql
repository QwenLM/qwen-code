-- Managed Agent schema V17: host-supplied environment of Shell children, per Session and frozen per Turn.
-- Not marked compatible: an older server would admit Turns and drop their values without any sign.

ALTER TABLE ma_session
    ADD COLUMN shell_environment_json LONGTEXT
        COMMENT 'Host-supplied Shell environment as a name-to-value object, or NULL when never used.';

ALTER TABLE ma_session
    ADD COLUMN shell_environment_revision BIGINT UNSIGNED NOT NULL DEFAULT 0
        COMMENT 'Revision of the Shell environment; zero when never used.';

ALTER TABLE ma_turn
    ADD COLUMN shell_environment_json LONGTEXT
        COMMENT 'Shell environment frozen for this Turn; a null member removes the variable from the child.';
