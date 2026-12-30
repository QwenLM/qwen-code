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
 * Real MySQL 8.4 verification for V18 TEXT column narrowing, exact storage-type checks,
 * 65,535/65,536 UTF-8 byte boundaries, pre-migration OCTET_LENGTH aborts, and V17 refusal.
 */
class ManagedSchemaTextNarrowingMySqlIT {
    private static final String CANARY = "SECRET_MYSQL_PAYLOAD_DO_NOT_LOG!";

    @Test
    void freshInstallAndV17UpgradeProduceExactTextColumnsAndPreserveBoundedPayloads() {
        String rulesJson = "{\"allow\":[\"Bash(echo \\\"中文😀\\\")\"],\"ask\":[],\"deny\":[]}";
        String sessionEnv = "{\"PROJECT_ID\":\"alpha\\\\\\\"日本語😀\"}";
        String turnEnv = "{\"PROJECT_ID\":\"alpha\\\\\\\"日本語😀\",\"RESOURCE_GROUP_ID\":null}";

        try (var fresh = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var flyway = Flyway.configure().dataSource(fresh.source()).locations(ManagedSchema.FLYWAY_LOCATION).load();
            new ManagedSchemaConfiguration().freshManagedSchema(fresh.source()).migrate(flyway);
            ManagedSchema.validate(fresh.source());
            assertThat(ManagedSchema.schemaVersion(fresh.source())).isEqualTo(19);
            assertNarrowedColumnsAreText(new ManagedSchemaJdbcTemplate(fresh.source()));
        }

        try (var upgraded = new IsolatedManagedSchemaMySqlTestDatabase()) {
            migrateToV17(upgraded.source());
            var jdbc = new ManagedSchemaJdbcTemplate(upgraded.source());
            seedSessionAndTurn(jdbc, "s-v17", "t-v17", rulesJson, sessionEnv, rulesJson, turnEnv);

            var flyway = Flyway.configure().dataSource(upgraded.source())
                    .locations(ManagedSchema.FLYWAY_LOCATION).load();
            new ManagedSchemaConfiguration().freshManagedSchema(upgraded.source()).migrate(flyway);

            ManagedSchema.validate(upgraded.source());
            assertThat(ManagedSchema.schemaVersion(upgraded.source())).isEqualTo(19);
            assertNarrowedColumnsAreText(jdbc);
            assertThat(jdbc.queryForMap(
                    "SELECT permission_rules_json, shell_environment_json FROM ma_session WHERE session_id = 's-v17'"))
                    .containsEntry("permission_rules_json", rulesJson)
                    .containsEntry("shell_environment_json", sessionEnv);
            assertThat(jdbc.queryForMap(
                    "SELECT permission_rules_json, shell_environment_json FROM ma_turn WHERE turn_id = 't-v17'"))
                    .containsEntry("permission_rules_json", rulesJson)
                    .containsEntry("shell_environment_json", turnEnv);
        }
    }

    @Test
    void rejectsMySqlStorageTypeMismatchesForTextAndLongtextColumns() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var source = database.source();
            ManagedSchema.initialize(source);
            ManagedSchema.validate(source);

