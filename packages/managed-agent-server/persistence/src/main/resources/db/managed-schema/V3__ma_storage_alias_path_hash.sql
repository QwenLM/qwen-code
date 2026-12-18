ALTER TABLE ma_storage ADD COLUMN alias_path_hash CHAR(64) COMMENT 'SHA-256 digest of the external storage alias path for O(1) cross-tenant uniqueness.' AFTER physical_id;
ALTER TABLE ma_storage ADD CONSTRAINT uk_ma_storage_alias_path_hash UNIQUE (alias_path_hash);
