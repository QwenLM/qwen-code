package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.security.ProtectedSecret;
import org.flywaydb.core.Flyway;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.SQLException;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * Verifies V18/V19 TEXT narrowing, V20 MEDIUMTEXT narrowing, and V22 hardened TEXT/MEDIUMTEXT
 * narrowing: upgrades across V17->V22, V18->V22, V19->V22, and V21->V22, generated-column and
 * CHECK-constraint preservation, 65,535/65,536 and 16,777,215/16,777,216 byte preflight
 * boundaries, payload-safe abort messages, older-binary refusal, and ciphertext expansion bounds.
 */
class ManagedSchemaTextNarrowingTest {
    private static final String CANARY = "SECRET_PAYLOAD_CANARY_DO_NOT_LOG";

    @Test
    void upgradesV17ToV20PreservingUtf8EscapedAndNullRemovalPayloads() {
        DataSource source = h2Source();
        migrateTo(source, "17");
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        String rulesJson = "{\"allow\":[\"Bash(echo \\\"中文😀\\\")\"],\"ask\":[],\"deny\":[]}";
        String sessionEnv = "{\"PROJECT_ID\":\"alpha\\\\\\\"日本語😀\"}";
        String turnEnv = "{\"PROJECT_ID\":\"alpha\\\\\\\"日本語😀\",\"RESOURCE_GROUP_ID\":null}";
        seedSessionAndTurn(jdbc, "s-utf8", "t-utf8", rulesJson, sessionEnv, rulesJson, turnEnv);

        var flyway = Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION).load();
        new ManagedSchemaConfiguration().freshManagedSchema(source).migrate(flyway);

