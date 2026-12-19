-- H2 and MySQL share this migration. Keep each lookup covered until its replacement exists.
CREATE INDEX idx_ma_journal_pack_through ON ma_journal_pack (tenant_id, session_id, through_revision);
CREATE INDEX idx_ma_journal_pack_state ON ma_journal_pack (state, gmt_modified);
CREATE INDEX idx_ma_runtime_harness_bindings ON ma_runtime_binding (isolation_key, isolation_class);
CREATE INDEX idx_ma_runtime_storage_bindings ON ma_runtime_binding (storage_id, binding_id);

DROP INDEX ix_ma_journal_pack_through ON ma_journal_pack;
DROP INDEX ix_ma_journal_pack_state ON ma_journal_pack;
DROP INDEX qwen_runtime_harness_bindings_idx ON ma_runtime_binding;
DROP INDEX qwen_runtime_storage_bindings_idx ON ma_runtime_binding;
