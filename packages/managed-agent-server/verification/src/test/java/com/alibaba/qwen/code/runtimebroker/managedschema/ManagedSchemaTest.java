package com.alibaba.qwen.code.runtimebroker.managedschema;

import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.flywaydb.core.Flyway;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;

import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class ManagedSchemaTest {
    // Pin the original business identities independently of the mutable DDL.
    private static final Map<String, List<String>> BUSINESS_KEYS = Map.ofEntries(
            Map.entry("ma_session", List.of("tenant_id", "session_id")),
            Map.entry("ma_user_message_queue", List.of("tenant_id", "session_id")),
            Map.entry("ma_user_message", List.of("tenant_id", "session_id", "message_id")),
            Map.entry("ma_user_message_command", List.of("tenant_id", "session_id", "actor_id", "idempotency_key")),
            Map.entry("ma_turn", List.of("tenant_id", "session_id", "turn_id")),
            Map.entry("ma_session_head", List.of("tenant_id", "harness_session_id")),
            Map.entry("ma_session_journal_tx", List.of("tenant_id", "session_id", "journal_revision")),
            Map.entry("ma_event_stream", List.of("tenant_id", "session_id", "stream_kind", "stream_id")),
            Map.entry("ma_public_event", List.of("tenant_id", "session_id", "stream_kind", "stream_id", "sequence_id")),
            Map.entry("ma_message", List.of("tenant_id", "session_id", "item_id")),
            Map.entry("ma_session_record", List.of("tenant_id", "session_id", "domain", "record_id")),
            Map.entry("ma_agent_definition", List.of("tenant_id", "agent_id", "revision")),
            Map.entry("ma_resource", List.of("tenant_id", "session_id", "resource_id")),
            Map.entry("ma_resource_ref", List.of("tenant_id", "session_id", "owner_kind", "owner_ref", "owner_revision", "resource_id")),
            Map.entry("ma_output_capture", List.of("scope_ref", "publication_id")),
            Map.entry("ma_artifact", List.of("artifact_id")),
            Map.entry("ma_session_deliverable", List.of("tenant_id", "session_id", "deliverable_id")),
            Map.entry("ma_session_deliverable_turn", List.of("tenant_id", "session_id", "deliverable_id", "turn_id")),
            Map.entry("ma_request_receipt", List.of("receipt_key")),
            Map.entry("ma_memory_store", List.of("tenant_id", "memory_store_id")),
            Map.entry("ma_memory_entry", List.of("tenant_id", "memory_store_id", "memory_id")),
            Map.entry("ma_user_instructions", List.of("tenant_id", "actor_key")),
            Map.entry("ma_default_user_instructions", List.of("tenant_id")),
            Map.entry("ma_side_query", List.of("tenant_id", "query_id")),
            Map.entry("ma_operation", List.of("operation_ref")),
            Map.entry("ma_operation_work", List.of("operation_ref", "work_kind", "target_id")),
            Map.entry("ma_workspace", List.of("tenant_id", "workspace_id")),
            Map.entry("ma_workspace_access", List.of("tenant_id", "workspace_id", "actor_id")),
            Map.entry("ma_extension_package", List.of("tenant_id", "workspace_id", "extension_id", "package_revision")),
            Map.entry("ma_extension_source_import", List.of("tenant_id", "workspace_id", "operation_id")),
            Map.entry("ma_extension_settings", List.of("tenant_id", "workspace_id", "extension_id", "settings_revision")),
            Map.entry("ma_extension_operation", List.of("tenant_id", "workspace_id", "operation_id")),
            Map.entry("ma_storage", List.of("tenant_id", "storage_id")),
            Map.entry("ma_runtime_slot", List.of("request_id")),
            Map.entry("ma_runtime_binding", List.of("binding_id")),
            Map.entry("ma_runtime_session", List.of("scope_id", "runtime_session_id")),
            Map.entry("ma_tool_execution", List.of("execution_call_id")),
            Map.entry("ma_runtime_stage", List.of("execution_call_id_hash", "delivery_seq")),
            Map.entry("ma_storage_owner", List.of("physical_id")),
            Map.entry("ma_tenant_guard", List.of("tenant_id", "guard_domain")),
            Map.entry("ma_read_lease", List.of("lease_id")),
            Map.entry("ma_channel_instance", List.of("tenant_id", "channel_id")),
            Map.entry("ma_channel_binding", List.of("tenant_id", "channel_id", "route_id")),
            Map.entry("ma_pr_watch_binding", List.of("tenant_id", "channel_id", "owner", "repo", "pr_number")),
            Map.entry("ma_delivery", List.of("delivery_kind", "tenant_id", "source_scope_id", "delivery_id")),
            Map.entry("ma_channel_segment", List.of("tenant_id", "channel_id", "delivery_id", "segment_id")),
            Map.entry("ma_schedule", List.of("tenant_id", "schedule_id")),
            Map.entry("ma_schedule_occurrence", List.of("tenant_id", "schedule_id", "occurrence_key")),
            Map.entry("ma_automation_scheduler", List.of("node_id")),
            Map.entry("ma_session_worktree", List.of("tenant_id", "session_id")),
            Map.entry("ma_session_title_history", List.of("tenant_id", "session_id", "ordinal")),
            Map.entry("ma_client_files_binding", List.of("tenant_id", "session_id")),
            Map.entry("ma_client_files_request", List.of("tenant_id", "session_id", "binding_generation", "request_id")),
            Map.entry("ma_terminal_ticket", List.of("ticket_hash")),
            Map.entry("ma_harness_request", List.of("tenant_id", "request_id")),
            Map.entry("ma_harness_contract", List.of("capability_digest")),
            Map.entry("ma_harness_boot", List.of("boot_id")),
            Map.entry("ma_acp_connection", List.of("connection_hash")),
            Map.entry("ma_acp_session_binding", List.of("connection_hash", "session_id")),
            Map.entry("ma_acp_control_request", List.of("connection_hash", "request_key")),
            Map.entry("ma_acp_ticket", List.of("ticket_hash")),
            Map.entry("ma_hosted_cleanup_retry", List.of("tenant_id", "owner_ref")),
            Map.entry("ma_wake_recovery_proof", List.of("tenant_id", "session_id")),
            Map.entry("ma_recovery_image", List.of("tenant_id", "session_id", "image_id")),
            Map.entry("ma_journal_pack", List.of("pack_id")),
            Map.entry("ma_tenant_quota", List.of("tenant_id")),
            Map.entry(
                    "ma_usage_rollup_hourly",
                    List.of(
                            "tenant_id",
                            "bucket_hour_ms",
                            "workspace_id",
                            "source_kind",
                            "model_key",
                            "owner_actor_key")),
            Map.entry("ma_ops_audit_log", List.of("audit_id")),
            Map.entry("ma_ops_harness_drain", List.of("instance_id")),
            Map.entry("ma_ops_tenant_throttle", List.of("tenant_id")),
            Map.entry("ma_workspace_git_journal", List.of("operation_id")),
            Map.entry("ma_model_catalog", List.of("tenant_id")),
            Map.entry("ma_clone_gate", List.of("domain_id")),
            Map.entry("ma_clone_claim", List.of("generation")),
            Map.entry("ma_actor_workspace_order", List.of("tenant_id", "actor_key")));

    @Test
    void journalPackRangesRemainUniqueUntilRetired() throws Exception {
        DataSource source = initialized();
        try (var connection = source.getConnection();
                var insert = connection.prepareStatement("INSERT INTO ma_journal_pack"
                        + " (pack_id, tenant_id, workspace_id, session_id, from_revision, through_revision,"
                        + " manifest_resource_ref, object_key, state, byte_length, sha256, builder_id, gmt_create, gmt_modified)"
                        + " VALUES (?, 'tenant', 'workspace', 'session', 1, 1, '"
                        + ManagedIdentityRefs.resourceRef("tenant", "session", "manifest")
                        + "', 'object', 'BUILDING', 1, ?, 'builder', 1, 1)");
                var statement = connection.createStatement()) {
            insert.setString(1, "old");
            insert.setString(2, "b".repeat(64));
            insert.executeUpdate();
            insert.setString(1, "replacement");
            assertThrows(SQLException.class, insert::executeUpdate);
            statement.executeUpdate("UPDATE ma_journal_pack SET state = 'RETIRED' WHERE pack_id = 'old'");
            insert.executeUpdate();
            assertThrows(SQLException.class, () -> statement.executeUpdate(
                    "UPDATE ma_journal_pack SET state = 'PUBLISHED' WHERE pack_id = 'replacement'"));
            statement.executeUpdate("UPDATE ma_journal_pack SET is_put_closed = 1, state = 'PUBLISHED' WHERE pack_id = 'replacement'");
            statement.executeUpdate("UPDATE ma_journal_pack SET state = 'RETIRED' WHERE pack_id = 'replacement'");
            insert.setString(1, "next");
            insert.executeUpdate();
            try (var rows = statement.executeQuery("SELECT COUNT(*) FROM ma_journal_pack WHERE active_from_revision IS NULL")) {
                assertTrue(rows.next());
                assertEquals(2, rows.getInt(1));
            }
            insert.setString(1, "old");
            assertThrows(SQLException.class, insert::executeUpdate);
        }
        ManagedSchema.validate(source);
    }

    @Test
    void generatesRowIdentitiesWithoutWeakeningBusinessUniqueness() throws Exception {
        DataSource source = initialized();
        assertEquals(ManagedSchemaContract.TABLES, BUSINESS_KEYS.keySet());
        try (var connection = source.getConnection(); var statement = connection.createStatement()) {
            for (String table : ManagedSchemaContract.TABLES) {
                try (var columns = connection.getMetaData().getColumns(null, null, table, "id")) {
                    assertTrue(columns.next(), table);
                    assertEquals("YES", columns.getString("IS_AUTOINCREMENT"), table);
                }
                Map<Integer, String> primaryKey = new TreeMap<>();
                try (var keys = connection.getMetaData().getPrimaryKeys(null, null, table)) {
                    while (keys.next()) {
                        primaryKey.put(keys.getInt("KEY_SEQ"), keys.getString("COLUMN_NAME"));
                    }
                }
                assertEquals(List.of("id"), List.copyOf(primaryKey.values()), table + " primary key");
                try (var keys = connection.getMetaData().getImportedKeys(null, null, table)) {
                    assertTrue(!keys.next(), table);
                }
                Map<String, Map<Integer, String>> uniqueKeys = new HashMap<>();
                try (var keys = connection.getMetaData().getIndexInfo(null, null, table, true, false)) {
                    while (keys.next()) {
                        String column = keys.getString("COLUMN_NAME");
                        if (column != null) {
                            uniqueKeys.computeIfAbsent(keys.getString("INDEX_NAME"), ignored -> new TreeMap<>())
                                    .put(keys.getInt("ORDINAL_POSITION"), column);
                        }
                    }
                }
                assertEquals(1, uniqueKeys.values().stream()
                        .filter(columns -> List.copyOf(columns.values()).equals(List.of("id")))
                        .count(), table + " single id unique index");
                assertTrue(uniqueKeys.values().stream()
                        .anyMatch(columns -> List.copyOf(columns.values()).equals(BUSINESS_KEYS.get(table))),
                        table + " business key " + BUSINESS_KEYS.get(table));
                if (table.equals("ma_workspace_git_journal")) {
                    assertTrue(uniqueKeys.values().stream().anyMatch(columns -> List.copyOf(columns.values())
                            .equals(List.of("tenant_id", "actor_id", "request_id"))), table + " request key");
                }
                for (String column : BUSINESS_KEYS.get(table)) {
                    try (var columns = connection.getMetaData().getColumns(null, null, table, column)) {
                        assertTrue(columns.next(), table + "." + column);
                        assertEquals(DatabaseMetaData.columnNoNulls, columns.getInt("NULLABLE"), table + "." + column);
                    }
                }
            }
            statement.execute("INSERT INTO ma_session (tenant_id,session_id,agent_id,gmt_create,gmt_modified)"
                    + " VALUES ('tenant','session','qwen-code',1,1)");
            assertThrows(SQLException.class, () -> statement.execute(
                    "INSERT INTO ma_session (tenant_id,session_id,agent_id,gmt_create,gmt_modified)"
                            + " VALUES ('tenant','session','qwen-code',1,1)"));
            assertThrows(SQLException.class,
                    () -> statement.execute("UPDATE ma_session SET is_recovery_protected=2"));
            statement.execute("UPDATE ma_session SET is_recovery_protected=1");
            try (var row = statement.executeQuery("SELECT id,is_recovery_protected FROM ma_session")) {
                assertTrue(row.next());
                assertTrue(row.getLong(1) > 0);
                assertTrue(row.getBoolean(2));
            }
        }
        ManagedSchema.validate(source);
    }

    @Test
    void rejectsMissingIdentityGenerationAndUnexpectedForeignKeys() throws Exception {
        DataSource source = initialized();
        try (var connection = source.getConnection(); var statement = connection.createStatement()) {
            statement.execute("ALTER TABLE ma_read_lease ALTER COLUMN id DROP IDENTITY");
        }
        assertThrows(IllegalStateException.class, () -> ManagedSchema.validate(source));
        DataSource foreignKey = initialized();
        try (var connection = foreignKey.getConnection(); var statement = connection.createStatement()) {
            statement.execute("ALTER TABLE ma_resource_ref ADD CONSTRAINT fk_unexpected"
                    + " FOREIGN KEY (tenant_id, session_id) REFERENCES ma_session(tenant_id, session_id)");
        }
        assertThrows(IllegalStateException.class, () -> ManagedSchema.validate(foreignKey));
        assertTrue(ManagedSchemaContract.GuardDomain.RUNTIME_PLACEMENT.value()
                .compareTo(ManagedSchemaContract.GuardDomain.OUTPUT_PUBLICATION.value()) < 0);
        DataSource guardDomain = initialized();
        try (var connection = guardDomain.getConnection(); var statement = connection.createStatement()) {
            statement.execute("INSERT INTO ma_tenant_guard (tenant_id, guard_domain) VALUES ('tenant', 'placement')");
            statement.execute("INSERT INTO ma_tenant_guard (tenant_id, guard_domain) VALUES ('tenant', 'publication')");
            for (String invalid : Set.of("runtime_placement", "output_publication", "placement ", "publication ")) {
                assertThrows(SQLException.class, () -> statement.execute(
                        "INSERT INTO ma_tenant_guard (tenant_id, guard_domain)"
                                + " VALUES ('tenant-invalid', '" + invalid + "')"));
            }
        }
    }

    @Test
    void preservesSessionAndTurnModelsAcrossRestart() throws Exception {
        DataSource source = source();
        ManagedSchema.initialize(source);
        assertEquals(33, ManagedSchema.schemaVersion(source));
        try (var connection = source.getConnection(); var statement = connection.createStatement()) {
            statement.execute("INSERT INTO ma_session (tenant_id,session_id,agent_id,gmt_create,gmt_modified)"
                    + " VALUES ('tenant','session','qwen-code',1,1)");
            statement.execute("INSERT INTO ma_turn (tenant_id,session_id,turn_id,prompt_id,input_json,"
                    + "payload_digest,status,gmt_create,gmt_modified) VALUES ('tenant','session','turn',"
                    + "'prompt','[]','digest','COMPLETED',1,1)");
        }
        ManagedSchema.initialize(source);
        assertEquals(33, ManagedSchema.schemaVersion(source));
        try (var connection = source.getConnection(); var statement = connection.createStatement()) {
            try (var row = statement.executeQuery("SELECT model_id,model_revision,reasoning_effort,"
                    + "is_model_config_reasoning,is_ask_user_question_enabled,model_context_window,"
                    + "model_reasoning_efforts,is_host_catalog_model FROM ma_session")) {
                assertTrue(row.next());
                assertNull(row.getObject(1));
                assertEquals(0, row.getLong(2));
                assertNull(row.getObject(3));
                assertFalse(row.getBoolean(4));
                assertTrue(row.getBoolean(5));
                assertNull(row.getObject(6));
                assertNull(row.getObject(7));
                assertEquals(0, row.getInt(8));
            }
            try (var row = statement.executeQuery("SELECT model_id,model_revision,reasoning_effort,"
                    + "model_context_window,model_reasoning_efforts,is_host_catalog_model FROM ma_turn")) {
                assertTrue(row.next());
                assertNull(row.getObject(1));
                assertNull(row.getObject(2));
                assertNull(row.getObject(3));
                assertNull(row.getObject(4));
                assertNull(row.getObject(5));
                assertEquals(0, row.getInt(6));
            }
            assertThrows(SQLException.class, () -> statement.execute("UPDATE ma_session SET model_id='m'"));
            assertThrows(SQLException.class, () -> statement.execute("UPDATE ma_session SET reasoning_effort='high'"));
            assertThrows(SQLException.class, () -> statement.execute("UPDATE ma_session SET is_host_catalog_model=1"));
            assertThrows(SQLException.class, () -> statement.execute("UPDATE ma_session SET model_context_window=32768"));
            assertThrows(SQLException.class, () -> statement.execute("UPDATE ma_session SET model_reasoning_efforts='low'"));
            assertThrows(SQLException.class, () -> statement.execute("UPDATE ma_turn SET model_id='m'"));
            assertThrows(SQLException.class, () -> statement.execute("UPDATE ma_turn SET model_revision=1"));
            assertThrows(SQLException.class, () -> statement.execute("UPDATE ma_turn SET reasoning_effort='high'"));
            assertThrows(SQLException.class, () -> statement.execute("UPDATE ma_turn SET is_host_catalog_model=1"));
            assertThrows(SQLException.class, () -> statement.execute("UPDATE ma_turn SET model_context_window=32768"));
            assertThrows(SQLException.class, () -> statement.execute("UPDATE ma_turn SET model_reasoning_efforts='low'"));
            statement.execute("UPDATE ma_session SET model_id='m',model_revision=1,reasoning_effort='high',"
                    + "model_context_window=32768,model_reasoning_efforts='low,high',is_host_catalog_model=1");
            statement.execute("UPDATE ma_turn SET model_id='m',model_revision=1,reasoning_effort='high',"
                    + "model_context_window=32768,model_reasoning_efforts='low,high',is_host_catalog_model=1");
            assertThrows(SQLException.class, () -> statement.execute("UPDATE ma_session SET reasoning_effort='none'"));
            assertThrows(SQLException.class, () -> statement.execute("UPDATE ma_turn SET reasoning_effort='none'"));
            statement.execute("UPDATE ma_session SET reasoning_effort='none',"
                    + "model_reasoning='{\"profile\":\"openai-effort\"}',model_grant_actor_key='actor'");
            statement.execute("UPDATE ma_turn SET reasoning_effort='none',model_reasoning='{}'");
            assertThrows(SQLException.class, () -> statement.execute("UPDATE ma_session SET reasoning_effort='extreme'"));
            assertThrows(SQLException.class, () -> statement.execute("UPDATE ma_turn SET reasoning_effort='extreme'"));
            assertThrows(SQLException.class, () -> statement.execute("UPDATE ma_session SET model_context_window=0"));
            assertThrows(SQLException.class, () -> statement.execute("UPDATE ma_turn SET model_context_window=0"));
            assertThrows(SQLException.class, () -> statement.execute("UPDATE ma_session SET model_reasoning_efforts='ab'"));
            assertThrows(SQLException.class, () -> statement.execute("UPDATE ma_turn SET model_reasoning_efforts='ab'"));
            assertThrows(SQLException.class, () -> statement.execute(
                    "INSERT INTO ma_model_catalog (tenant_id,revision,catalog_json,gmt_create,gmt_modified)"
                            + " VALUES ('t-zero',0,'[]',1,1)"));
            assertThrows(SQLException.class, () -> statement.execute(
                    "INSERT INTO ma_model_catalog (tenant_id,revision,catalog_json,gmt_create,gmt_modified)"
                            + " VALUES ('t-big',9007199254740992,'[]',1,1)"));
            statement.execute("INSERT INTO ma_model_catalog (tenant_id,revision,catalog_json,gmt_create,gmt_modified)"
                    + " VALUES ('t-ok',1,'[]',1,1)");
            assertThrows(SQLException.class, () -> statement.execute("UPDATE ma_session SET model_revision=9007199254740992"));
            assertThrows(SQLException.class, () -> statement.execute("UPDATE ma_session SET is_ask_user_question_enabled=2"));
            statement.execute("UPDATE ma_session SET is_ask_user_question_enabled=0");
        }
        ManagedSchema.validate(source);
    }

    @Test
    void initializesExactlyTheTargetTablesAndValidatesWithoutRewriting() throws Exception {
        DataSource source = source();
        ManagedSchema.initialize(source);
        ManagedSchema.initialize(source);
        ManagedSchema.validate(source);
        assertEquals(33, ManagedSchema.schemaVersion(source));
        try (var connection = source.getConnection()) {
            assertEquals(
                    ManagedSchemaContract.TABLES, ManagedSchemaCatalog.tables(connection).keySet());
            assertEquals(ManagedSchemaContract.TABLES.size(), ManagedSchemaCatalog.tables(connection).size());
        }
    }

    @Test
    void preservesReceiptsAndNamespaceConstraintsAcrossRestart() throws Exception {
        DataSource source = initialized();
        try (var connection = source.getConnection()) {
            receipt(connection, "session", "SESSION_COMMAND");
            receipt(connection, "workspace", "WORKSPACE_CREATE");
        }
        ManagedSchema.initialize(source);
        assertEquals(33, ManagedSchema.schemaVersion(source));
        try (var connection = source.getConnection(); var statement = connection.createStatement()) {
            try (var row = statement.executeQuery("SELECT COUNT(*) FROM ma_request_receipt")) {
                assertTrue(row.next());
                assertEquals(2, row.getInt(1));
            }
            for (String invalid : Set.of("WORKSPACE_CREATE ", "workspace_create", "OTHER")) {
                assertThrows(SQLException.class, () -> receipt(connection, invalid, invalid));
            }
        }
    }

    @Test
    void rejectsSameNameNamespaceConstraintWithAnUnpublishedDefinition() throws Exception {
        DataSource source = initialized();
        String declaration =
                ManagedSchema.ddl()
                        .lines()
                        .filter(line -> line.contains("CONSTRAINT ck_ma_request_namespace CHECK"))
                        .findFirst()
                        .orElseThrow()
                        .trim()
                        .replaceFirst(",$", "");
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            statement.execute(
                    "ALTER TABLE ma_request_receipt DROP CONSTRAINT ck_ma_request_namespace");
            statement.execute(
                    "ALTER TABLE ma_request_receipt ADD "
                            + declaration.replace("'WORKSPACE_CREATE'", "'WORKSPACE_ATTACK'"));
        }
        assertThrows(IllegalStateException.class, () -> ManagedSchema.schemaVersion(source));
        assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
    }

    @Test
    void supportsDriversThatReportUppercaseMetadata() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL(
                "jdbc:h2:mem:managed-schema-upper-"
                        + UUID.randomUUID()
                        + ";MODE=MySQL;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        ManagedSchema.validate(source);
    }

    @Test
    void reportsMissingAndChangedProjectionExpressionsAsSchemaErrors() throws Exception {
        DataSource source = source();
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            int variant = 0;
            for (String declaration : Set.of("BOOLEAN",
                    "BOOLEAN GENERATED ALWAYS AS (last_sequence >= covered_sequence)")) {
                String table = "ma_generated_drift_" + variant++;
                statement.execute("CREATE TABLE " + table
                        + " (last_sequence BIGINT, covered_sequence BIGINT, is_projection_pending "
                        + declaration + ")");
                var error = assertThrows(SQLException.class,
                        () -> ManagedSchemaCatalog.validateGeneratedColumns(connection, table,
                                "    is_projection_pending BOOLEAN GENERATED ALWAYS AS"
                                        + " (last_sequence > covered_sequence)"));
                assertTrue(error.getMessage().contains(
                        "Managed schema generated column differs: " + table + ".is_projection_pending"));
            }
        }
    }

    @Test
    void rejectsForeignLegacyAndPartialSchemasBeforeCreatingAnything() throws Exception {
        for (String table : Set.of("managed_agent_session", "business_data", "ma_session")) {
            DataSource source = source();
            try (var connection = source.getConnection();
                    var statement = connection.createStatement()) {
                statement.execute("CREATE TABLE " + table + " (witness INT NOT NULL)");
                statement.execute("INSERT INTO " + table + " VALUES (42)");
            }
            assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
            try (var connection = source.getConnection();
                    var statement = connection.createStatement()) {
                assertEquals(Set.of(table), ManagedSchemaCatalog.tables(connection).keySet());
                try (var row = statement.executeQuery("SELECT witness FROM " + table)) {
                    assertTrue(row.next());
                    assertEquals(42, row.getInt(1));
                }
            }
        }
    }

    @Test
    void rejectsHistoryOnlyDatabaseBeforeCreatingTargetTables() throws Exception {
        DataSource source = source();
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            statement.execute("CREATE TABLE flyway_schema_history (witness INT NOT NULL)");
            statement.execute("INSERT INTO flyway_schema_history VALUES (42)");
        }
        assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            assertTrue(ManagedSchemaCatalog.tables(connection).isEmpty());
            try (var row = statement.executeQuery("SELECT witness FROM flyway_schema_history")) {
                assertTrue(row.next());
                assertEquals(42, row.getInt(1));
            }
        }
    }

    @Test
    void rejectsColumnDriftWithoutRepairingIt() throws Exception {
        DataSource source = initialized();
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            statement.execute("DROP INDEX idx_ma_read_session");
            statement.execute("ALTER TABLE ma_read_lease DROP COLUMN expires_at");
        }
        assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
    }

    @Test
    void acceptsMissingChecksWithoutRecreatingThem() throws Exception {
        DataSource source = initialized();
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            statement.execute("ALTER TABLE ma_operation DROP CONSTRAINT ck_ma_operation_kind");
            statement.execute("ALTER TABLE ma_session DROP CONSTRAINT ck_ma_session_resource_gc");
            ManagedSchema.validate(source);
            ManagedSchema.initialize(source);
            try (var result = statement.executeQuery(
                    "SELECT COUNT(*) FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS"
                            + " WHERE LOWER(CONSTRAINT_NAME) IN ('ck_ma_operation_kind', 'ck_ma_session_resource_gc')")) {
                assertTrue(result.next());
                assertEquals(0, result.getInt(1));
            }
            List<String[]> remainingChecks = new ArrayList<>();
            try (var result = statement.executeQuery(
                    "SELECT TABLE_NAME, CONSTRAINT_NAME FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS"
                            + " WHERE CONSTRAINT_TYPE = 'CHECK'"
                            + " AND LOWER(CONSTRAINT_NAME) LIKE 'ck_ma_%'")) {
                while (result.next()) {
                    remainingChecks.add(new String[] {result.getString(1), result.getString(2)});
                }
            }
            assertFalse(remainingChecks.isEmpty());
            for (String[] check : remainingChecks) {
                statement.execute("ALTER TABLE " + check[0] + " DROP CONSTRAINT " + check[1]);
            }
            ManagedSchema.validate(source);
            ManagedSchema.initialize(source);
            try (var result = statement.executeQuery(
                    "SELECT COUNT(*) FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS"
                            + " WHERE CONSTRAINT_TYPE = 'CHECK'"
                            + " AND LOWER(CONSTRAINT_NAME) LIKE 'ck_ma_%'")) {
                assertTrue(result.next());
                assertEquals(0, result.getInt(1));
            }
        }
    }

    @Test
    void keepsSessionIdentityLookupIndexBesideTheOwnerPlacementIndex() throws Exception {
        DataSource source = initialized();
        Map<String, Map<Integer, String>> indexes = new HashMap<>();
        try (var connection = source.getConnection();
                var rows = connection.getMetaData()
                        .getIndexInfo(null, null, "ma_session", false, true)) {
            while (rows.next()) {
                String column = rows.getString("COLUMN_NAME");
                if (column != null) {
                    indexes.computeIfAbsent(rows.getString("INDEX_NAME"), ignored -> new TreeMap<>())
                            .put(rows.getInt("ORDINAL_POSITION"), column);
                }
            }
        }
        // Holder placement checks and unambiguous-id counts look a Session up by
        // session_id alone; the owner index leads with the Harness instance, so
        // dropping this one silently restores a per-holder range scan.
        assertEquals(List.of("session_id"),
                List.copyOf(indexes.get("idx_ma_session_session_id").values()));
        assertEquals(List.of("harness_instance_id", "harness_owner_boot_id",
                        "harness_placement_state", "tenant_id", "session_id"),
                List.copyOf(indexes.get("idx_ma_harness_owner").values()));
    }

    @Test
    void requiresIndexedPhysicalStorageScopesWithoutRepairingDrift() throws Exception {
        for (String index :
                Set.of(
                        "idx_ma_runtime_storage_alias_state",
                        "idx_ma_session_storage_scope",
                        "idx_ma_head_workspace")) {
            DataSource source = initialized();
            try (var connection = source.getConnection();
                    var statement = connection.createStatement()) {
                statement.execute("DROP INDEX " + index);
            }
            assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
        }
        DataSource source = initialized();
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            statement.execute(
                    "ALTER TABLE ma_runtime_binding ALTER COLUMN storage_id SET NOT NULL");
        }
        assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
    }

    @Test
    void rejectsTightenedNullableControlHeadFields() throws Exception {
        DataSource source = initialized();
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            statement.execute(
                    "ALTER TABLE ma_session_head ALTER COLUMN journal_revision SET NOT NULL");
        }
        assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
    }

    @Test
    void rejectsDatetimeLeaseColumns() throws Exception {
        DataSource source = initialized();
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            statement.execute(
                    "ALTER TABLE ma_session_head ALTER COLUMN writer_lease_until DATETIME(0)");
        }
        assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
    }

    @Test
    void rejectsSameNameConstraintsWithDifferentRules() throws Exception {
        DataSource source = initialized();
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            statement.execute("ALTER TABLE ma_operation DROP CONSTRAINT ck_ma_operation_kind");
            statement.execute(
                    "ALTER TABLE ma_operation ADD CONSTRAINT ck_ma_operation_kind CHECK"
                            + " (claim_generation >= 0)");
        }
        assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
    }

    @Test
    void rejectsChangedUnderscoredOwnerKindInsteadOfTreatingItAsCharsetMetadata() throws Exception {
        DataSource source = initialized();
        String declaration =
                ManagedSchema.ddl()
                        .lines()
                        .filter(line -> line.contains("CONSTRAINT ck_ma_ref_owner CHECK"))
                        .findFirst()
                        .orElseThrow()
                        .trim()
                        .replaceFirst(",$", "");
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            statement.execute("ALTER TABLE ma_resource_ref DROP CONSTRAINT ck_ma_ref_owner");
            statement.execute(
                    "ALTER TABLE ma_resource_ref ADD "
                            + declaration.replace("'SESSION_RECORD'", "'SESSION_ATTACK'"));
        }
        assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
    }

    @Test
    void retainsBytePreciseTenantScopedSessionIdentities() throws Exception {
        DataSource source = initialized();
        try (var connection = source.getConnection()) {
            session(connection, "tenant", "session", "PUBLIC");
            session(connection, "tenant", "session ", "PUBLIC");
            session(connection, "tenant", "SESSION", "PUBLIC");
            session(connection, "another", "session", "CONTROL");
            session(connection, "third", "session", "PUBLIC");
            try (var statement = connection.createStatement();
                    var result =
                            statement.executeQuery(
                                    "SELECT tenant_id, session_id, creator_actor_key FROM"
                                            + " ma_session WHERE session_kind = 'CONTROL'")) {
                assertTrue(result.next());
                Map<String, Object> row = ManagedSchemaRows.read(result);
                assertEquals("another", row.get("tenant_id"));
                assertEquals("session", row.get("session_id"));
                assertNull(row.get("creator_actor_key"));
            }
        }
    }

    @Test
    void requiresCompletePublicBindingsWhileAllowingControlOnlyBindings() throws Exception {
        DataSource source = initialized();
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            session(connection, "tenant", "public", "PUBLIC");
            assertThrows(
                    SQLException.class,
                    () -> statement.execute("UPDATE ma_session SET workspace_id = 'workspace'"));
            statement.execute(
                    "UPDATE ma_session SET workspace_id = 'workspace',workspace_generation ="
                            + " 1,workspace_storage_id = 'storage',cwd_relative ="
                            + " '.',context_config_ref = 'config',context_revision ="
                            + " 1,workspace_config_ref = 'config',workspace_policy_ref = 'policy'");
            assertThrows(
                    SQLException.class,
                    () -> statement.execute("UPDATE ma_session SET context_revision = NULL"));
            assertThrows(
                    SQLException.class,
                    () -> statement.execute("UPDATE ma_session SET workspace_generation = 0"));
            session(connection, "tenant", "control", "CONTROL");
            statement.execute(
                    "UPDATE ma_session SET workspace_id = 'control-workspace'"
                            + " WHERE session_kind = 'CONTROL'");
        }
        ManagedSchema.validate(source);
    }

    @Test
    void harnessBarrierHasNoInventedJournalAndStorageFenceHasNoInventedPhysicalOwner()
            throws Exception {
        DataSource source = initialized();
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            statement.execute(
                    "INSERT INTO ma_session_head"
                        + " (tenant_id,session_id,harness_session_id,head_kind,gmt_create,gmt_modified)"
                        + " VALUES ("
                        + "'tenant','harness','harness','HARNESS'," + ManagedSchemaTime.SQL_NOW + "," + ManagedSchemaTime.SQL_NOW + ")");
            try (var row =
                    statement.executeQuery(
                            "SELECT journal_revision,writer_generation,activation_epoch FROM"
                                    + " ma_session_head")) {
                assertTrue(row.next());
                assertNull(row.getObject(1));
                assertNull(row.getObject(2));
                assertNull(row.getObject(3));
            }
            assertThrows(
                    SQLException.class,
                    () -> statement.execute("UPDATE ma_session_head SET journal_revision = 0"));
            statement.execute(
                    "INSERT INTO ma_storage (tenant_id,storage_id)"
                            + " VALUES ('tenant','storage')");
            try (var row =
                    statement.executeQuery(
                            "SELECT registration_state,physical_id FROM ma_storage")) {
                assertTrue(row.next());
                assertEquals("FENCE_ONLY", row.getString(1));
                assertNull(row.getObject(2));
            }
            assertThrows(
                    SQLException.class,
                    () ->
                            statement.execute(
                                    "UPDATE ma_storage SET registration_state = 'REGISTERED'"));
        }
    }

    @Test
    void enforcesWorkspaceDefaultAndStrictAclRoles() throws Exception {
        DataSource source = initialized();
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            workspace(statement, "first", true);
            assertThrows(SQLException.class, () -> workspace(statement, "second", true));
            workspace(statement, "second", false);
            statement.execute(
                    "INSERT INTO ma_workspace_access (tenant_id,workspace_id,actor_id,role)"
                            + " VALUES ('tenant','first','actor','READER')");
            assertThrows(
                    SQLException.class,
                    () ->
                            statement.execute(
                                    "INSERT INTO ma_workspace_access"
                                            + " (tenant_id,workspace_id,actor_id,role) VALUES"
                                            + " ('tenant','first','another','READER ' )"));
        }
    }

    @Test
    void operationKindsCannotBypassCaptureRequestIdentityOrGenerationChecks() throws Exception {
        DataSource source = initialized();
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            operation(statement, "one", "OUTPUT_UPLOAD", "same", "capture");
            assertThrows(
                    SQLException.class,
                    () -> operation(statement, "two", "OUTPUT_FINISH", "same", "capture"));
            operation(statement, "three", "OBJECT_PUT", "same", "capture");
            operation(statement, "four", "CAPTURE_GC", "same", "capture");
            assertThrows(
                    SQLException.class,
                    () -> operation(statement, "unknown", "ARBITRARY_WORKFLOW", "unknown", null));
            assertThrows(
                    SQLException.class,
                    () -> operation(statement, "padded", "CLOSE ", "padded", null));
            assertThrows(
                    SQLException.class,
                    () -> statement.execute("UPDATE ma_operation SET claim_generation = -1"));
        }
    }

    // Server and Broker must admit every operation kind their routes write.
    @Test
    void theCurrentOperationKindCheckAdmitsEveryShippedKind() throws Exception {
        DataSource migrated = source();
        Flyway.configure()
                .dataSource(migrated)
                .locations(ManagedSchema.FLYWAY_LOCATION)
                .load()
                .migrate();
        for (DataSource source : new DataSource[] {initialized(), migrated}) {
            try (var connection = source.getConnection();
                    var statement = connection.createStatement()) {
                for (var kind : ManagedSchemaContract.OperationKind.values()) {
                    operation(statement, kind.name(), kind.name(), kind.name(), null);
                }
                // SshWorkspaceStore writes this kind as a plain string.
                operation(statement, "WORKSPACE_CREATE", "WORKSPACE_CREATE",
                        "WORKSPACE_CREATE", null);
                assertThrows(SQLException.class,
                        () -> operation(statement, "unknown", "INPUT", "unknown", null));
            }
        }
    }

    // Every shipped receipt namespace must satisfy the length CHECK, including the
    // RESOURCE_ALLOCATE namespace used by session resource allocation.
    @Test
    void theCurrentReceiptNamespaceCheckAdmitsEveryShippedNamespace() throws Exception {
        DataSource migrated = source();
        Flyway.configure()
                .dataSource(migrated)
                .locations(ManagedSchema.FLYWAY_LOCATION)
                .load()
                .migrate();
        for (DataSource source : new DataSource[] {initialized(), migrated}) {
            try (var connection = source.getConnection()) {
                for (var namespace : ManagedSchemaContract.ReceiptNamespace.values()) {
                    receipt(connection, namespace.name(), namespace.name());
                }
                assertThrows(SQLException.class,
                        () -> receipt(connection, "unknown", "RESOURCE_ALLOCATE_EXTRA"));
            }
        }
    }

    @Test
    void hookOnceRemainsUniqueWithoutDatabaseForeignKeys() throws Exception {
        DataSource source = initialized();
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            String prefix =
                    "INSERT INTO ma_session_record"
                        + " (tenant_id,workspace_id,session_id,domain,record_id,revision,gmt_create,record_resource_id,hook_once_key)"
                        + " VALUES ";
            statement.execute(
                    prefix
                            + "('tenant','workspace','session','hook','record1',1,0,'body','once')");
            assertThrows(
                    SQLException.class,
                    () ->
                            statement.execute(
                                    prefix
                                            + "('tenant','workspace','session','hook','record2',1,0,'body','once')"));
            statement.execute(
                    "INSERT INTO ma_resource_ref"
                        + " (owner_kind,owner_ref,owner_revision,resource_id,tenant_id,session_id,gmt_create)"
                        + " VALUES"
                        + " ('JOURNAL','scope',1,'missing','tenant','session'," + ManagedSchemaTime.SQL_NOW + ")");
            ManagedSchema.validate(source);
        }
    }

    @Test
    void jdbcRowAdapterPreservesBodiesAndAuthBytesAndNormalizesTemporalValues() throws Exception {
        try (var connection = source().getConnection();
                var statement = connection.createStatement();
                var row =
                        statement.executeQuery(
                                "SELECT CAST(X'0102' AS BLOB) AS inline_bytes, CAST('record' AS CLOB) AS record_json, CAST('tenant ' AS VARBINARY) AS tenant_id, CAST(X'0304' AS VARBINARY) AS record_bytes, CAST(CURRENT_TIMESTAMP(6) AS TIMESTAMP) AS observed_at")) {
            assertTrue(row.next());
            var values = ManagedSchemaRows.read(row);
            org.junit.jupiter.api.Assertions.assertArrayEquals(
                    new byte[] {1, 2}, (byte[]) values.get("inline_bytes"));
            org.junit.jupiter.api.Assertions.assertArrayEquals(
                    new byte[] {3, 4}, (byte[]) values.get("record_bytes"));
            assertEquals("record", values.get("record_json"));
            assertEquals("tenant ", values.get("tenant_id"));
            assertTrue(values.get("observed_at") instanceof java.sql.Timestamp);
        }
    }

    @Test
    void tupleKeysDoNotNormalizeIdentityOrAmbiguouslyConcatenateComponents() {
        assertNotEquals(ManagedSchemaKeys.key("ab", "c"), ManagedSchemaKeys.key("a", "bc"));
        assertNotEquals(
                ManagedSchemaKeys.key("tenant", "session"),
                ManagedSchemaKeys.key("tenant", "session "));
        assertNotEquals(
                ManagedSchemaKeys.key("tenant", "SESSION"),
                ManagedSchemaKeys.key("tenant", "session"));
        assertNotEquals(ManagedSchemaKeys.key("é"), ManagedSchemaKeys.key("e\u0301"));
        assertEquals(64, ManagedSchemaKeys.key("identity").length());
        assertThrows(IllegalArgumentException.class, () -> ManagedSchemaKeys.key("\ud800"));
        assertThrows(IllegalArgumentException.class, ManagedSchemaKeys::key);
    }

    private static void session(Connection connection, String tenant, String session, String kind)
            throws SQLException {
        try (var statement =
                connection.prepareStatement(
                        "INSERT INTO ma_session"
                            + " (tenant_id,session_id,agent_id,session_kind,gmt_create,gmt_modified)"
                            + " VALUES (?,?,?,?,0,0)")) {
            statement.setString(1, tenant);
            statement.setString(2, session);
            statement.setString(3, "agent");
            statement.setString(4, kind);
            statement.executeUpdate();
        }
    }

    private static void workspace(java.sql.Statement statement, String id, boolean isDefault)
            throws SQLException {
        statement.execute(
                "INSERT INTO ma_workspace (tenant_id,workspace_id,workspace_generation,storage_id,"
                        + "display_name,config_ref,policy_ref,state,is_default) VALUES ('tenant','"
                        + id
                        + "',1,'storage','Workspace','config','policy','ACTIVE',"
                        + isDefault
                        + ")");
    }

    private static void operation(
            java.sql.Statement statement, String key, String kind, String id, String capture)
            throws SQLException {
        statement.execute(
                "INSERT INTO ma_operation"
                    + " (operation_ref,scope_kind,scope_id,operation_id,operation_kind,tenant_id,"
                    + "target_kind,target_id,request_digest,request_json,state,phase,publication_id,gmt_create,gmt_modified)"
                    + " VALUES ('"
                        + key
                        + "','SESSION','scope','"
                        + id
                        + "','"
                        + kind
                        + "','tenant','CAPTURE','target','digest','{}','PENDING','ADMITTED',"
                        + (capture == null ? "NULL" : "'" + capture + "'")
                        + ",0,0)");
    }

    private static DataSource initialized() {
        DataSource source = source();
        ManagedSchema.initialize(source);
        return source;
    }

    private static void receipt(Connection connection, String key, String namespace)
            throws SQLException {
        try (var statement =
                connection.prepareStatement(
                        "INSERT INTO ma_request_receipt (receipt_key, namespace,"
                            + " tenant_id, scope_kind, scope_ref, scope_id, idempotency_key,"
                            + " idempotency_digest, request_digest, state, gmt_create, gmt_modified)"
                            + " VALUES (?, ?, 'tenant', 'ACTOR', '"
                            + ManagedIdentityRefs.receiptScopeRef("tenant", "actor")
                            + "', 'actor', ?, ?, 'digest', 'PENDING', 1, 1)")) {
            statement.setString(1, ManagedSchemaKeys.key(key));
            statement.setString(2, namespace);
            statement.setString(3, key);
            statement.setString(4, ManagedSchemaKeys.key(key));
            statement.executeUpdate();
        }
    }

    private static DataSource source() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL(
                "jdbc:h2:mem:managed-schema-"
                        + UUID.randomUUID()
                        + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        return source;
    }
}
