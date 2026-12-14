package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.flywaydb.core.Flyway;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.SQLException;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;

/**
 * Verifies the frozen V1 baseline guard and real file-backed H2 incremental Flyway
 * migration behavior used by local Managed Agent dogfooding.
 */
class ManagedLocalH2MigrationTest {
    private static final String V2_FILE = "V2__add_local_dogfood_metadata.sql";
    private static final String V2_SQL =
            """
            ALTER TABLE ma_session
                ADD COLUMN local_note VARCHAR(128) NULL;

            ALTER TABLE ma_session
                ADD CONSTRAINT ck_ma_session_local_note
                    CHECK (local_note IS NULL OR CHAR_LENGTH(local_note) <= 128);

            ALTER TABLE ma_session
                ADD UNIQUE KEY uk_ma_session_local_note (tenant_id, local_note);

            CREATE INDEX idx_ma_session_local_note
                ON ma_session (tenant_id, local_note);

            CREATE TABLE ma_local_migration_note (
                note_id VARCHAR(64) NOT NULL,
                tenant_id VARBINARY(36) NOT NULL,
                session_id VARBINARY(64) NOT NULL,
                summary VARCHAR(256) NOT NULL,
                gmt_create BIGINT UNSIGNED NOT NULL,
                PRIMARY KEY (note_id)
            ) ENGINE=InnoDB;

            UPDATE ma_session SET local_note = 'migrated-from-v1' WHERE session_id = 'sess-v1';
            """;

    @Test
    void frozenV1BaselineDigestIsLockedAgainstInPlaceEdits() {
        assertThat(ManagedSchema.baselineDigest())
                .as(
                        "V1__managed_schema.sql is frozen for local H2 dogfooding continuity."
                                + " Add an incremental V2__*.sql migration under"
                                + " db/managed-schema/ instead of editing V1 in place.")
                .isEqualTo(ManagedSchema.FROZEN_V1_SHA256);
        assertThat(ManagedSchema.latestVersion()).isEqualTo("1");
        assertThat(ManagedSchema.migrations())
                .extracting(ManagedSchema.MigrationScript::fileName)
                .containsExactly("V1__managed_schema.sql");
        assertThat(ManagedSchema.schemaFingerprint()).matches("^sha256:[0-9a-f]{64}$");
        assertThat(ManagedSchema.compareVersionStrings("2", "10")).isNegative();
        assertThat(ManagedSchema.compareVersionStrings("1.0", "01")).isZero();
    }

