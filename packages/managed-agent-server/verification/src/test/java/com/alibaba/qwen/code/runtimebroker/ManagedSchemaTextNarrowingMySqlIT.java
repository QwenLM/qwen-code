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
 * Real MySQL 8.4 verification for V18/V19 Group A TEXT narrowing and V20 MEDIUMTEXT narrowing,
 * exact storage-type checks, generated-column and CHECK-constraint preservation, 65,535/65,536
 * and 16,777,215/16,777,216 UTF-8 byte boundaries, pre-migration OCTET_LENGTH aborts, and
 * older-binary refusal.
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
    private static final String[][] ALL_BATCH3_MEDIUMTEXT_COLUMNS = {
            {"ma_session", "external_package_child_proof_json", "YES"},
            {"ma_message", "parts_json", "NO"},
            {"ma_message", "attributes_json", "NO"},
            {"ma_public_event", "text", "YES"},
            {"ma_runtime_binding", "resource_handle_json", "YES"},
            {"ma_runtime_binding", "loss_evidence_json", "YES"},
            {"ma_runtime_binding", "stop_evidence_json", "YES"},
            {"ma_runtime_binding", "drain_receipt_json", "YES"},
            {"ma_side_query", "answer_text", "YES"},
            {"ma_operation_work", "payload_json", "NO"}
    };

    @Test
    void freshInstallAndV17UpgradeProduceExactTextAndMediumtextColumnsAndPreserveBoundedPayloads() {
        String rulesJson = "{\"allow\":[\"Bash(echo \\\"中文😀\\\")\"],\"ask\":[],\"deny\":[]}";
        String sessionEnv = "{\"PROJECT_ID\":\"alpha\\\\\\\"日本語😀\"}";
        String turnEnv = "{\"PROJECT_ID\":\"alpha\\\\\\\"日本語😀\",\"RESOURCE_GROUP_ID\":null}";

        try (var fresh = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var flyway = Flyway.configure().dataSource(fresh.source()).locations(ManagedSchema.FLYWAY_LOCATION).load();
            new ManagedSchemaConfiguration().freshManagedSchema(fresh.source()).migrate(flyway);
            ManagedSchema.validate(fresh.source());
            assertThat(ManagedSchema.schemaVersion(fresh.source())).isEqualTo(33);
            var freshJdbc = new ManagedSchemaJdbcTemplate(fresh.source());
            assertAllGroupAColumnsAreText(freshJdbc);
            assertAllBatch3ColumnsAreMediumtext(freshJdbc);
        }

        try (var upgraded = new IsolatedManagedSchemaMySqlTestDatabase()) {
            migrateTo(upgraded.source(), "17");
            var jdbc = new ManagedSchemaJdbcTemplate(upgraded.source());
            seedSessionAndTurn(jdbc, "s-v17", "t-v17", rulesJson, sessionEnv, rulesJson, turnEnv);

            var flyway = Flyway.configure().dataSource(upgraded.source())
                    .locations(ManagedSchema.FLYWAY_LOCATION).load();
            new ManagedSchemaConfiguration().freshManagedSchema(upgraded.source()).migrate(flyway);

            ManagedSchema.validate(upgraded.source());
            assertThat(ManagedSchema.schemaVersion(upgraded.source())).isEqualTo(33);
            assertAllGroupAColumnsAreText(jdbc);
            assertAllBatch3ColumnsAreMediumtext(jdbc);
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
    void upgradesV18ToV20PreservingGeneratedColumnsCheckConstraintsAndBatch2Bounds() throws Exception {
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
            assertThat(ManagedSchema.schemaVersion(upgraded.source())).isEqualTo(33);
            assertAllGroupAColumnsAreText(jdbc);
            assertAllBatch3ColumnsAreMediumtext(jdbc);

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
                    String.class)).doesNotContain("19", "20", "21", "22", "23", "24", "25", "26", "27", "28", "29", "30", "31", "32", "33");
            assertThat(jdbc.queryForObject(
                    "SELECT COUNT(*) FROM flyway_schema_history WHERE success = 0", Integer.class))
                    .isZero();
            assertThat(jdbc.queryForObject(
                    "SELECT payload_json FROM ma_delivery WHERE delivery_id = 'del-b2'", String.class))
                    .isEqualTo(exact65536);
        }
    }

    @Test
    void upgradesV19ToV20Preserving65536ByteContractsAndEnforcing16777215ByteBoundary() throws Exception {
        String exact65536Ascii = "p".repeat(65_536);
        String exact65536Emoji = "😀".repeat(16_384);
        String large100k = "a".repeat(100_000);
        assertThat(exact65536Emoji.getBytes(StandardCharsets.UTF_8).length).isEqualTo(65_536);

        try (var upgraded = new IsolatedManagedSchemaMySqlTestDatabase()) {
            migrateTo(upgraded.source(), "19");
            var jdbc = new ManagedSchemaJdbcTemplate(upgraded.source());
            seedBatch3Rows(jdbc, exact65536Ascii, exact65536Emoji, large100k);
            seedOperationWorkSql(jdbc, "CONCAT(REPEAT('😀', 4194303), 'abc')");
            assertThat(jdbc.queryForObject(
                    "SELECT OCTET_LENGTH(payload_json) FROM ma_operation_work WHERE work_kind = 'RESOURCE'",
                    Long.class)).isEqualTo(16_777_215L);

            var flyway = Flyway.configure().dataSource(upgraded.source())
                    .locations(ManagedSchema.FLYWAY_LOCATION).load();
            new ManagedSchemaConfiguration().freshManagedSchema(upgraded.source()).migrate(flyway);

            ManagedSchema.validate(upgraded.source());
            assertThat(ManagedSchema.schemaVersion(upgraded.source())).isEqualTo(33);
            assertAllGroupAColumnsAreText(jdbc);
            assertAllBatch3ColumnsAreMediumtext(jdbc);
            assertThat(jdbc.queryForObject(
                    "SELECT external_package_child_proof_json FROM ma_session WHERE session_id = 's-child-b3'",
                    String.class)).isEqualTo(exact65536Ascii);
            assertThat(jdbc.queryForObject(
                    "SELECT parts_json FROM ma_message WHERE item_id = 'item-b3'", String.class))
                    .isEqualTo(exact65536Ascii);
            assertThat(jdbc.queryForObject(
                    "SELECT text FROM ma_public_event WHERE event_id = 'evt-b3'", String.class))
                    .isEqualTo(exact65536Emoji);
            assertThat(jdbc.queryForObject(
                    "SELECT OCTET_LENGTH(payload_json) FROM ma_operation_work WHERE work_kind = 'RESOURCE'",
                    Long.class)).isEqualTo(16_777_215L);

            // Strict SQL mode rejects 16,777,216 UTF-8 bytes on a V20 MEDIUMTEXT column with MySQL error 1406.
            try (var connection = upgraded.source().getConnection();
                    var update = connection.prepareStatement(
                            "UPDATE ma_operation_work SET payload_json = CONCAT(?, REPEAT('😀', 4194296))"
                                    + " WHERE work_kind = 'RESOURCE'")) {
                update.setString(1, CANARY);
                assertThatThrownBy(update::executeUpdate)
                        .isInstanceOf(SQLException.class)
                        .extracting(error -> ((SQLException) error).getErrorCode())
                        .isEqualTo(1406);
            }
            assertThat(jdbc.queryForObject(
                    "SELECT OCTET_LENGTH(payload_json) FROM ma_operation_work WHERE work_kind = 'RESOURCE'",
                    Long.class)).isEqualTo(16_777_215L);
        }
    }

    @Test
    void abortsV19ToV20UpgradeOn16777216ByteRowBeforeAnyAlter() {
        try (var blocked = new IsolatedManagedSchemaMySqlTestDatabase()) {
            migrateTo(blocked.source(), "19");
            var jdbc = new ManagedSchemaJdbcTemplate(blocked.source());
            // Violate the final statement's table (ma_operation_work.payload_json) to prove zero earlier ALTERs run.
            seedOperationWorkSql(jdbc, "CONCAT(?, REPEAT('😀', 4194296))", CANARY);
            assertThat(jdbc.queryForObject(
                    "SELECT OCTET_LENGTH(payload_json) FROM ma_operation_work WHERE work_kind = 'RESOURCE'",
                    Long.class)).isEqualTo(16_777_216L);

            var flyway = Flyway.configure().dataSource(blocked.source())
                    .locations(ManagedSchema.FLYWAY_LOCATION).load();
            assertThatThrownBy(() -> new ManagedSchemaConfiguration().freshManagedSchema(blocked.source())
                    .migrate(flyway))
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessage("Managed schema narrowing preflight failed")
                    .rootCause()
                    .hasMessageContaining("ma_operation_work.payload_json")
                    .hasMessageContaining("LONGTEXT->MEDIUMTEXT")
                    .hasMessageContaining("limit=16777215")
                    .hasMessageContaining("max_bytes=16777216")
                    .hasMessageContaining("oversized_rows=1")
                    .hasMessageNotContaining(CANARY);

            for (String[] pair : new String[][] {
                    {"ma_session", "external_package_child_proof_json"},
                    {"ma_message", "parts_json"},
                    {"ma_runtime_binding", "resource_handle_json"},
                    {"ma_operation_work", "payload_json"}
            }) {
                assertThat(columnDataType(jdbc, pair[0], pair[1]))
                        .as(pair[0] + "." + pair[1])
                        .isEqualTo("longtext");
            }
            assertThat(jdbc.queryForList(
                    "SELECT version FROM flyway_schema_history WHERE version IS NOT NULL ORDER BY installed_rank",
                    String.class)).doesNotContain("20", "21", "22", "23", "24", "25", "26", "27", "28", "29", "30", "31", "32", "33");
            assertThat(jdbc.queryForObject(
                    "SELECT COUNT(*) FROM flyway_schema_history WHERE success = 0", Integer.class))
                    .isZero();
            assertThat(jdbc.queryForObject(
                    "SELECT OCTET_LENGTH(payload_json) FROM ma_operation_work WHERE work_kind = 'RESOURCE'",
                    Long.class)).isEqualTo(16_777_216L);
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

                // A Batch 3 MEDIUMTEXT column widened back to LONGTEXT or narrowed to TEXT must fail validation.
                for (String wrongType : List.of("LONGTEXT", "TEXT")) {
                    statement.execute("ALTER TABLE ma_side_query MODIFY COLUMN answer_text " + wrongType + " NULL");
                    try {
                        assertThatThrownBy(() -> ManagedSchema.validate(source))
                                .as("validate with ma_side_query.answer_text=" + wrongType)
                                .isInstanceOf(IllegalStateException.class)
                                .rootCause()
                                .hasMessageContaining("ma_side_query.answer_text");
                    } finally {
                        statement.execute("ALTER TABLE ma_side_query MODIFY COLUMN answer_text MEDIUMTEXT NULL");
                    }
                    ManagedSchema.validate(source);
                }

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
                    String.class)).doesNotContain("18", "19", "20", "21", "22", "23", "24", "25", "26", "27", "28", "29", "30", "31", "32", "33");
            assertThat(jdbc.queryForObject(
                    "SELECT COUNT(*) FROM flyway_schema_history WHERE success = 0", Integer.class))
                    .isZero();
            assertThat(jdbc.queryForObject(
                    "SELECT shell_environment_json FROM ma_turn WHERE turn_id = 't-block'", String.class))
                    .isEqualTo(exact65536);
        }
    }

    @Test
    void olderDistributionsRefuseLatestMySqlCatalog(@TempDir Path tempDir) throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var source = database.source();
            migrateTo(source, "26");
            var flyway = Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION).load();
            new ManagedSchemaConfiguration().freshManagedSchema(source).migrate(flyway);
            assertThat(ManagedSchema.schemaVersion(source)).isEqualTo(33);
            var jdbc = new ManagedSchemaJdbcTemplate(source);
            assertThat(jdbc.queryForList("SELECT generation FROM ma_clone_gate WHERE domain_id=1"
                    + " AND approved_digest IS NULL", Long.class)).containsExactly(0L);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_clone_claim", Long.class)).isZero();
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_actor_workspace_order", Long.class)).isZero();
            // V31 and V33 are marked compatible, so V30 and V31 distributions validate this catalog
            // instead of refusing it and report the applied history, which ends at V33.
            var v30Chain = scriptsUpTo("30");
            assertThat(ManagedSchema.schemaVersion(source, v30Chain,
                    ManagedSchema.canonicalTargetTables(v30Chain))).isEqualTo(33);
            var v31Chain = scriptsUpTo("31");
            assertThat(ManagedSchema.schemaVersion(source, v31Chain,
                    ManagedSchema.canonicalTargetTables(v31Chain))).isEqualTo(33);

            for (String[] pair : new String[][] {
                    {"17", "18"}, {"18", "19"}, {"19", "20"}, {"21", "22"},
                    {"22", "23"}, {"23", "25"}, {"25", "26"}, {"26", "27"}, {"27", "28"}, {"28", "29"}, {"29", "30"}}) {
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
        assertColumnsMatchType(jdbc, ALL_GROUP_A_TEXT_COLUMNS, "text", 65_535L);
    }

    private static void assertAllBatch3ColumnsAreMediumtext(ManagedSchemaJdbcTemplate jdbc) {
        assertColumnsMatchType(jdbc, ALL_BATCH3_MEDIUMTEXT_COLUMNS, "mediumtext", 16_777_215L);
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

    private static void seedBatch3Rows(
            ManagedSchemaJdbcTemplate jdbc,
            String exact65536Ascii,
            String exact65536Emoji,
            String large100k) {
        jdbc.update(
                "INSERT INTO ma_session (tenant_id, session_id, agent_id, parent_session_id, child_depth,"
                        + " external_package_child_proof_json, gmt_create, gmt_modified)"
                        + " VALUES ('tenant', 's-child-b3', 'qwen-code', 's-parent', 1, ?, 1, 1)",
                exact65536Ascii);
        jdbc.update(
                "INSERT INTO ma_message (tenant_id, session_id, item_id, turn_id, item_type, item_status,"
                        + " attributes_json, first_sequence, last_sequence, gmt_create, gmt_modified, parts_json)"
                        + " VALUES ('tenant', 's-child-b3', 'item-b3', 't-b3', 'message', 'completed',"
                        + " ?, 1, 1, 1, 1, ?)",
                large100k,
                exact65536Ascii);
        jdbc.update(
                "INSERT INTO ma_public_event (tenant_id, session_id, sequence_id, event_id, event_type,"
                        + " stream_kind, stream_id, text, gmt_create)"
                        + " VALUES ('tenant', 's-child-b3', 1, 'evt-b3', 'task.output', 'TASK', 'stream-1', ?, 1)",
                exact65536Emoji);
        jdbc.update(
                "INSERT INTO ma_side_query (query_id, tenant_id, session_id, actor_id, actor_scope_ref,"
                        + " kind, trigger_kind, state, source_json, private_history_json, model_config_digest,"
                        + " processing_version, answer_text, read_deadline_at, deadline_at, gmt_create, gmt_modified)"
                        + " VALUES ('sq-b3', 'tenant', 's-child-b3', 'actor-1', ?, 'btw', 'manual', 'completed',"
                        + " '{}', '[]', ?, 'v1', ?, 10, 20, 1, 1)",
                "scope-b3".getBytes(StandardCharsets.UTF_8),
                "sha256:" + "a".repeat(64),
                large100k);
        jdbc.update(
                "INSERT INTO ma_operation_work (operation_ref, work_kind, target_id, tenant_id, state,"
                        + " payload_json, gmt_create, gmt_modified)"
                        + " VALUES (?, 'SESSION', ?, 'tenant', 'PENDING', ?, 1, 1)",
                "op-b3".getBytes(StandardCharsets.UTF_8),
                "target-b3".getBytes(StandardCharsets.UTF_8),
                large100k);
    }

    private static void seedOperationWorkSql(
            ManagedSchemaJdbcTemplate jdbc, String payloadExpression, Object... args) {
        Object[] params = new Object[args.length + 2];
        params[0] = "op-bound".getBytes(StandardCharsets.UTF_8);
        params[1] = "target-bound".getBytes(StandardCharsets.UTF_8);
        System.arraycopy(args, 0, params, 2, args.length);
        jdbc.update(
                "INSERT INTO ma_operation_work (operation_ref, work_kind, target_id, tenant_id, state,"
                        + " payload_json, gmt_create, gmt_modified)"
                        + " VALUES (?, 'RESOURCE', ?, 'tenant', 'PENDING', " + payloadExpression + ", 1, 1)",
                params);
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
