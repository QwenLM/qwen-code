package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.managedagent.config.ManagedSchemaConfiguration;
import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.SQLException;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * Real MySQL 8.4 verification for Batch 4 (V22) hardened TEXT and MEDIUMTEXT narrowing:
 * exact metadata across all 15 narrowed columns, V21->V22 upgrade with CHECK-constraint
 * preservation, strict SQL mode 65,535/65,536 and 16,777,215/16,777,216 boundaries,
 * pre-migration OCTET_LENGTH aborts before any ALTER, storage-type drift rejection, and
 * V21 older-binary refusal.
 */
class ManagedSchemaBatch4TextNarrowingMySqlIT {
    private static final String CANARY = "SECRET_BATCH4_MYSQL_DO_NOT_LOG!!";
    private static final String[][] ALL_BATCH4_TEXT_COLUMNS = {
            {"ma_event_stream", "output_ranges_json", "YES"},
            {"ma_operation", "lifecycle_effects_receipt_json", "YES"},
            {"ma_storage", "registration_json", "YES"},
            {"ma_side_query", "usage_json", "YES"},
            {"ma_session_worktree", "plan_json", "NO"},
            {"ma_session_worktree", "identity_json", "YES"}
    };
    private static final String[][] ALL_BATCH4_MEDIUMTEXT_COLUMNS = {
            {"ma_session_record", "options_json", "YES"},
            {"ma_workspace", "conflict_paths", "YES"},
            {"ma_extension_package", "permission_declarations_json", "YES"},
            {"ma_tool_execution", "reference_json", "NO"},
            {"ma_tool_execution", "result_json", "YES"},
            {"ma_runtime_stage", "entry_json", "NO"},
            {"ma_channel_instance", "policy_json", "NO"},
            {"ma_client_files_request", "payload_json", "NO"},
            {"ma_client_files_request", "response_json", "YES"}
    };

