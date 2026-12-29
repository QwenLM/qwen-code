-- H2 and MySQL share this migration. Every lookup on this index binds tenant, Session and resource,
-- so leading with the Session keeps inserts local instead of scattering them by random resource id.
-- The name stays so the existing USE INDEX hints keep resolving.
DROP INDEX idx_ma_ref_resource ON ma_resource_ref;
CREATE INDEX idx_ma_ref_resource ON ma_resource_ref (tenant_id, session_id, resource_id);
