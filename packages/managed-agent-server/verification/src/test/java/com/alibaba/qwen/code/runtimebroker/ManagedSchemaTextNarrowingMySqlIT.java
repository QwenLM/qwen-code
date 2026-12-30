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
 * Real MySQL 8.4 verification for V18 and V19 Group A TEXT column narrowing, exact storage-type
 * checks, generated-column and CHECK-constraint preservation, 65,535/65,536 UTF-8 byte boundaries,
 * pre-migration OCTET_LENGTH aborts, and older-binary refusal.
 */
class ManagedSchemaTextNarrowingMySqlIT {
    private static final String CANARY = "SECRET_MYSQL_PAYLOAD_DO_NOT_LOG!";
    private static final String[][] ALL_GROUP_A_TEXT_COLUMNS = {
            {"ma_session", "permission_rules_json", "YES"},
            {"ma_session", "shell_environment_json", "YES"},
            {"ma_session", "model_config_ciphertext", "YES"},
            {"ma_turn", "permission_rules_json", "YES"},
            {"ma_turn", "shell_environment_json", "YES"},
            {"ma_session_deliverable", "metadata_json", "YES"},
            {"ma_session_journal_tx", "operation", "NO"},
            {"ma_pr_watch_binding", "events_json", "NO"},
            {"ma_ops_audit_log", "result_json", "NO"},
            {"ma_side_query", "source_json", "NO"},
            {"ma_operation", "verification_request_json", "YES"},
            {"ma_extension_package", "manifest_json", "NO"},
            {"ma_extension_package", "source_json", "YES"},
            {"ma_extension_package", "standalone_skill_json", "YES"},
            {"ma_extension_source_import", "request_json", "NO"},
            {"ma_extension_settings", "encrypted_values", "NO"},
            {"ma_extension_settings", "configured_keys_json", "NO"},
            {"ma_runtime_binding", "provision_seed_ciphertext", "YES"},
            {"ma_runtime_binding", "runtime_credential_ciphertext", "YES"},
            {"ma_channel_segment", "provider_receipt_json", "YES"},
            {"ma_delivery", "provider_receipt_json", "YES"},
            {"ma_delivery", "payload_json", "NO"}
    };

