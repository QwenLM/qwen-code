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
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * Verifies V18 TEXT narrowing: V17->V18 upgrades, 65,535/65,536 byte preflight boundaries,
 * payload-safe abort messages, V17 older-binary refusal, and ciphertext expansion bounds.
 */
class ManagedSchemaTextNarrowingTest {
    private static final String CANARY = "SECRET_PAYLOAD_CANARY_DO_NOT_LOG";

    @Test
    void upgradesV17ToV18PreservingUtf8EscapedAndNullRemovalPayloads() {
        DataSource source = h2Source();
        migrateToV17(source);
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        String rulesJson = "{\"allow\":[\"Bash(echo \\\"中文😀\\\")\"],\"ask\":[],\"deny\":[]}";
        String sessionEnv = "{\"PROJECT_ID\":\"alpha\\\\\\\"日本語😀\"}";
        String turnEnv = "{\"PROJECT_ID\":\"alpha\\\\\\\"日本語😀\",\"RESOURCE_GROUP_ID\":null}";
        seedSessionAndTurn(jdbc, "s-utf8", "t-utf8", rulesJson, sessionEnv, rulesJson, turnEnv);

        var flyway = Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION).load();
        new ManagedSchemaConfiguration().freshManagedSchema(source).migrate(flyway);

        assertThat(ManagedSchema.schemaVersion(source)).isEqualTo(19);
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
        migrateToV17(boundaryOk);
        var okJdbc = new ManagedSchemaJdbcTemplate(boundaryOk);
        String exact65535 = "😀".repeat(16_383) + "abc";
        assertThat(exact65535.getBytes(StandardCharsets.UTF_8).length).isEqualTo(65_535);
        seedSessionAndTurn(okJdbc, "s-ok", "t-ok", null, exact65535, null, exact65535);

        var okFlyway = Flyway.configure().dataSource(boundaryOk).locations(ManagedSchema.FLYWAY_LOCATION).load();
        new ManagedSchemaConfiguration().freshManagedSchema(boundaryOk).migrate(okFlyway);

        assertThat(ManagedSchema.schemaVersion(boundaryOk)).isEqualTo(19);
        assertThat(okJdbc.queryForObject(
                "SELECT shell_environment_json FROM ma_turn WHERE turn_id = 't-ok'", String.class))
                .isEqualTo(exact65535);

        // 2. Exactly 65,536 UTF-8 bytes (multi-byte UTF-8 + canary string) must abort BEFORE V18 runs,
        // without truncating data or leaking the payload.
        DataSource boundaryOver = h2Source();
        migrateToV17(boundaryOver);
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
                String.class)).doesNotContain("18", "19");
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
        migrateToV17(source);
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
                String.class)).doesNotContain("18", "19");
    }

    @Test
    void v17OlderDistributionRefusesV18CatalogOnFlywayAndBrokerPaths(@TempDir Path tempDir) throws Exception {
        DataSource source = h2Source();
        var v18Flyway = Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION).load();
        new ManagedSchemaConfiguration().freshManagedSchema(source).migrate(v18Flyway);
        assertThat(ManagedSchema.schemaVersion(source)).isEqualTo(19);

        List<ManagedSchema.MigrationScript> v17Chain = ManagedSchema.migrations().stream()
                .filter(script -> ManagedSchema.compareVersionStrings(script.normalizedVersion(), "17") <= 0)
                .toList();
        Path v17Dir = Files.createDirectories(tempDir.resolve("v17-migrations"));
        for (ManagedSchema.MigrationScript script : v17Chain) {
            Files.writeString(v17Dir.resolve(script.fileName()), script.sql(), StandardCharsets.UTF_8);
        }
        var v17Flyway = Flyway.configure()
                .dataSource(source)
                .locations("filesystem:" + v17Dir.toAbsolutePath())
                .load();

        assertThatThrownBy(() -> new ManagedSchemaConfiguration()
                .freshManagedSchema(source, v17Chain)
                .migrate(v17Flyway))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Database schema version 18 is newer than or unsupported");
        assertThatThrownBy(() -> ManagedSchema.initialize(
                source, v17Chain, ManagedSchema.canonicalTargetTables(v17Chain)))
                .isInstanceOf(IllegalStateException.class)
                .rootCause()
                .hasMessageContaining("Database schema version 18 is newer than or unsupported");
        assertThatThrownBy(() -> ManagedSchema.validate(
                source, v17Chain, ManagedSchema.canonicalTargetTables(v17Chain)))
                .isInstanceOf(IllegalStateException.class)
                .rootCause()
                .hasMessageContaining("Database schema version 18 is newer than or unsupported");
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

    private static void migrateToV17(DataSource source) {
        List<ManagedSchema.MigrationScript> v17Chain = ManagedSchema.migrations().stream()
                .filter(script -> ManagedSchema.compareVersionStrings(script.normalizedVersion(), "17") <= 0)
                .toList();
        var flyway = Flyway.configure()
                .dataSource(source)
                .locations(ManagedSchema.FLYWAY_LOCATION)
                .target("17")
                .load();
        new ManagedSchemaConfiguration().freshManagedSchema(source, v17Chain).migrate(flyway);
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
