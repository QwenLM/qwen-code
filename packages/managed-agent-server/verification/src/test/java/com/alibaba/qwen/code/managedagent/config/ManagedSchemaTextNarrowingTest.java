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
 * Verifies V18 and V19 TEXT narrowing: upgrades across V17->V19 and V18->V19, generated-column and
 * CHECK-constraint preservation, 65,535/65,536 byte preflight boundaries, payload-safe abort
 * messages, older-binary refusal, and ciphertext expansion bounds.
 */
class ManagedSchemaTextNarrowingTest {
    private static final String CANARY = "SECRET_PAYLOAD_CANARY_DO_NOT_LOG";

    @Test
    void upgradesV17ToV19PreservingUtf8EscapedAndNullRemovalPayloads() {
        DataSource source = h2Source();
        migrateTo(source, "17");
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        String rulesJson = "{\"allow\":[\"Bash(echo \\\"中文😀\\\")\"],\"ask\":[],\"deny\":[]}";
        String sessionEnv = "{\"PROJECT_ID\":\"alpha\\\\\\\"日本語😀\"}";
        String turnEnv = "{\"PROJECT_ID\":\"alpha\\\\\\\"日本語😀\",\"RESOURCE_GROUP_ID\":null}";
        seedSessionAndTurn(jdbc, "s-utf8", "t-utf8", rulesJson, sessionEnv, rulesJson, turnEnv);

        var flyway = Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION).load();
        new ManagedSchemaConfiguration().freshManagedSchema(source).migrate(flyway);

        assertThat(ManagedSchema.schemaVersion(source)).isEqualTo(20);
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

        assertThat(ManagedSchema.schemaVersion(boundaryOk)).isEqualTo(20);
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
                String.class)).doesNotContain("18", "19", "20");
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
                String.class)).doesNotContain("18", "19", "20");
    }

    @Test
    void upgradesV18ToV19PreservingGeneratedColumnsCheckConstraintsAndBoundedPayloads() {
        DataSource source = h2Source();
        migrateTo(source, "18");
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        String exact65535 = "😀".repeat(16_383) + "abc";
        seedBatch2Rows(jdbc, "s-b2", "installActivation", exact65535, "cred-cipher-v18", "{\"k\":\"v\"}",
                "{\"ok\":true}");

        var flyway = Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION).load();
        new ManagedSchemaConfiguration().freshManagedSchema(source).migrate(flyway);

        assertThat(ManagedSchema.schemaVersion(source)).isEqualTo(20);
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
                String.class)).doesNotContain("19", "20");
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM flyway_schema_history WHERE success = FALSE", Integer.class))
                .isZero();
        assertThat(jdbc.queryForObject(
                "SELECT payload_json FROM ma_delivery WHERE delivery_id = 'del-b2'", String.class))
                .isEqualTo(overDelivery);
    }

    @Test
    void olderV17AndV18DistributionsRefuseV19CatalogOnFlywayAndBrokerPaths(@TempDir Path tempDir) throws Exception {
        DataSource source = h2Source();
        var v19Flyway = Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION).load();
        new ManagedSchemaConfiguration().freshManagedSchema(source).migrate(v19Flyway);
        assertThat(ManagedSchema.schemaVersion(source)).isEqualTo(20);

        for (String[] pair : new String[][] {{"17", "18"}, {"18", "19"}}) {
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
