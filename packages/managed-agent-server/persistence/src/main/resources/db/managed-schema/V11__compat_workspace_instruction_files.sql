-- Managed Agent schema V11 (compatible): hierarchical Workspace instruction files
-- stored alongside the root-level summary on ma_workspace.

ALTER TABLE ma_workspace
    ADD COLUMN instructions_files MEDIUMTEXT
        COMMENT 'Normalized JSON catalog of imported Workspace instruction files; NULL when unset or set through the API.';