    @Test
    void freshInstallAndV21UpgradeNarrowAllFifteenBatch4ColumnsAndEnforceBoundaries() throws Exception {
        String exact65535 = "😀".repeat(16_383) + "abc";
        String exact65536 = CANARY + "😀".repeat(16_376);
        String large100k = "m".repeat(100_000);
        assertThat(exact65535.getBytes(StandardCharsets.UTF_8).length).isEqualTo(65_535);
        assertThat(exact65536.getBytes(StandardCharsets.UTF_8).length).isEqualTo(65_536);

        try (var fresh = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var flyway = Flyway.configure().dataSource(fresh.source()).locations(ManagedSchema.FLYWAY_LOCATION).load();
            new ManagedSchemaConfiguration().freshManagedSchema(fresh.source()).migrate(flyway);
            ManagedSchema.validate(fresh.source());
            assertThat(ManagedSchema.schemaVersion(fresh.source())).isEqualTo(33);
            var freshJdbc = new ManagedSchemaJdbcTemplate(fresh.source());
            assertAllBatch4ColumnsNarrowed(freshJdbc);
        }

        try (var upgraded = new IsolatedManagedSchemaMySqlTestDatabase()) {
            migrateTo(upgraded.source(), "21");
            var jdbc = new ManagedSchemaJdbcTemplate(upgraded.source());
            seedBatch4Rows(jdbc, exact65535, exact65535, large100k);
            seedClientFilesSql(jdbc, "cf-max", "CONCAT(REPEAT('😀', 4194303), 'abc')", "'{}'");
            assertThat(jdbc.queryForObject(
                    "SELECT OCTET_LENGTH(payload_json) FROM ma_client_files_request WHERE request_id = 'cf-max'",
                    Long.class)).isEqualTo(16_777_215L);

            var flyway = Flyway.configure().dataSource(upgraded.source())
                    .locations(ManagedSchema.FLYWAY_LOCATION).load();
            new ManagedSchemaConfiguration().freshManagedSchema(upgraded.source()).migrate(flyway);

            ManagedSchema.validate(upgraded.source());
            assertThat(ManagedSchema.schemaVersion(upgraded.source())).isEqualTo(33);
            assertAllBatch4ColumnsNarrowed(jdbc);
            assertThat(jdbc.queryForObject(
                    "SELECT output_ranges_json FROM ma_event_stream WHERE session_id = 's-b4'", String.class))
                    .isEqualTo("{\"c1:stdout\":[1,2]}");
            assertThat(jdbc.queryForObject(
                    "SELECT registration_json FROM ma_storage WHERE storage_id = 'st-b4'", String.class))
                    .isEqualTo("{\"identity\":{\"kind\":\"LOCAL\"}}");
            assertThat(jdbc.queryForMap(
                    "SELECT plan_json, identity_json FROM ma_session_worktree WHERE session_id = 's-b4'"))
                    .containsEntry("plan_json", exact65535)
                    .containsEntry("identity_json", exact65535);
            assertThat(jdbc.queryForObject(
                    "SELECT options_json FROM ma_session_record WHERE record_id = 'rec-b4'", String.class))
                    .isEqualTo(large100k);
            assertThat(jdbc.queryForObject(
                    "SELECT OCTET_LENGTH(payload_json) FROM ma_client_files_request WHERE request_id = 'cf-max'",
                    Long.class)).isEqualTo(16_777_215L);

            // CHECK constraints referencing V22 columns remain enforced on MySQL 8.4 (error 3819).
            try (var connection = upgraded.source().getConnection()) {
                try (var insertStorage = connection.prepareStatement(
                        "INSERT INTO ma_storage (tenant_id, storage_id, physical_id, registration_state,"
                                + " storage_kind, registration_revision, registration_json, gmt_create,"
                                + " gmt_modified) VALUES ('tenant', 'st-bad', ?, 'REGISTERED', 'LOCAL',"
                                + " 1, NULL, 1, 1)")) {
                    insertStorage.setBytes(1, "phys-bad".getBytes(StandardCharsets.UTF_8));
                    assertThatThrownBy(insertStorage::executeUpdate)
                            .isInstanceOf(SQLException.class)
                            .extracting(error -> ((SQLException) error).getErrorCode())
                            .isEqualTo(3819);
                }
                try (var insertRecord = connection.prepareStatement(
                        "INSERT INTO ma_session_record (tenant_id, session_id, domain, record_id,"
                                + " revision, gmt_create, record_kind, action_id, action_version,"
                                + " options_json) VALUES ('tenant', 's-b4', 'action', 'rec-bad',"
                                + " 1, 1, 'ACTION', 'act-bad', 1, NULL)")) {
                    assertThatThrownBy(insertRecord::executeUpdate)
                            .isInstanceOf(SQLException.class)
                            .extracting(error -> ((SQLException) error).getErrorCode())
                            .isEqualTo(3819);
                }

                // Strict SQL mode rejects 65,536-byte write on V22 TEXT column (error 1406) without truncation.
                try (var updateWorktree = connection.prepareStatement(
                        "UPDATE ma_session_worktree SET identity_json = ? WHERE session_id = 's-b4'")) {
                    updateWorktree.setString(1, exact65536);
                    assertThatThrownBy(updateWorktree::executeUpdate)
                            .isInstanceOf(SQLException.class)
                            .extracting(error -> ((SQLException) error).getErrorCode())
                            .isEqualTo(1406);
                }
                assertThat(jdbc.queryForObject(
                        "SELECT identity_json FROM ma_session_worktree WHERE session_id = 's-b4'", String.class))
                        .isEqualTo(exact65535);

                // Strict SQL mode rejects 16,777,216-byte write on V22 MEDIUMTEXT column (error 1406).
                try (var updateClientFiles = connection.prepareStatement(
                        "UPDATE ma_client_files_request SET payload_json = CONCAT(?, REPEAT('😀', 4194296))"
                                + " WHERE request_id = 'cf-max'")) {
                    updateClientFiles.setString(1, CANARY);
                    assertThatThrownBy(updateClientFiles::executeUpdate)
                            .isInstanceOf(SQLException.class)
                            .extracting(error -> ((SQLException) error).getErrorCode())
                            .isEqualTo(1406);
                }
                assertThat(jdbc.queryForObject(
                        "SELECT OCTET_LENGTH(payload_json) FROM ma_client_files_request WHERE request_id = 'cf-max'",
                        Long.class)).isEqualTo(16_777_215L);
            }
        }
    }