        assertThat(ManagedSchema.schemaVersion(source)).isEqualTo(33);
        assertThat(jdbc.queryForMap(
                "SELECT permission_rules_json, shell_environment_json FROM ma_session WHERE session_id = 's-utf8'"))
                .containsEntry("permission_rules_json", rulesJson)
                .containsEntry("shell_environment_json", sessionEnv);
        assertThat(jdbc.queryForMap(
                "SELECT permission_rules_json, shell_environment_json FROM ma_turn WHERE turn_id = 't-utf8'"))
                .containsEntry("permission_rules_json", rulesJson)
                .containsEntry("shell_environment_json", turnEnv);
    }

    @Test
    void allowsExact65535Utf8ByteBoundaryAndAbortsOn65536ByteRowWithoutLoggingPayload() {
        // 1. Exactly 65,535 UTF-8 bytes (16,383 4-byte emoji + 3 ASCII bytes) must pass preflight and upgrade.
        DataSource boundaryOk = h2Source();
        migrateTo(boundaryOk, "17");
        var okJdbc = new ManagedSchemaJdbcTemplate(boundaryOk);
        String exact65535 = "😀".repeat(16_383) + "abc";
        assertThat(exact65535.getBytes(StandardCharsets.UTF_8).length).isEqualTo(65_535);
        seedSessionAndTurn(okJdbc, "s-ok", "t-ok", null, exact65535, null, exact65535);

        var okFlyway = Flyway.configure().dataSource(boundaryOk).locations(ManagedSchema.FLYWAY_LOCATION).load();
        new ManagedSchemaConfiguration().freshManagedSchema(boundaryOk).migrate(okFlyway);

        assertThat(ManagedSchema.schemaVersion(boundaryOk)).isEqualTo(33);
        assertThat(okJdbc.queryForObject(
                "SELECT shell_environment_json FROM ma_turn WHERE turn_id = 't-ok'", String.class))
                .isEqualTo(exact65535);

        // 2. Exactly 65,536 UTF-8 bytes (multi-byte UTF-8 + canary string) must abort BEFORE V18 runs,
        // without truncating data or leaking the payload.
        DataSource boundaryOver = h2Source();
        migrateTo(boundaryOver, "17");
        var overJdbc = new ManagedSchemaJdbcTemplate(boundaryOver);
        String exact65536 = CANARY + "😀".repeat(16_376); // 32 + 16376*4 = 65536 UTF-8 bytes
        assertThat(exact65536.getBytes(StandardCharsets.UTF_8).length).isEqualTo(65_536);
        seedSessionAndTurn(overJdbc, "s-over", "t-over", null, "{\"A\":\"ok\"}", null, exact65536);

        var overFlyway = Flyway.configure().dataSource(boundaryOver).locations(ManagedSchema.FLYWAY_LOCATION).load();
        assertThatThrownBy(() -> new ManagedSchemaConfiguration().freshManagedSchema(boundaryOver).migrate(overFlyway))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("Managed schema narrowing preflight failed")
                .rootCause()
                .hasMessageContaining("ma_turn.shell_environment_json")
                .hasMessageContaining("LONGTEXT->TEXT")
                .hasMessageContaining("limit=65535")
                .hasMessageContaining("max_bytes=65536")
                .hasMessageContaining("oversized_rows=1")
                .hasMessageNotContaining(CANARY);

        // Catalog stays cleanly at V17 with zero failed Flyway rows and untouched data.
        assertThat(overJdbc.queryForList(
                "SELECT version FROM flyway_schema_history WHERE version IS NOT NULL ORDER BY installed_rank",
                String.class)).doesNotContain("18", "19", "20", "21", "22", "23", "24", "25", "26", "27", "28", "29", "30", "31", "32", "33");
        assertThat(overJdbc.queryForObject(
                "SELECT COUNT(*) FROM flyway_schema_history WHERE success = FALSE", Integer.class))
                .isZero();
        assertThat(overJdbc.queryForObject(
                "SELECT shell_environment_json FROM ma_turn WHERE turn_id = 't-over'", String.class))
                .isEqualTo(exact65536);
    }

    @Test
    void abortsMultiTableNarrowingBeforeAnyDdlAndReportsAllViolatingColumns() {
        DataSource source = h2Source();
        migrateTo(source, "17");
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        // Drop CHECK constraints as an operator deployment might have (#21306) and seed oversized rows in both tables.
        jdbc.execute("ALTER TABLE ma_session DROP CONSTRAINT ck_ma_session_permission_rules");
        jdbc.execute("ALTER TABLE ma_turn DROP CONSTRAINT ck_ma_turn_permission_rules");
        String overSessionRules = CANARY + "x".repeat(65_536 - CANARY.length());
        String overTurnEnv = CANARY + "y".repeat(65_600 - CANARY.length());
        seedSessionAndTurn(jdbc, "s-both", "t-both", overSessionRules, "{}", null, overTurnEnv);

        var flyway = Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION).load();
        assertThatThrownBy(() -> new ManagedSchemaConfiguration().freshManagedSchema(source).migrate(flyway))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("Managed schema narrowing preflight failed")
                .rootCause()
                .hasMessageContaining("ma_session.permission_rules_json")
                .hasMessageContaining("max_bytes=65536")
                .hasMessageContaining("ma_turn.shell_environment_json")
                .hasMessageContaining("max_bytes=65600")
                .hasMessageNotContaining(CANARY);

        assertThat(jdbc.queryForList(
                "SELECT version FROM flyway_schema_history WHERE version IS NOT NULL ORDER BY installed_rank",
                String.class)).doesNotContain("18", "19", "20", "21", "22", "23", "24", "25", "26", "27", "28", "29", "30", "31", "32", "33");
    }

    @Test
    void upgradesV18ToV20PreservingGeneratedColumnsCheckConstraintsAndBoundedPayloads() {
        DataSource source = h2Source();
        migrateTo(source, "18");
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        String exact65535 = "😀".repeat(16_383) + "abc";
        seedBatch2Rows(jdbc, "s-b2", "installActivation", exact65535, "cred-cipher-v18", "{\"k\":\"v\"}",
                "{\"ok\":true}");

        var flyway = Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION).load();
        new ManagedSchemaConfiguration().freshManagedSchema(source).migrate(flyway);

        assertThat(ManagedSchema.schemaVersion(source)).isEqualTo(33);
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
                .containsEntry("runtime_credential_ciphertext", "cred-cipher-v18");
        assertThat(jdbc.queryForObject(
                "SELECT is_provision_seeded FROM ma_runtime_binding WHERE binding_id = 'b-b2'",
                Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject(
                "SELECT model_config_ciphertext FROM ma_session WHERE session_id = 's-b2'", String.class))
                .isEqualTo("model-cipher-v18");

        // Post-upgrade inserts continue computing generated columns accurately.
        seedJournalTx(jdbc, "s-b2", 2L, "tx-b2-other", "appendEvents");
        assertThat(jdbc.queryForObject(
                "SELECT is_activation_record FROM ma_session_journal_tx WHERE transaction_id = 'tx-b2-other'",
                Integer.class)).isZero();
        seedRuntimeBinding(jdbc, "b-b2-null", 2L, null, null);
        assertThat(jdbc.queryForObject(
                "SELECT is_provision_seeded FROM ma_runtime_binding WHERE binding_id = 'b-b2-null'",
                Integer.class)).isZero();
    }

    @Test
    void v18ToV19AbortsOn65536ByteBatch2RowsBeforeAnyDdlWithoutLoggingPayload() {
        DataSource source = h2Source();
        migrateTo(source, "18");
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        String overEncrypted = CANARY + "😀".repeat(16_376); // 65,536 UTF-8 bytes
        String overDelivery = CANARY + "z".repeat(65_560 - CANARY.length());
        seedBatch2Rows(jdbc, "s-over-b2", "installActivation", "seed-ok", "cred-ok", overEncrypted, overDelivery);

        var flyway = Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION).load();
        assertThatThrownBy(() -> new ManagedSchemaConfiguration().freshManagedSchema(source).migrate(flyway))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("Managed schema narrowing preflight failed")
                .rootCause()
                .hasMessageContaining("ma_extension_settings.encrypted_values")
                .hasMessageContaining("max_bytes=65536")
                .hasMessageContaining("ma_delivery.payload_json")
                .hasMessageContaining("max_bytes=65560")
                .hasMessageContaining("oversized_rows=1")
                .hasMessageNotContaining(CANARY);

        assertThat(jdbc.queryForList(
                "SELECT version FROM flyway_schema_history WHERE version IS NOT NULL ORDER BY installed_rank",
                String.class)).doesNotContain("19", "20", "21", "22", "23", "24", "25", "26", "27", "28", "29", "30", "31", "32", "33");
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM flyway_schema_history WHERE success = FALSE", Integer.class))
                .isZero();
        assertThat(jdbc.queryForObject(
                "SELECT payload_json FROM ma_delivery WHERE delivery_id = 'del-b2'", String.class))
                .isEqualTo(overDelivery);
    }

    @Test
    void upgradesV19ToV20Preserving65536ByteInlinePayloadsAndCheckConstraints() {
        DataSource source = h2Source();
        migrateTo(source, "19");
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        String exact65536Ascii = "p".repeat(65_536);
        String exact65536Emoji = "😀".repeat(16_384);
        assertThat(exact65536Emoji.getBytes(StandardCharsets.UTF_8).length).isEqualTo(65_536);
        String large100k = "a".repeat(100_000);
        seedBatch3Rows(jdbc, exact65536Ascii, exact65536Emoji, large100k);

        var flyway = Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION).load();
        new ManagedSchemaConfiguration().freshManagedSchema(source).migrate(flyway);

        assertThat(ManagedSchema.schemaVersion(source)).isEqualTo(33);
        assertThat(jdbc.queryForObject(
                "SELECT external_package_child_proof_json FROM ma_session WHERE session_id = 's-child-b3'",
                String.class)).isEqualTo(exact65536Ascii);
        assertThat(jdbc.queryForMap(
                "SELECT parts_json, attributes_json FROM ma_message WHERE item_id = 'item-b3'"))
                .containsEntry("parts_json", exact65536Ascii)
                .containsEntry("attributes_json", large100k);
        assertThat(jdbc.queryForObject(
                "SELECT text FROM ma_public_event WHERE event_id = 'evt-b3'", String.class))
                .isEqualTo(exact65536Emoji);
        assertThat(jdbc.queryForObject(
                "SELECT answer_text FROM ma_side_query WHERE query_id = 'sq-b3'", String.class))
                .isEqualTo(large100k);
        assertThat(jdbc.queryForObject(
                "SELECT payload_json FROM ma_operation_work WHERE work_kind = 'SESSION'", String.class))
                .isEqualTo(large100k);
    }

    @Test
    void v19ToV20Allows16777215ByteBoundaryAndAborts16777216ByteRowWithoutLoggingPayload() {
        // 1. Exactly 16,777,215 UTF-8 bytes (4,194,303 4-byte emoji + 3 ASCII bytes) passes MEDIUMTEXT preflight.
        DataSource boundaryOk = h2Source();
        migrateTo(boundaryOk, "19");
        var okJdbc = new ManagedSchemaJdbcTemplate(boundaryOk);
        seedOperationWorkSql(okJdbc, "CONCAT(REPEAT('😀', 4194303), 'abc')");
        assertThat(okJdbc.queryForObject(
                "SELECT OCTET_LENGTH(payload_json) FROM ma_operation_work WHERE work_kind = 'SESSION'",
                Long.class)).isEqualTo(16_777_215L);

        var okFlyway = Flyway.configure().dataSource(boundaryOk).locations(ManagedSchema.FLYWAY_LOCATION).load();
        new ManagedSchemaConfiguration().freshManagedSchema(boundaryOk).migrate(okFlyway);

        assertThat(ManagedSchema.schemaVersion(boundaryOk)).isEqualTo(33);
        assertThat(okJdbc.queryForObject(
                "SELECT OCTET_LENGTH(payload_json) FROM ma_operation_work WHERE work_kind = 'SESSION'",
                Long.class)).isEqualTo(16_777_215L);

        // 2. Exactly 16,777,216 UTF-8 bytes (32-byte CANARY + 4,194,296 4-byte emoji) aborts BEFORE V20 runs.
        DataSource boundaryOver = h2Source();
        migrateTo(boundaryOver, "19");
        var overJdbc = new ManagedSchemaJdbcTemplate(boundaryOver);
        seedOperationWorkSql(overJdbc, "CONCAT(?, REPEAT('😀', 4194296))", CANARY);
        assertThat(overJdbc.queryForObject(
                "SELECT OCTET_LENGTH(payload_json) FROM ma_operation_work WHERE work_kind = 'SESSION'",
                Long.class)).isEqualTo(16_777_216L);

        var overFlyway = Flyway.configure().dataSource(boundaryOver).locations(ManagedSchema.FLYWAY_LOCATION).load();
        assertThatThrownBy(() -> new ManagedSchemaConfiguration().freshManagedSchema(boundaryOver).migrate(overFlyway))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("Managed schema narrowing preflight failed")
                .rootCause()
                .hasMessageContaining("ma_operation_work.payload_json")
                .hasMessageContaining("LONGTEXT->MEDIUMTEXT")
                .hasMessageContaining("limit=16777215")
                .hasMessageContaining("max_bytes=16777216")
                .hasMessageContaining("oversized_rows=1")
                .hasMessageNotContaining(CANARY);

        assertThat(overJdbc.queryForList(
                "SELECT version FROM flyway_schema_history WHERE version IS NOT NULL ORDER BY installed_rank",
                String.class)).doesNotContain("20", "21", "22", "23", "24", "25", "26", "27", "28", "29", "30", "31", "32", "33");
        assertThat(overJdbc.queryForObject(
                "SELECT COUNT(*) FROM flyway_schema_history WHERE success = FALSE", Integer.class))
                .isZero();
        assertThat(overJdbc.queryForObject(
                "SELECT OCTET_LENGTH(payload_json) FROM ma_operation_work WHERE work_kind = 'SESSION'",
                Long.class)).isEqualTo(16_777_216L);
    }

    @Test
    void upgradesV21ToV22PreservingHardenedPayloadsAndCheckConstraints() throws Exception {
        DataSource source = h2Source();
        migrateTo(source, "21");
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        String exact65535 = "😀".repeat(16_383) + "abc";
        assertThat(exact65535.getBytes(StandardCharsets.UTF_8).length).isEqualTo(65_535);
        String large100k = "m".repeat(100_000);
        seedBatch4Rows(jdbc, exact65535, exact65535, large100k);

        var flyway = Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION).load();
        new ManagedSchemaConfiguration().freshManagedSchema(source).migrate(flyway);

        assertThat(ManagedSchema.schemaVersion(source)).isEqualTo(33);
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
        assertThat(jdbc.queryForMap(
                "SELECT payload_json, response_json FROM ma_client_files_request WHERE request_id = 'cf-b4'"))
                .containsEntry("payload_json", large100k)
                .containsEntry("response_json", large100k);

        // CHECK constraints referencing V22 columns remain enforced post-upgrade.
        assertThatThrownBy(() -> {
            try (var connection = source.getConnection();
                    var stmt = connection.prepareStatement(
                            "INSERT INTO ma_storage (tenant_id, storage_id, physical_id, registration_state,"
                                    + " storage_kind, registration_revision, registration_json, gmt_create,"
                                    + " gmt_modified) VALUES ('tenant', 'st-bad', ?, 'REGISTERED', 'LOCAL',"
                                    + " 1, NULL, 1, 1)")) {
                stmt.setBytes(1, "phys-bad".getBytes(StandardCharsets.UTF_8));
                stmt.executeUpdate();
            }
        }).isInstanceOf(SQLException.class)
                .extracting(error -> ((SQLException) error).getSQLState())
                .isEqualTo("23513");

        assertThatThrownBy(() -> {
            try (var connection = source.getConnection();
                    var stmt = connection.prepareStatement(
                            "INSERT INTO ma_session_record (tenant_id, session_id, domain, record_id,"
                                    + " revision, gmt_create, record_kind, action_id, action_version,"
                                    + " options_json) VALUES ('tenant', 's-b4', 'action', 'rec-bad',"
                                    + " 1, 1, 'ACTION', 'act-bad', 1, NULL)")) {
                stmt.executeUpdate();
            }
        }).isInstanceOf(SQLException.class)
                .extracting(error -> ((SQLException) error).getSQLState())
                .isEqualTo("23513");
    }

    @Test
    void v21ToV22AbortsOnOversizedTextAndMediumtextRowsWithoutLoggingPayload() {
        // 1. Oversized V22 TEXT column (ma_session_worktree.plan_json at 65,536 UTF-8 bytes) aborts before V22.
        DataSource textOver = h2Source();
        migrateTo(textOver, "21");
        var textJdbc = new ManagedSchemaJdbcTemplate(textOver);
        String exact65536 = CANARY + "😀".repeat(16_376);
        assertThat(exact65536.getBytes(StandardCharsets.UTF_8).length).isEqualTo(65_536);
        seedBatch4Rows(textJdbc, exact65536, "{\"ok\":true}", "{\"ok\":true}");

        var textFlyway = Flyway.configure().dataSource(textOver).locations(ManagedSchema.FLYWAY_LOCATION).load();
        assertThatThrownBy(() -> new ManagedSchemaConfiguration().freshManagedSchema(textOver).migrate(textFlyway))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("Managed schema narrowing preflight failed")
                .rootCause()
                .hasMessageContaining("ma_session_worktree.plan_json")
                .hasMessageContaining("LONGTEXT->TEXT")
                .hasMessageContaining("limit=65535")
                .hasMessageContaining("max_bytes=65536")
                .hasMessageContaining("oversized_rows=1")
                .hasMessageNotContaining(CANARY);

        assertThat(textJdbc.queryForList(
                "SELECT version FROM flyway_schema_history WHERE version IS NOT NULL ORDER BY installed_rank",
                String.class)).doesNotContain("22", "23", "24", "25", "26", "27", "28", "29", "30", "31", "32", "33");
        assertThat(textJdbc.queryForObject(
                "SELECT COUNT(*) FROM flyway_schema_history WHERE success = FALSE", Integer.class))
                .isZero();
        assertThat(textJdbc.queryForObject(
                "SELECT plan_json FROM ma_session_worktree WHERE session_id = 's-b4'", String.class))
                .isEqualTo(exact65536);

        // 2. Oversized V22 MEDIUMTEXT column (ma_client_files_request.payload_json at 16,777,216 B) aborts before V22.
        DataSource mediumOver = h2Source();
        migrateTo(mediumOver, "21");
        var mediumJdbc = new ManagedSchemaJdbcTemplate(mediumOver);
        mediumJdbc.update(
                "INSERT INTO ma_client_files_request (tenant_id, session_id, binding_generation, request_id,"
                        + " payload_json, state, expires_at, gmt_create, gmt_modified)"
                        + " VALUES ('tenant', 's-b4', 1, 'cf-over', CONCAT(?, REPEAT('😀', 4194296)),"
                        + " 'queued', 100, 1, 1)",
                CANARY);
        assertThat(mediumJdbc.queryForObject(
                "SELECT OCTET_LENGTH(payload_json) FROM ma_client_files_request WHERE request_id = 'cf-over'",
                Long.class)).isEqualTo(16_777_216L);

        var mediumFlyway = Flyway.configure().dataSource(mediumOver).locations(ManagedSchema.FLYWAY_LOCATION).load();
        assertThatThrownBy(() -> new ManagedSchemaConfiguration().freshManagedSchema(mediumOver).migrate(mediumFlyway))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("Managed schema narrowing preflight failed")
                .rootCause()
                .hasMessageContaining("ma_client_files_request.payload_json")
                .hasMessageContaining("LONGTEXT->MEDIUMTEXT")
                .hasMessageContaining("limit=16777215")
                .hasMessageContaining("max_bytes=16777216")
                .hasMessageContaining("oversized_rows=1")
                .hasMessageNotContaining(CANARY);

        assertThat(mediumJdbc.queryForList(
                "SELECT version FROM flyway_schema_history WHERE version IS NOT NULL ORDER BY installed_rank",
                String.class)).doesNotContain("22", "23", "24", "25", "26", "27", "28", "29", "30", "31", "32", "33");
        assertThat(mediumJdbc.queryForObject(
                "SELECT COUNT(*) FROM flyway_schema_history WHERE success = FALSE", Integer.class))
                .isZero();
        assertThat(mediumJdbc.queryForObject(
                "SELECT OCTET_LENGTH(payload_json) FROM ma_client_files_request WHERE request_id = 'cf-over'",
                Long.class)).isEqualTo(16_777_216L);
    }

    @Test
    void olderDistributionsRefuseNewerCatalogsOnTheValidationPath(@TempDir Path tempDir) throws Exception {
        DataSource source = h2Source();
        migrateTo(source, "33");
        assertThat(ManagedSchema.schemaVersion(source)).isEqualTo(33);
        // V31 and V33 are marked compatible, so V30 and V31 distributions validate this catalog instead of refusing it.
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
            Path olderDir = Files.createDirectories(tempDir.resolve("v" + olderVersion + "-migrations"));
            for (ManagedSchema.MigrationScript script : olderChain) {
                Files.writeString(olderDir.resolve(script.fileName()), script.sql(), StandardCharsets.UTF_8);
            }
            var olderFlyway = Flyway.configure()
                    .dataSource(source)
                    .locations("filesystem:" + olderDir.toAbsolutePath())
                    .load();

            assertThatThrownBy(() -> new ManagedSchemaConfiguration()
                    .freshManagedSchema(source, olderChain)
                    .migrate(olderFlyway))
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessageContaining(
                            "Database schema version " + firstUnsupported + " is newer than or unsupported");
            assertThatThrownBy(() -> ManagedSchema.initialize(
                    source, olderChain, ManagedSchema.canonicalTargetTables(olderChain)))
                    .isInstanceOf(IllegalStateException.class)
                    .rootCause()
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

    @Test
    void builtInAesGcmCiphertextExpansionStaysWithinTextAndProtectedSecretCeiling() {
        var protector = new AesGcmSecretProtector("k1", new byte[32]);
        byte[] maxModelConfigPlaintext = new byte[8_192];
        ProtectedSecret encrypted = protector.protect("managed-session-model-config/1:test", maxModelConfigPlaintext);
        int utf8Bytes = encrypted.getCiphertext().getBytes(StandardCharsets.UTF_8).length;
        // 1 byte version + 12 byte IV + 8192 byte plaintext + 16 byte GCM tag = 8221 -> ceil(8221/3)*4 = 10964.
        assertThat(utf8Bytes).isEqualTo(10_964).isLessThanOrEqualTo(65_535);
        // Even an arbitrary pluggable SecretProtector returning max UTF-16 BMP chars fits TEXT: 16384 * 3 = 49152.
        String maxBmpCiphertext = "中".repeat(16_384);
        assertThat(new ProtectedSecret("k1", maxBmpCiphertext).getCiphertext().getBytes(StandardCharsets.UTF_8).length)
                .isEqualTo(49_152)
                .isLessThanOrEqualTo(65_535);
        assertThatThrownBy(() -> new ProtectedSecret("k1", "a".repeat(16_385)))
                .isInstanceOf(IllegalArgumentException.class);
    }

    private static void migrateTo(DataSource source, String version) {
        List<ManagedSchema.MigrationScript> chain = scriptsUpTo(version);
        var flyway = Flyway.configure()
                .dataSource(source)
                .locations(ManagedSchema.FLYWAY_LOCATION)
                .target(version)
                .load();
        new ManagedSchemaConfiguration().freshManagedSchema(source, chain).migrate(flyway);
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
        jdbc.update(
                "INSERT INTO ma_client_files_request (tenant_id, session_id, binding_generation, request_id,"
                        + " payload_json, state, response_json, expires_at, gmt_create, gmt_modified)"
                        + " VALUES ('tenant', 's-b4', 1, 'cf-b4', ?, 'answered', ?, 100, 1, 1)",
                largeMediumtext,
                largeMediumtext);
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
                        + " VALUES (?, 'SESSION', ?, 'tenant', 'PENDING', " + payloadExpression + ", 1, 1)",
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

    private static DataSource h2Source() {
        var source = new JdbcDataSource();
        source.setURL(
                "jdbc:h2:mem:managed-schema-text-narrowing-"
                        + UUID.randomUUID()
                        + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        return source;
    }
}
