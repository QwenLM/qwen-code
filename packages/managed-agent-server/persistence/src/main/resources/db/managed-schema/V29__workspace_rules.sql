-- Managed Agent schema V29: the .qwen/rules files of a Workspace, supplied by its host.
-- Not marked compatible: an older server knows neither the resource kind of the pinned rules nor the
-- journal record of the active rules, so it could not read these Sessions.

ALTER TABLE ma_workspace
    ADD COLUMN rules_revision BIGINT UNSIGNED
        COMMENT 'Revision of the Workspace rules; NULL when they were never set.';

ALTER TABLE ma_workspace
    ADD COLUMN rules_files MEDIUMTEXT
        COMMENT 'JSON with the .qwen/rules files pinned into new Sessions; NULL when they were never set.';