    @Test
    void abortsV21ToV22UpgradeOnOversizedTextAndMediumtextRowsBeforeAnyAlter() {
        String exact65536 = CANARY + "😀".repeat(16_376);
        assertThat(exact65536.getBytes(StandardCharsets.UTF_8).length).isEqualTo(65_536);

        // 1. Oversized V22 TEXT column (ma_session_worktree.identity_json) blocks before any ALTER executes.
        try (var blockedText = new IsolatedManagedSchemaMySqlTestDatabase()) {
            migrateTo(blockedText.source(), "21");
            var jdbc = new ManagedSchemaJdbcTemplate(blockedText.source());
            seedBatch4Rows(jdbc, "{\"ok\":true}", exact65536, "{\"ok\":true}");

            var flyway = Flyway.configure().dataSource(blockedText.source())
                    .locations(ManagedSchema.FLYWAY_LOCATION).load();
            assertThatThrownBy(() -> new ManagedSchemaConfiguration().freshManagedSchema(blockedText.source())
                    .migrate(flyway))
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessage("Managed schema narrowing preflight failed")
                    .rootCause()
                    .hasMessageContaining("ma_session_worktree.identity_json")
                    .hasMessageContaining("LONGTEXT->TEXT")
                    .hasMessageContaining("limit=65535")
                    .hasMessageContaining("max_bytes=65536")
                    .hasMessageContaining("oversized_rows=1")
                    .hasMessageNotContaining(CANARY);

            assertUnmodifiedV21Types(jdbc);
            assertThat(jdbc.queryForList(
                    "SELECT version FROM flyway_schema_history WHERE version IS NOT NULL ORDER BY installed_rank",
                    String.class)).doesNotContain("22", "23", "24", "25", "26", "27", "28", "29", "30", "31", "32", "33");
            assertThat(jdbc.queryForObject(
                    "SELECT COUNT(*) FROM flyway_schema_history WHERE success = 0", Integer.class))
                    .isZero();
            assertThat(jdbc.queryForObject(
                    "SELECT identity_json FROM ma_session_worktree WHERE session_id = 's-b4'", String.class))
                    .isEqualTo(exact65536);
        }

        // 2. Oversized final-statement V22 MEDIUMTEXT column (ma_client_files_request.response_json) blocks
        // before any earlier V22 ALTER executes.
        try (var blockedMedium = new IsolatedManagedSchemaMySqlTestDatabase()) {
            migrateTo(blockedMedium.source(), "21");
            var jdbc = new ManagedSchemaJdbcTemplate(blockedMedium.source());
            seedClientFilesSql(jdbc, "cf-over", "'{}'", "CONCAT(?, REPEAT('😀', 4194296))", CANARY);
            assertThat(jdbc.queryForObject(
                    "SELECT OCTET_LENGTH(response_json) FROM ma_client_files_request WHERE request_id = 'cf-over'",
                    Long.class)).isEqualTo(16_777_216L);

            var flyway = Flyway.configure().dataSource(blockedMedium.source())
                    .locations(ManagedSchema.FLYWAY_LOCATION).load();
            assertThatThrownBy(() -> new ManagedSchemaConfiguration().freshManagedSchema(blockedMedium.source())
                    .migrate(flyway))
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessage("Managed schema narrowing preflight failed")
                    .rootCause()
                    .hasMessageContaining("ma_client_files_request.response_json")
                    .hasMessageContaining("LONGTEXT->MEDIUMTEXT")
                    .hasMessageContaining("limit=16777215")
                    .hasMessageContaining("max_bytes=16777216")
                    .hasMessageContaining("oversized_rows=1")
                    .hasMessageNotContaining(CANARY);

            assertUnmodifiedV21Types(jdbc);
            assertThat(jdbc.queryForList(
                    "SELECT version FROM flyway_schema_history WHERE version IS NOT NULL ORDER BY installed_rank",
                    String.class)).doesNotContain("22", "23", "24", "25", "26", "27", "28", "29", "30", "31", "32", "33");
            assertThat(jdbc.queryForObject(
                    "SELECT COUNT(*) FROM flyway_schema_history WHERE success = 0", Integer.class))
                    .isZero();
            assertThat(jdbc.queryForObject(
                    "SELECT OCTET_LENGTH(response_json) FROM ma_client_files_request WHERE request_id = 'cf-over'",
                    Long.class)).isEqualTo(16_777_216L);
        }
    }

    @Test
    void rejectsMySqlStorageTypeMismatchesForBatch4AndRetainedLongtextColumns() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var source = database.source();
            ManagedSchema.initialize(source);
            ManagedSchema.validate(source);

