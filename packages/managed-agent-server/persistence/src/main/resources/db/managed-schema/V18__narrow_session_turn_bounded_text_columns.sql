-- Managed Agent schema V18: narrow four proven bounded Session and Turn JSON columns from LONGTEXT to TEXT (65,535 bytes max).
-- Not marked compatible: column type narrowing is outside the additive compat policy, so older builds refuse a V18 catalog.

ALTER TABLE ma_session
    MODIFY COLUMN permission_rules_json TEXT NULL
        COMMENT 'Serialized tool permission rules associated with the approval policy.';

ALTER TABLE ma_session
    MODIFY COLUMN shell_environment_json TEXT NULL
        COMMENT 'Host-supplied Shell environment as a name-to-value object, or NULL when never used.';

ALTER TABLE ma_turn
    MODIFY COLUMN permission_rules_json TEXT NULL
        COMMENT 'Tool permission rules frozen for this Turn.';

ALTER TABLE ma_turn
    MODIFY COLUMN shell_environment_json TEXT NULL
        COMMENT 'Shell environment frozen for this Turn; a null member removes the variable from the child.';