    @Test
    void upgradesRealFileBackedH2CatalogFromV1ToV2WithoutLosingHistoricalSessions(
            @TempDir Path tempDir) throws Exception {
        Path dataDir = prepareLocalDataDir(tempDir);
        Path v2MigrationsDir =
                writeMigrationDirectory(tempDir.resolve("migrations-v2"), ManagedSchema.ddl(), V2_SQL);
        DataSource v1Source = fileH2DataSource(dataDir);

        var strategyFactory = new ManagedSchemaConfiguration();
        Flyway v1Flyway =
                Flyway.configure()
                        .dataSource(v1Source)
                        .locations(ManagedSchema.FLYWAY_LOCATION)
                        .load();
        strategyFactory.freshManagedSchema(v1Source).migrate(v1Flyway);
        seedHistoricalLocalData(v1Source);
        assertThat(ManagedSchema.schemaVersion(v1Source)).isEqualTo(1);
        assertThat(Files.exists(dataDir.resolve("database").resolve("managed.mv.db"))).isTrue();

        List<ManagedSchema.MigrationScript> v2Chain = v2MigrationChain();
        Set<String> v2Tables = v2ExpectedTables();
        DataSource v2Source = fileH2DataSource(dataDir);
        Flyway v2Flyway =
                Flyway.configure()
                        .dataSource(v2Source)
                        .locations("filesystem:" + v2MigrationsDir.toAbsolutePath())
                        .load();
        strategyFactory.migrationStrategy(v2Source, v2Chain, v2Tables).migrate(v2Flyway);

        assertThat(ManagedSchema.schemaVersion(v2Source, v2Chain, v2Tables)).isEqualTo(2);
        JdbcTemplate jdbc = new JdbcTemplate(v2Source);
        List<String> versions =
                jdbc.queryForList(
                        "SELECT version FROM flyway_schema_history"
                                + " WHERE success = TRUE AND version IS NOT NULL"
                                + " ORDER BY installed_rank",
                        String.class);
        assertThat(versions).containsExactly("1", "2");

        // All historical V1 rows survive intact, and V2 backfill/new column/table work.
        assertThat(
                        jdbc.queryForObject(
                                "SELECT display_name FROM ma_workspace WHERE workspace_id = 'ws-v1'",
                                String.class))
                .isEqualTo("Local Dogfood Workspace");
        assertThat(
                        jdbc.queryForObject(
                                "SELECT local_note FROM ma_session WHERE session_id = 'sess-v1'",
                                String.class))
                .isEqualTo("migrated-from-v1");
        assertThat(
                        jdbc.queryForObject(
                                "SELECT status FROM ma_turn WHERE turn_id = 'turn-v1'",
                                String.class))
                .isEqualTo("COMPLETED");
        assertThat(
                        jdbc.queryForObject(
                                "SELECT COUNT(*) FROM ma_request_receipt",
                                Integer.class))
                .isEqualTo(1);

        jdbc.update(
                "INSERT INTO ma_local_migration_note (note_id, tenant_id, session_id, summary, gmt_create)"
                        + " VALUES ('note-1', 'local', 'sess-v1', 'upgraded cleanly', 100)");
        assertThat(
                        jdbc.queryForObject(
                                "SELECT summary FROM ma_local_migration_note WHERE note_id = 'note-1'",
                                String.class))
                .isEqualTo("upgraded cleanly");

        // V2 CHECK constraint is actively enforced by H2 after upgrade.
        String tooLong = "x".repeat(129);
        assertThatThrownBy(
                        () -> {
                            try (var connection = v2Source.getConnection();
                                    var stmt =
                                            connection.prepareStatement(
                                                    "UPDATE ma_session SET local_note = ?"
                                                            + " WHERE session_id = 'sess-v1'")) {
                                stmt.setString(1, tooLong);
                                stmt.executeUpdate();
                            }
                        })
                .isInstanceOf(SQLException.class);

        // Restarting on V2 is idempotent and leaves flyway_schema_history unchanged.
        var historyBeforeRestart =
                jdbc.queryForList(
                        "SELECT installed_rank, version, type, success FROM flyway_schema_history"
                                + " ORDER BY installed_rank");
        strategyFactory.migrationStrategy(v2Source, v2Chain, v2Tables).migrate(v2Flyway);
        assertThat(
                        jdbc.queryForList(
                                "SELECT installed_rank, version, type, success FROM flyway_schema_history"
                                        + " ORDER BY installed_rank"))
                .isEqualTo(historyBeforeRestart);
    }

    @Test
    void refusesTamperedV1BaselineBeforeExecutingV2AndPreservesExistingData(
            @TempDir Path tempDir) throws Exception {
        Path dataDir = prepareLocalDataDir(tempDir);
        DataSource source = fileH2DataSource(dataDir);
        var strategyFactory = new ManagedSchemaConfiguration();
        Flyway v1Flyway =
                Flyway.configure()
                        .dataSource(source)
                        .locations(ManagedSchema.FLYWAY_LOCATION)
                        .load();
        strategyFactory.freshManagedSchema(source).migrate(v1Flyway);
        seedHistoricalLocalData(source);

        String tamperedV1 = ManagedSchema.ddl() + "\n-- accidental in-place baseline edit\n";
        Path tamperedDir =
                writeMigrationDirectory(tempDir.resolve("migrations-tampered"), tamperedV1, V2_SQL);
        List<ManagedSchema.MigrationScript> tamperedChain =
                List.of(
                        new ManagedSchema.MigrationScript("1", "V1__managed_schema.sql", tamperedV1),
                        new ManagedSchema.MigrationScript("2", V2_FILE, V2_SQL));
        Flyway tamperedFlyway =
                Flyway.configure()
                        .dataSource(source)
                        .locations("filesystem:" + tamperedDir.toAbsolutePath())
                        .load();

        assertThatThrownBy(
                        () ->
                                strategyFactory
                                        .migrationStrategy(source, tamperedChain, v2ExpectedTables())
                                        .migrate(tamperedFlyway))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Migration checksum mismatch");

        // V2 never ran and existing V1 rows remain intact.
        JdbcTemplate jdbc = new JdbcTemplate(source);
        assertThat(
                        jdbc.queryForList(
                                "SELECT version FROM flyway_schema_history"
                                        + " WHERE success = TRUE AND version IS NOT NULL",
                                String.class))
                .containsExactly("1");
        assertThat(
                        jdbc.queryForObject(
                                "SELECT agent_id FROM ma_session WHERE session_id = 'sess-v1'",
                                String.class))
                .isEqualTo("qwen-code");
    }

