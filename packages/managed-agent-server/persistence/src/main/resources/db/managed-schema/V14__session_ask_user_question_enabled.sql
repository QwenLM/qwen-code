-- Managed Agent schema V14: per-Session structured ask_user_question opt-out.

ALTER TABLE ma_session
    ADD COLUMN is_ask_user_question_enabled TINYINT UNSIGNED NOT NULL DEFAULT 1
        COMMENT 'Whether the structured ask_user_question tool remains eligible for this Session.';

ALTER TABLE ma_session
    ADD CONSTRAINT ck_ma_session_ask_user_question_enabled CHECK (
        is_ask_user_question_enabled >= 0 AND is_ask_user_question_enabled <= 1
    );