    @Test
    void freshInstallAndV17UpgradeProduceExactTextColumnsAndPreserveBoundedPayloads() {
        String rulesJson = "{\"allow\":[\"Bash(echo \\\"中文😀\\\")\"],\"ask\":[],\"deny\":[]}";
        String sessionEnv = "{\"PROJECT_ID\":\"alpha\\\\\\\"日本語😀\"}";
        String turnEnv = "{\"PROJECT_ID\":\"alpha\\\\\\\"日本語😀\",\"RESOURCE_GROUP_ID\":null}";

        try (var fresh = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var flyway = Flyway.configure().dataSource(fresh.source()).locations(ManagedSchema.FLYWAY_LOCATION).load();
            new ManagedSchemaConfiguration().freshManagedSchema(fresh.source()).migrate(flyway);
            ManagedSchema.validate(fresh.source());
            assertThat(ManagedSchema.schemaVersion(fresh.source())).isEqualTo(20);
            assertAllGroupAColumnsAreText(new ManagedSchemaJdbcTemplate(fresh.source()));
        }

        try (var upgraded = new IsolatedManagedSchemaMySqlTestDatabase()) {
            migrateTo(upgraded.source(), "17");
            var jdbc = new ManagedSchemaJdbcTemplate(upgraded.source());
            seedSessionAndTurn(jdbc, "s-v17", "t-v17", rulesJson, sessionEnv, rulesJson, turnEnv);

            var flyway = Flyway.configure().dataSource(upgraded.source())
                    .locations(ManagedSchema.FLYWAY_LOCATION).load();
            new ManagedSchemaConfiguration().freshManagedSchema(upgraded.source()).migrate(flyway);

            ManagedSchema.validate(upgraded.source());
            assertThat(ManagedSchema.schemaVersion(upgraded.source())).isEqualTo(20);
            assertAllGroupAColumnsAreText(jdbc);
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
    void upgradesV18ToV19PreservingGeneratedColumnsCheckConstraintsAndBatch2Bounds() throws Exception {
        String exact65535 = "😀".repeat(16_383) + "abc";
        String exact65536 = CANARY + "😀".repeat(16_376);
        assertThat(exact65535.getBytes(StandardCharsets.UTF_8).length).isEqualTo(65_535);
        assertThat(exact65536.getBytes(StandardCharsets.UTF_8).length).isEqualTo(65_536);

        try (var upgraded = new IsolatedManagedSchemaMySqlTestDatabase()) {
            migrateTo(upgraded.source(), "18");
            var jdbc = new ManagedSchemaJdbcTemplate(upgraded.source());
            seedBatch2Rows(jdbc, "s-v18", "installActivation", exact65535, "cred-v18", "enc-v18", exact65535);

            var flyway = Flyway.configure().dataSource(upgraded.source())
                    .locations(ManagedSchema.FLYWAY_LOCATION).load();
            new ManagedSchemaConfiguration().freshManagedSchema(upgraded.source()).migrate(flyway);

            ManagedSchema.validate(upgraded.source());
            assertThat(ManagedSchema.schemaVersion(upgraded.source())).isEqualTo(20);
            assertAllGroupAColumnsAreText(jdbc);

            assertThat(jdbc.queryForObject(
                    "SELECT operation FROM ma_session_journal_tx WHERE transaction_id = 'tx-b2'", String.class))
                    .isEqualTo("installActivation");
            assertThat(jdbc.queryForObject(
                    "SELECT is_activation_record FROM ma_session_journal_tx WHERE transaction_id = 'tx-b2'",
                    Integer.class)).isEqualTo(1);
            assertThat(jdbc.queryForMap(
                    "SELECT provision_seed_ciphertext, runtime_credential_ciphertext"
                            + " FROM ma_runtime_binding WHERE binding_id = 'b-b2'"))
                    .containsEntry("provision_seed_ciphertext", exact65535)
                    .containsEntry("runtime_credential_ciphertext", "cred-v18");
            assertThat(jdbc.queryForObject(
                    "SELECT is_provision_seeded FROM ma_runtime_binding WHERE binding_id = 'b-b2'",
                    Integer.class)).isEqualTo(1);
            assertThat(jdbc.queryForObject(
                    "SELECT OCTET_LENGTH(payload_json) FROM ma_delivery WHERE delivery_id = 'del-b2'",
                    Integer.class)).isEqualTo(65_535);

            // Generated columns keep evaluating on new post-upgrade rows and strict SQL mode rejects 65,536 B writes.
            seedJournalTx(jdbc, "s-v18", 2L, "tx-b2-other", "appendEvents");
            assertThat(jdbc.queryForObject(
                    "SELECT is_activation_record FROM ma_session_journal_tx WHERE transaction_id = 'tx-b2-other'",
                    Integer.class)).isZero();
            seedRuntimeBinding(jdbc, "b-b2-null", 2L, null, null);
            assertThat(jdbc.queryForObject(
                    "SELECT is_provision_seeded FROM ma_runtime_binding WHERE binding_id = 'b-b2-null'",
                    Integer.class)).isZero();

            try (var connection = upgraded.source().getConnection();
                    var update = connection.prepareStatement(
                            "UPDATE ma_delivery SET payload_json = ? WHERE delivery_id = 'del-b2'")) {
                update.setString(1, exact65536);
                assertThatThrownBy(update::executeUpdate)
                        .isInstanceOf(SQLException.class)
                        .extracting(error -> ((SQLException) error).getErrorCode())
                        .isEqualTo(1406);
            }
            assertThat(jdbc.queryForObject(
                    "SELECT payload_json FROM ma_delivery WHERE delivery_id = 'del-b2'", String.class))
                    .isEqualTo(exact65535);
        }
    }

    @Test
    void abortsV18ToV19UpgradeOn65536ByteBatch2RowBeforeAnyAlter() {
        String exact65536 = CANARY + "😀".repeat(16_376);
        assertThat(exact65536.getBytes(StandardCharsets.UTF_8).length).isEqualTo(65_536);

        try (var blocked = new IsolatedManagedSchemaMySqlTestDatabase()) {
            migrateTo(blocked.source(), "18");
            var jdbc = new ManagedSchemaJdbcTemplate(blocked.source());
            // Violate the final statement's table (ma_delivery.payload_json) to prove zero earlier ALTERs execute.
            seedBatch2Rows(jdbc, "s-block-b2", "installActivation", "seed-ok", "cred-ok", "enc-ok", exact65536);

            var flyway = Flyway.configure().dataSource(blocked.source())
                    .locations(ManagedSchema.FLYWAY_LOCATION).load();
            assertThatThrownBy(() -> new ManagedSchemaConfiguration().freshManagedSchema(blocked.source())
                    .migrate(flyway))
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessage("Managed schema narrowing preflight failed")
                    .rootCause()
                    .hasMessageContaining("ma_delivery.payload_json")
                    .hasMessageContaining("limit=65535")
                    .hasMessageContaining("max_bytes=65536")
                    .hasMessageContaining("oversized_rows=1")
                    .hasMessageNotContaining(CANARY);

            for (String[] pair : new String[][] {
                    {"ma_session", "model_config_ciphertext"},
                    {"ma_session_journal_tx", "operation"},
                    {"ma_runtime_binding", "provision_seed_ciphertext"},
                    {"ma_delivery", "payload_json"}
            }) {
                assertThat(columnDataType(jdbc, pair[0], pair[1]))
                        .as(pair[0] + "." + pair[1])
                        .isEqualTo("longtext");
            }
            assertThat(jdbc.queryForList(
                    "SELECT version FROM flyway_schema_history WHERE version IS NOT NULL ORDER BY installed_rank",
                    String.class)).doesNotContain("19", "20");
            assertThat(jdbc.queryForObject(
                    "SELECT COUNT(*) FROM flyway_schema_history WHERE success = 0", Integer.class))
                    .isZero();
            assertThat(jdbc.queryForObject(
                    "SELECT payload_json FROM ma_delivery WHERE delivery_id = 'del-b2'", String.class))
                    .isEqualTo(exact65536);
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

                // A Batch 2 TEXT column widened back to LONGTEXT must fail validation.
                statement.execute(
                        "ALTER TABLE ma_runtime_binding MODIFY COLUMN runtime_credential_ciphertext LONGTEXT NULL");
                try {
                    assertThatThrownBy(() -> ManagedSchema.validate(source))
                            .isInstanceOf(IllegalStateException.class)
                            .rootCause()
                            .hasMessageContaining("ma_runtime_binding.runtime_credential_ciphertext");
                } finally {
                    statement.execute(
                            "ALTER TABLE ma_runtime_binding MODIFY COLUMN runtime_credential_ciphertext TEXT NULL");
                }
                ManagedSchema.validate(source);

                // A retained LONGTEXT column downgraded to TEXT must also fail validation.
                statement.execute("ALTER TABLE ma_operation MODIFY COLUMN request_json TEXT NOT NULL");
                try {
                    assertThatThrownBy(() -> ManagedSchema.validate(source))
                            .isInstanceOf(IllegalStateException.class)
                            .rootCause()
                            .hasMessageContaining("ma_operation.request_json");
                } finally {
                    statement.execute("ALTER TABLE ma_operation MODIFY COLUMN request_json LONGTEXT NOT NULL");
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

        // 2. V17 -> V19 upgrade with a 65,536-byte row in ma_turn aborts BEFORE modifying ma_session or ma_turn.
        try (var blocked = new IsolatedManagedSchemaMySqlTestDatabase()) {
            migrateTo(blocked.source(), "17");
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

            // Neither ma_session nor ma_turn was altered, and no failed V18/V19 history row was recorded.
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
                    String.class)).doesNotContain("18", "19", "20");
            assertThat(jdbc.queryForObject(
                    "SELECT COUNT(*) FROM flyway_schema_history WHERE success = 0", Integer.class))
                    .isZero();
            assertThat(jdbc.queryForObject(
                    "SELECT shell_environment_json FROM ma_turn WHERE turn_id = 't-block'", String.class))
                    .isEqualTo(exact65536);
        }
    }

    @Test
    void olderV17AndV18DistributionsRefuseV19MySqlCatalog(@TempDir Path tempDir) throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var source = database.source();
            var v19Flyway = Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION).load();
            new ManagedSchemaConfiguration().freshManagedSchema(source).migrate(v19Flyway);
            assertThat(ManagedSchema.schemaVersion(source)).isEqualTo(20);

            for (String[] pair : new String[][] {{"17", "18"}, {"18", "19"}}) {
                String olderVersion = pair[0];
                String firstUnsupported = pair[1];
                List<ManagedSchema.MigrationScript> olderChain = scriptsUpTo(olderVersion);
                Path olderDir = Files.createDirectories(tempDir.resolve("v" + olderVersion + "-mysql"));
                for (ManagedSchema.MigrationScript script : olderChain) {
                    Files.writeString(olderDir.resolve(script.fileName()), script.sql(), StandardCharsets.UTF_8);
                }
                var olderFlyway = Flyway.configure()
                        .dataSource(source)
                        .locations("filesystem:" + olderDir.toAbsolutePath())
                        .load();

                assertThatThrownBy(() -> new ManagedSchemaConfiguration()
                        .migrationStrategy(source, olderChain, ManagedSchema.canonicalTargetTables(olderChain))
                        .migrate(olderFlyway))
                        .isInstanceOf(IllegalStateException.class)
                        .hasMessageContaining(
                                "Database schema version " + firstUnsupported + " is newer than or unsupported");
                assertThatThrownBy(() -> ManagedSchema.validate(
                        source, olderChain, ManagedSchema.canonicalTargetTables(olderChain)))
                        .isInstanceOf(IllegalStateException.class)
                        .rootCause()
                        .hasMessageContaining(
                                "Database schema version " + firstUnsupported + " is newer than or unsupported");
            }
        }
    }

    private static void assertAllGroupAColumnsAreText(ManagedSchemaJdbcTemplate jdbc) {
        for (String[] expected : ALL_GROUP_A_TEXT_COLUMNS) {
            var meta = jdbc.queryForObject(
                    "SELECT DATA_TYPE, CHARACTER_OCTET_LENGTH, IS_NULLABLE FROM information_schema.columns"
                            + " WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?",
                    (row, index) -> Map.of(
                            "dataType", String.valueOf(row.getString(1)),
                            "octetLength", row.getLong(2),
                            "isNullable", String.valueOf(row.getString(3))),
                    expected[0], expected[1]);
            assertThat(meta).isNotNull();
            assertThat(meta.get("dataType")).as(expected[0] + "." + expected[1]).isEqualTo("text");
            assertThat(meta.get("octetLength")).as(expected[0] + "." + expected[1]).isEqualTo(65_535L);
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

    private static void seedBatch2Rows(
            ManagedSchemaJdbcTemplate jdbc,
            String sessionId,
            String journalOperation,
            String provisionSeed,
            String runtimeCredential,
            String encryptedSettings,
            String deliveryPayload) {
        jdbc.update(
                "INSERT INTO ma_session (tenant_id, session_id, agent_id, model_config_digest,"
                        + " model_config_key_id, model_config_ciphertext, gmt_create, gmt_modified)"
                        + " VALUES ('tenant', ?, 'qwen-code', ?, 'k1', 'model-cipher-v18', 1, 1)",
                sessionId,
                "sha256:" + "a".repeat(64));
        seedJournalTx(jdbc, sessionId, 1L, "tx-b2", journalOperation);
        seedRuntimeBinding(jdbc, "b-b2", 1L, provisionSeed, runtimeCredential);
        jdbc.update(
                "INSERT INTO ma_extension_settings (tenant_id, workspace_id, extension_id,"
                        + " settings_revision, encryption_key_id, encrypted_values, configured_keys_json, gmt_create)"
                        + " VALUES ('tenant', 'ws-1', 'ext-1', 1, ?, ?, '[\"API_KEY\"]', 1)",
                "k1".getBytes(StandardCharsets.UTF_8),
                encryptedSettings);
        jdbc.update(
                "INSERT INTO ma_delivery (delivery_kind, tenant_id, delivery_id, source_scope_id,"
                        + " provider_receipt_json, payload_json, transport_state, reception_state,"
                        + " consumption_state, gmt_create, gmt_modified)"
                        + " VALUES ('CHANNEL', 'tenant', 'del-b2', 'scope-1', '\"rcpt-1\"', ?,"
                        + " 'PENDING', 'PENDING', 'PENDING', 1, 1)",
                deliveryPayload);
    }

    private static void seedJournalTx(
            ManagedSchemaJdbcTemplate jdbc, String sessionId, long revision, String txId, String operation) {
        jdbc.update(
                "INSERT INTO ma_session_journal_tx (tenant_id, workspace_id, session_id, journal_revision,"
                        + " command_ref, transaction_id, operation, command_id, content_digest,"
                        + " first_sequence, last_sequence, event_count, commit_digest, writer_generation,"
                        + " writer_id, writer_token_hash, activation_epoch, record_encoding, byte_length,"
                        + " record_digest, gmt_create)"
                        + " VALUES ('tenant', 'ws-1', ?, ?, ?, ?, ?, ?, ?, 1, 1, 1, ?, 1, 'writer-1', ?, 1,"
                        + " 'json', 10, ?, 1)",
                sessionId,
                revision,
                ("ref-" + txId).getBytes(StandardCharsets.UTF_8),
                txId,
                operation,
                "cmd-" + txId,
                "a".repeat(64),
                "b".repeat(64),
                "c".repeat(64),
                "d".repeat(64));
    }

    private static void seedRuntimeBinding(
            ManagedSchemaJdbcTemplate jdbc,
            String bindingId,
            long generation,
            String provisionSeed,
            String runtimeCredential) {
        jdbc.update(
                "INSERT INTO ma_runtime_binding (binding_id, request_id, scope_id, tenant_id, workspace_id,"
                        + " workspace_generation, canonical_cwd, capability_digest, isolation_class,"
                        + " provisioner_kind, runtime_generation, binding_state, provision_seed_ciphertext,"
                        + " runtime_credential_ciphertext, attestation_generation, is_drain_requested,"
                        + " operation_generation, observation_generation, record_version, last_active_at)"
                        + " VALUES (?, ?, ?, 'tenant', 'ws-1', ?, '/tmp/ws', ?, 'SESSION', 'local-process',"
                        + " ?, 'PROVISIONING', ?, ?, 1, 0, 1, 0, 1, 1)",
                bindingId,
                ("req-" + bindingId).getBytes(StandardCharsets.UTF_8),
                "scope-1".getBytes(StandardCharsets.UTF_8),
                "gen-1".getBytes(StandardCharsets.UTF_8),
                "cap-1".getBytes(StandardCharsets.UTF_8),
                generation,
                provisionSeed,
                runtimeCredential);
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