    @Test
    void refusesCorruptedV1CatalogBeforeRunningV2Migration(@TempDir Path tempDir) throws Exception {
        Path dataDir = prepareLocalDataDir(tempDir);
        DataSource source = fileH2DataSource(dataDir);
        var strategyFactory = new ManagedSchemaConfiguration();
        Flyway v1Flyway =
                Flyway.configure()
                        .dataSource(source)
                        .locations(ManagedSchema.FLYWAY_LOCATION)
                        .load();
        strategyFactory.freshManagedSchema(source).migrate(v1Flyway);

        JdbcTemplate jdbc = new JdbcTemplate(source);
        jdbc.execute("ALTER TABLE ma_session DROP CONSTRAINT ck_ma_public_child_agents");
        jdbc.execute("ALTER TABLE ma_session DROP COLUMN public_child_agents_version");

        Path v2MigrationsDir =
                writeMigrationDirectory(tempDir.resolve("migrations-v2"), ManagedSchema.ddl(), V2_SQL);
        Flyway v2Flyway =
                Flyway.configure()
                        .dataSource(source)
                        .locations("filesystem:" + v2MigrationsDir.toAbsolutePath())
                        .load();

        assertThatThrownBy(
                        () ->
                                strategyFactory
                                        .migrationStrategy(source, v2MigrationChain(), v2ExpectedTables())
                                        .migrate(v2Flyway))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("Managed schema validation failed");

        assertThat(
                        jdbc.queryForList(
                                "SELECT version FROM flyway_schema_history"
                                        + " WHERE success = TRUE AND version IS NOT NULL",
                                String.class))
                .containsExactly("1");
    }

    @Test
    void refusesForeignCatalogWithForgedFlywayHistoryBeforeInvokingFlyway(@TempDir Path tempDir)
            throws Exception {
        Path dataDir = prepareLocalDataDir(tempDir);
        DataSource source = fileH2DataSource(dataDir);
        JdbcTemplate jdbc = new JdbcTemplate(source);
        jdbc.execute(
                "CREATE TABLE flyway_schema_history ("
                        + "installed_rank INT PRIMARY KEY,"
                        + "version VARCHAR(50),"
                        + "success BOOLEAN NOT NULL)");
        jdbc.update("INSERT INTO flyway_schema_history VALUES (1, '1', TRUE)");
        jdbc.execute("CREATE TABLE foreign_data (id INT PRIMARY KEY)");

        Flyway flyway = mock(Flyway.class);
        assertThatThrownBy(
                        () ->
                                new ManagedSchemaConfiguration()
                                        .freshManagedSchema(source)
                                        .migrate(flyway))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("Managed schema validation failed");
        verifyNoInteractions(flyway);
    }