            try (var connection = source.getConnection();
                    var statement = connection.createStatement()) {
                for (String wrongType : List.of("LONGTEXT", "MEDIUMTEXT")) {
                    statement.execute(
                            "ALTER TABLE ma_storage MODIFY COLUMN registration_json " + wrongType + " NULL");
                    try {
                        assertThatThrownBy(() -> ManagedSchema.validate(source))
                                .as("validate with ma_storage.registration_json=" + wrongType)
                                .isInstanceOf(IllegalStateException.class)
                                .rootCause()
                                .hasMessageContaining("ma_storage.registration_json");
                    } finally {
                        statement.execute(
                                "ALTER TABLE ma_storage MODIFY COLUMN registration_json TEXT NULL");
                    }
                    ManagedSchema.validate(source);
                }

                for (String wrongType : List.of("LONGTEXT", "TEXT")) {
                    statement.execute(
                            "ALTER TABLE ma_client_files_request MODIFY COLUMN payload_json "
                                    + wrongType + " NOT NULL");
                    try {
                        assertThatThrownBy(() -> ManagedSchema.validate(source))
                                .as("validate with ma_client_files_request.payload_json=" + wrongType)
                                .isInstanceOf(IllegalStateException.class)
                                .rootCause()
                                .hasMessageContaining("ma_client_files_request.payload_json");
                    } finally {
                        statement.execute(
                                "ALTER TABLE ma_client_files_request MODIFY COLUMN payload_json MEDIUMTEXT NOT NULL");
                    }
                    ManagedSchema.validate(source);
                }

                // Deferred retained LONGTEXT column downgraded to MEDIUMTEXT must fail validation.
                statement.execute(
                        "ALTER TABLE ma_request_receipt MODIFY COLUMN result_json MEDIUMTEXT NULL");
                try {
                    assertThatThrownBy(() -> ManagedSchema.validate(source))
                            .isInstanceOf(IllegalStateException.class)
                            .rootCause()
                            .hasMessageContaining("ma_request_receipt.result_json");
                } finally {
                    statement.execute(
                            "ALTER TABLE ma_request_receipt MODIFY COLUMN result_json LONGTEXT NULL");
                }
                ManagedSchema.validate(source);
            }
        }
    }

    @Test
    void olderV21DistributionRefusesV22MySqlCatalog(@TempDir Path tempDir) throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var source = database.source();
            migrateTo(source, "22");
            var v22Chain = scriptsUpTo("22");
            assertThat(ManagedSchema.schemaVersion(source, v22Chain, ManagedSchema.canonicalTargetTables(v22Chain)))
                    .isEqualTo(22);

            List<ManagedSchema.MigrationScript> v21Chain = scriptsUpTo("21");
            Path v21Dir = Files.createDirectories(tempDir.resolve("v21-mysql"));
            for (ManagedSchema.MigrationScript script : v21Chain) {
                Files.writeString(v21Dir.resolve(script.fileName()), script.sql(), StandardCharsets.UTF_8);
            }
            var v21Flyway = Flyway.configure()
                    .dataSource(source)
                    .locations("filesystem:" + v21Dir.toAbsolutePath())
                    .load();

            assertThatThrownBy(() -> new ManagedSchemaConfiguration()
                    .migrationStrategy(source, v21Chain, ManagedSchema.canonicalTargetTables(v21Chain))
                    .migrate(v21Flyway))
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessageContaining("Database schema version 22 is newer than or unsupported");
            assertThatThrownBy(() -> ManagedSchema.validate(
                    source, v21Chain, ManagedSchema.canonicalTargetTables(v21Chain)))
                    .isInstanceOf(IllegalStateException.class)
                    .rootCause()
                    .hasMessageContaining("Database schema version 22 is newer than or unsupported");
        }
    }

    private static void assertAllBatch4ColumnsNarrowed(ManagedSchemaJdbcTemplate jdbc) {
        assertColumnsMatchType(jdbc, ALL_BATCH4_TEXT_COLUMNS, "text", 65_535L);
        assertColumnsMatchType(jdbc, ALL_BATCH4_MEDIUMTEXT_COLUMNS, "mediumtext", 16_777_215L);
    }

    private static void assertUnmodifiedV21Types(ManagedSchemaJdbcTemplate jdbc) {
        for (String[] pair : new String[][] {
                {"ma_event_stream", "output_ranges_json"},
                {"ma_storage", "registration_json"},
                {"ma_session_worktree", "plan_json"},
                {"ma_session_worktree", "identity_json"},
                {"ma_session_record", "options_json"},
                {"ma_client_files_request", "payload_json"},
                {"ma_client_files_request", "response_json"}
        }) {
            assertThat(columnDataType(jdbc, pair[0], pair[1]))
                    .as(pair[0] + "." + pair[1])
                    .isEqualTo("longtext");
        }
    }

    private static void assertColumnsMatchType(
            ManagedSchemaJdbcTemplate jdbc, String[][] columns, String expectedType, long expectedOctetLength) {
        for (String[] expected : columns) {
            var meta = jdbc.queryForObject(
                    "SELECT DATA_TYPE, CHARACTER_OCTET_LENGTH, IS_NULLABLE FROM information_schema.columns"
                            + " WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?",
                    (row, index) -> Map.of(
                            "dataType", String.valueOf(row.getString(1)),
                            "octetLength", row.getLong(2),
                            "isNullable", String.valueOf(row.getString(3))),
                    expected[0], expected[1]);
            assertThat(meta).isNotNull();
            assertThat(meta.get("dataType")).as(expected[0] + "." + expected[1]).isEqualTo(expectedType);
            assertThat(meta.get("octetLength")).as(expected[0] + "." + expected[1]).isEqualTo(expectedOctetLength);
            assertThat(meta.get("isNullable")).as(expected[0] + "." + expected[1]).isEqualTo(expected[2]);
        }
    }

    private static String columnDataType(ManagedSchemaJdbcTemplate jdbc, String table, String column) {
        return jdbc.queryForObject(
                "SELECT DATA_TYPE FROM information_schema.columns"
                        + " WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?",
                String.class, table, column);
    }

    private static void migrateTo(DataSource source, String version) {
        List<ManagedSchema.MigrationScript> chain = scriptsUpTo(version);
        var flyway = Flyway.configure()
                .dataSource(source)
                .locations(ManagedSchema.FLYWAY_LOCATION)
                .target(version)
                .load();
        new ManagedSchemaConfiguration()
                .migrationStrategy(source, chain, ManagedSchema.canonicalTargetTables(chain))
                .migrate(flyway);
    }

    private static List<ManagedSchema.MigrationScript> scriptsUpTo(String version) {
        return ManagedSchema.migrations().stream()
                .filter(script -> ManagedSchema.compareVersionStrings(script.normalizedVersion(), version) <= 0)
                .toList();
    }

    private static void seedBatch4Rows(
            ManagedSchemaJdbcTemplate jdbc,
            String planJson,
            String identityJson,
            String largeMediumtext) {
        jdbc.update(
                "INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id,"
                        + " output_ranges_json, gmt_modified)"
                        + " VALUES ('tenant', 's-b4', 'TASK', 'stream-b4', '{\"c1:stdout\":[1,2]}', 1)");
        jdbc.update(
                "INSERT INTO ma_storage (tenant_id, storage_id, physical_id, registration_state,"
                        + " storage_kind, registration_revision, registration_json, gmt_create, gmt_modified)"
                        + " VALUES ('tenant', 'st-b4', ?, 'REGISTERED', 'LOCAL', 1,"
                        + " '{\"identity\":{\"kind\":\"LOCAL\"}}', 1, 1)",
                "phys-b4".getBytes(StandardCharsets.UTF_8));
        jdbc.update(
                "INSERT INTO ma_session_worktree (tenant_id, session_id, workspace_id, storage_id,"
                        + " physical_id, worktree_id, owner_actor_key, state, revision, plan_json,"
                        + " identity_json, operation_id, gmt_create, gmt_modified)"
                        + " VALUES ('tenant', 's-b4', 'ws-b4', 'st-b4', ?, ?, 'actor-1', 'READY', 1,"
                        + " ?, ?, 'op-wt-b4', 1, 1)",
                "phys-b4".getBytes(StandardCharsets.UTF_8),
                "w".repeat(32),
                planJson,
                identityJson);
        jdbc.update(
                "INSERT INTO ma_session_record (tenant_id, session_id, domain, record_id, revision,"
                        + " gmt_create, record_kind, action_id, action_version, options_json)"
                        + " VALUES ('tenant', 's-b4', 'action', 'rec-b4', 1, 1, 'ACTION', 'act-b4', 1, ?)",
                largeMediumtext);
    }

    private static void seedClientFilesSql(
            ManagedSchemaJdbcTemplate jdbc,
            String requestId,
            String payloadExpression,
            String responseExpression,
            Object... args) {
        Object[] params = new Object[args.length + 1];
        params[0] = requestId;
        System.arraycopy(args, 0, params, 1, args.length);
        jdbc.update(
                "INSERT INTO ma_client_files_request (tenant_id, session_id, binding_generation, request_id,"
                        + " payload_json, state, response_json, expires_at, gmt_create, gmt_modified)"
                        + " VALUES ('tenant', 's-b4', 1, ?, " + payloadExpression + ", 'answered', "
                        + responseExpression + ", 100, 1, 1)",
                params);
    }
}
