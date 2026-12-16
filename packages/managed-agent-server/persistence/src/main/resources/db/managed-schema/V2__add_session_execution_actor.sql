ALTER TABLE ma_session
    ADD COLUMN execution_actor_key VARCHAR(36) NULL COMMENT 'Actor established by Session handover, NULL retains the original execution identity.' AFTER owner_actor_key;