    @Test
    void refusesNewerDatabaseSchemaWhenDowngradedToOlderDistribution(@TempDir Path tempDir)
            throws Exception {
        Path dataDir = prepareLocalDataDir(tempDir);
        Path v2MigrationsDir =
                writeMigrationDirectory(tempDir.resolve("migrations-v2"), ManagedSchema.ddl(), V2_SQL);
        DataSource source = fileH2DataSource(dataDir);
        var strategyFactory = new ManagedSchemaConfiguration();
        Flyway v2Flyway =
                Flyway.configure()
                        .dataSource(source)
                        .locations("filesystem:" + v2MigrationsDir.toAbsolutePath())
                        .load();
        strategyFactory.migrationStrategy(source, v2MigrationChain(), v2ExpectedTables()).migrate(v2Flyway);

        // Simulate booting an older distribution that only ships V1 against the V2 H2 database.
        Flyway v1OnlyFlyway =
                Flyway.configure()
                        .dataSource(source)
                        .locations(ManagedSchema.FLYWAY_LOCATION)
                        .load();
        assertThatThrownBy(() -> strategyFactory.freshManagedSchema(source).migrate(v1OnlyFlyway))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Database schema version 2 is newer than or unsupported");
    }

    private static Path prepareLocalDataDir(Path tempDir) throws Exception {
        Path dataDir = tempDir.resolve("managed-local-data");
        Files.createDirectories(dataDir.resolve("database"));
        return dataDir;
    }

    private static DataSource fileH2DataSource(Path dataDir) {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL(ManagedLocalConfiguration.jdbcUrl(dataDir));
        source.setUser("sa");
        source.setPassword("");
        return source;
    }

    private static Path writeMigrationDirectory(Path dir, String v1Sql, String v2Sql)
            throws Exception {
        Files.createDirectories(dir);
        Files.writeString(dir.resolve("V1__managed_schema.sql"), v1Sql, StandardCharsets.UTF_8);
        Files.writeString(dir.resolve(V2_FILE), v2Sql, StandardCharsets.UTF_8);
        return dir;
    }

    private static List<ManagedSchema.MigrationScript> v2MigrationChain() {
        return List.of(
                new ManagedSchema.MigrationScript("1", "V1__managed_schema.sql", ManagedSchema.ddl()),
                new ManagedSchema.MigrationScript("2", V2_FILE, V2_SQL));
    }

    private static Set<String> v2ExpectedTables() {
        Set<String> tables = new HashSet<>(ManagedSchemaContract.TABLES);
        tables.add("ma_local_migration_note");
        return Set.copyOf(tables);
    }

    private static void seedHistoricalLocalData(DataSource source) {
        JdbcTemplate jdbc = new JdbcTemplate(source);
        jdbc.update(
                "INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                        + " display_name, config_ref, policy_ref, state, is_default)"
                        + " VALUES ('local', 'ws-v1', 1, 'storage-local', 'Local Dogfood Workspace',"
                        + " 'cfg-1', 'pol-1', 'ACTIVE', TRUE)");
        jdbc.update(
                "INSERT INTO ma_session (tenant_id, session_id, agent_id, session_kind,"
                        + " gmt_create, gmt_modified)"
                        + " VALUES ('local', 'sess-v1', 'qwen-code', 'PUBLIC', 1000, 1000)");
        jdbc.update(
                "INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json,"
                        + " payload_digest, status, gmt_create, gmt_modified)"
                        + " VALUES ('local', 'sess-v1', 'turn-v1', 'prompt-1', '[]', 'digest-1',"
                        + " 'COMPLETED', 1000, 1000)");
        jdbc.update(
                "INSERT INTO ma_request_receipt (receipt_key, namespace, tenant_id, scope_kind,"
                        + " scope_ref, scope_id, idempotency_key, idempotency_digest,"
                        + " request_digest, state, gmt_create, gmt_modified)"
                        + " VALUES (?, 'SESSION_COMMAND', 'local', 'ACTOR', ?, 'actor-1',"
                        + " 'idem-1', ?, 'req-digest', 'COMPLETED', 1000, 1000)",
                ManagedSchemaKeys.key("receipt-v1"),
                ManagedIdentityRefs.receiptScopeRef("local", "actor-1"),
                ManagedSchemaKeys.key("idem-1"));
    }
}
