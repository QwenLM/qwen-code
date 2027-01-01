-- H2 and MySQL share this migration. No query needs these indexes: each one either has no reader
-- or is covered by another index on the same table.
DROP INDEX idx_ma_ref_journal ON ma_resource_ref;
DROP INDEX idx_ma_resource_gc ON ma_resource;
DROP INDEX idx_ma_message_execution ON ma_message;
DROP INDEX idx_ma_operation_execution ON ma_operation;
DROP INDEX idx_ma_message_body_resource_ref ON ma_message;
DROP INDEX idx_ma_event_stream_artifact_refs_resource_ref ON ma_event_stream;
DROP INDEX idx_ma_output_capture_manifest_resource_ref ON ma_output_capture;
DROP INDEX idx_ma_output_capture_seal_manifest_resource_ref ON ma_output_capture;
DROP INDEX idx_ma_work_evidence ON ma_operation_work;
DROP INDEX idx_ma_work_storage ON ma_operation_work;
DROP INDEX idx_ma_work_physical ON ma_operation_work;
DROP INDEX idx_ma_work_execution ON ma_operation_work;
DROP INDEX idx_ma_receipt_channel ON ma_request_receipt;
DROP INDEX idx_ma_session_retirement ON ma_session;
DROP INDEX idx_ma_side_query_instance ON ma_side_query;
DROP INDEX idx_ma_acp_session_binding_session ON ma_acp_session_binding;
DROP INDEX idx_ma_delivery_claim ON ma_delivery;
DROP INDEX idx_ma_delivery_channel ON ma_delivery;
DROP INDEX idx_ma_delivery_session ON ma_delivery;
DROP INDEX idx_execution_lease_maintenance ON ma_storage_owner;
DROP INDEX idx_ma_storage_owner_binding ON ma_storage_owner;
DROP INDEX idx_ma_extension_source_import_workspace ON ma_extension_source_import;
DROP INDEX idx_ma_extension_operation_workspace ON ma_extension_operation;