            try (var connection = source.getConnection();
                    var statement = connection.createStatement()) {
                for (String wrongType : List.of("LONGTEXT", "MEDIUMTEXT", "TINYTEXT", "VARCHAR(255)")) {
                    statement.execute("ALTER TABLE ma_session MODIFY COLUMN shell_environment_json "
                            + wrongType + " NULL");
                    try {
                        assertThatThrownBy(() -> ManagedSchema.validate(source))
                                .as("validate with ma_session.shell_environment_json=" + wrongType)
                                .isInstanceOf(IllegalStateException.class);
                        assertThatThrownBy(() -> ManagedSchema.initialize(source))
                                .as("initialize with ma_session.shell_environment_json=" + wrongType)
                                .isInstanceOf(IllegalStateException.class);
                    } finally {
                        statement.execute("ALTER TABLE ma_session MODIFY COLUMN shell_environment_json TEXT NULL");
                    }
                    ManagedSchema.validate(source);
                }

                // A LONGTEXT column downgraded to TEXT must also fail validation.
                statement.execute("ALTER TABLE ma_session MODIFY COLUMN model_config_ciphertext TEXT NULL");
                try {
                    assertThatThrownBy(() -> ManagedSchema.validate(source))
                            .isInstanceOf(IllegalStateException.class)
                            .rootCause()
                            .hasMessageContaining("ma_session.model_config_ciphertext");
                } finally {
                    statement.execute("ALTER TABLE ma_session MODIFY COLUMN model_config_ciphertext LONGTEXT NULL");
                }
                ManagedSchema.validate(source);
            }
        }
    }

    @Test
    void enforces65535ByteTextBoundaryAndAbortsV17UpgradeOn65536ByteRowBeforeAnyAlter() throws Exception {
        String exact65535 = "😀".repeat(16_383) + "abc";
        String exact65536 = CANARY + "😀".repeat(16_376); // 32 + 16376*4 = 65536 UTF-8 bytes
        assertThat(exact65535.getBytes(StandardCharsets.UTF_8).length).isEqualTo(65_535);
        assertThat(exact65536.getBytes(StandardCharsets.UTF_8).length).isEqualTo(65_536);

        // 1. Live V18 TEXT columns accept 65,535 UTF-8 bytes and reject 65,536 UTF-8 bytes under strict SQL mode.
        try (var v18 = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(v18.source());
            var jdbc = new ManagedSchemaJdbcTemplate(v18.source());
            seedSessionAndTurn(jdbc, "s-bound", "t-bound", null, exact65535, null, exact65535);
            assertThat(jdbc.queryForObject(
                    "SELECT OCTET_LENGTH(shell_environment_json) FROM ma_session WHERE session_id = 's-bound'",
                    Integer.class)).isEqualTo(65_535);
            assertThat(jdbc.queryForObject(
                    "SELECT OCTET_LENGTH(shell_environment_json) FROM ma_turn WHERE turn_id = 't-bound'",
                    Integer.class)).isEqualTo(65_535);

            try (var connection = v18.source().getConnection();
                    var update = connection.prepareStatement(
                            "UPDATE ma_turn SET shell_environment_json = ? WHERE turn_id = 't-bound'")) {
                update.setString(1, exact65536);
                assertThatThrownBy(update::executeUpdate)
                        .isInstanceOf(SQLException.class)
                        .extracting(error -> ((SQLException) error).getErrorCode())
                        .isEqualTo(1406);
            }
            // Existing 65,535-byte value remains untouched (no truncation).
            assertThat(jdbc.queryForObject(
                    "SELECT shell_environment_json FROM ma_turn WHERE turn_id = 't-bound'", String.class))
                    .isEqualTo(exact65535);
        }

        // 2. V17 -> V18 upgrade with a 65,536-byte row in ma_turn aborts BEFORE modifying ma_session or ma_turn.
        try (var blocked = new IsolatedManagedSchemaMySqlTestDatabase()) {
            migrateToV17(blocked.source());
            var jdbc = new ManagedSchemaJdbcTemplate(blocked.source());
            seedSessionAndTurn(jdbc, "s-block", "t-block", null, exact65535, null, exact65536);

            var flyway = Flyway.configure().dataSource(blocked.source())
                    .locations(ManagedSchema.FLYWAY_LOCATION).load();
            assertThatThrownBy(() -> new ManagedSchemaConfiguration().freshManagedSchema(blocked.source())
                    .migrate(flyway))
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessage("Managed schema narrowing preflight failed")
                    .rootCause()
                    .hasMessageContaining("ma_turn.shell_environment_json")
                    .hasMessageContaining("limit=65535")
                    .hasMessageContaining("max_bytes=65536")
                    .hasMessageContaining("oversized_rows=1")
                    .hasMessageNotContaining(CANARY);

            // Neither ma_session nor ma_turn was altered, and no failed V18 history row was recorded.
            for (String[] pair : new String[][] {
                    {"ma_session", "permission_rules_json"},
                    {"ma_session", "shell_environment_json"},
                    {"ma_turn", "permission_rules_json"},
                    {"ma_turn", "shell_environment_json"}
            }) {
                assertThat(columnDataType(jdbc, pair[0], pair[1]))
                        .as(pair[0] + "." + pair[1])
                        .isEqualTo("longtext");
            }
            assertThat(jdbc.queryForList(
                    "SELECT version FROM flyway_schema_history WHERE version IS NOT NULL ORDER BY installed_rank",
                    String.class)).doesNotContain("18", "19");
            assertThat(jdbc.queryForObject(
                    "SELECT COUNT(*) FROM flyway_schema_history WHERE success = 0", Integer.class))
                    .isZero();
            assertThat(jdbc.queryForObject(
                    "SELECT shell_environment_json FROM ma_turn WHERE turn_id = 't-block'", String.class))
                    .isEqualTo(exact65536);
        }
    }

    @Test
    void v17OlderDistributionRefusesV18MySqlCatalog(@TempDir Path tempDir) throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var source = database.source();
            var v18Flyway = Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION).load();
            new ManagedSchemaConfiguration().freshManagedSchema(source).migrate(v18Flyway);
            assertThat(ManagedSchema.schemaVersion(source)).isEqualTo(19);

            List<ManagedSchema.MigrationScript> v17Chain = v17Scripts();
            Path v17Dir = Files.createDirectories(tempDir.resolve("v17-mysql"));
            for (ManagedSchema.MigrationScript script : v17Chain) {
                Files.writeString(v17Dir.resolve(script.fileName()), script.sql(), StandardCharsets.UTF_8);
            }
            var v17Flyway = Flyway.configure()
                    .dataSource(source)
                    .locations("filesystem:" + v17Dir.toAbsolutePath())
                    .load();

            assertThatThrownBy(() -> new ManagedSchemaConfiguration()
                    .migrationStrategy(source, v17Chain, ManagedSchema.canonicalTargetTables(v17Chain))
                    .migrate(v17Flyway))
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessageContaining("Database schema version 18 is newer than or unsupported");
            assertThatThrownBy(() -> ManagedSchema.validate(
                    source, v17Chain, ManagedSchema.canonicalTargetTables(v17Chain)))
                    .isInstanceOf(IllegalStateException.class)
                    .rootCause()
                    .hasMessageContaining("Database schema version 18 is newer than or unsupported");
        }
    }

    private static void assertNarrowedColumnsAreText(ManagedSchemaJdbcTemplate jdbc) {
        for (String[] pair : new String[][] {
                {"ma_session", "permission_rules_json"},
                {"ma_session", "shell_environment_json"},
                {"ma_turn", "permission_rules_json"},
                {"ma_turn", "shell_environment_json"}
        }) {
            var meta = jdbc.queryForObject(
                    "SELECT DATA_TYPE, CHARACTER_OCTET_LENGTH, IS_NULLABLE FROM information_schema.columns"
                            + " WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?",
                    (row, index) -> Map.of(
                            "dataType", String.valueOf(row.getString(1)),
                            "octetLength", row.getLong(2),
                            "isNullable", String.valueOf(row.getString(3))),
                    pair[0], pair[1]);
            assertThat(meta).isNotNull();
            assertThat(meta.get("dataType")).as(pair[0] + "." + pair[1]).isEqualTo("text");
            assertThat(meta.get("octetLength")).as(pair[0] + "." + pair[1]).isEqualTo(65_535L);
            assertThat(meta.get("isNullable")).as(pair[0] + "." + pair[1]).isEqualTo("YES");
        }
    }

    private static String columnDataType(ManagedSchemaJdbcTemplate jdbc, String table, String column) {
        return jdbc.queryForObject(
                "SELECT DATA_TYPE FROM information_schema.columns"
                        + " WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?",
                String.class, table, column);
    }

    private static void migrateToV17(DataSource source) {
        List<ManagedSchema.MigrationScript> v17Chain = v17Scripts();
        var flyway = Flyway.configure()
                .dataSource(source)
                .locations(ManagedSchema.FLYWAY_LOCATION)
                .target("17")
                .load();
        new ManagedSchemaConfiguration()
                .migrationStrategy(source, v17Chain, ManagedSchema.canonicalTargetTables(v17Chain))
                .migrate(flyway);
    }

    private static List<ManagedSchema.MigrationScript> v17Scripts() {
        return ManagedSchema.migrations().stream()
                .filter(script -> ManagedSchema.compareVersionStrings(script.normalizedVersion(), "17") <= 0)
                .toList();
    }

    private static void seedSessionAndTurn(
            ManagedSchemaJdbcTemplate jdbc,
            String sessionId,
            String turnId,
            String sessionRules,
            String sessionEnv,
            String turnRules,
            String turnEnv) {
        jdbc.update(
                "INSERT INTO ma_session (tenant_id, session_id, agent_id, selected_approval_mode,"
                        + " approval_revision, permission_rules_json, shell_environment_json,"
                        + " shell_environment_revision, gmt_create, gmt_modified)"
                        + " VALUES ('tenant', ?, 'qwen-code', ?, ?, ?, ?, ?, 1, 1)",
                sessionId,
                sessionRules == null ? null : "auto",
                sessionRules == null ? 0L : 1L,
                sessionRules,
                sessionEnv,
                sessionEnv == null ? 0L : 1L);
        jdbc.update(
                "INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json,"
                        + " payload_digest, status, approval_mode, approval_revision,"
                        + " permission_rules_json, shell_environment_json, gmt_create, gmt_modified)"
                        + " VALUES ('tenant', ?, ?, ?, '[]', ?, 'COMPLETED', ?, ?, ?, ?, 1, 1)",
                sessionId,
                turnId,
                "prompt-" + turnId,
                "sha256:" + "a".repeat(64),
                turnRules == null ? null : "auto",
                turnRules == null ? null : 1L,
                turnRules,
                turnEnv);
    }
}
