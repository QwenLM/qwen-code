package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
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
                ADD COLUMN local_note VARCHAR(200) NULL;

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
        List<ManagedSchema.MigrationScript> chain = ManagedSchema.migrations();
        assertThat(chain).hasSizeGreaterThanOrEqualTo(2);
        assertThat(chain.getFirst().fileName()).isEqualTo("V1__managed_schema.sql");
        assertThat(chain.getFirst().normalizedVersion()).isEqualTo("1");
        assertThat(chain.get(1).fileName()).isEqualTo("V2__add_phase_timings.sql");
        assertThat(chain.get(1).normalizedVersion()).isEqualTo("2");
        assertThat(ManagedSchema.compareVersionStrings("2", "10")).isNegative();
        assertThat(ManagedSchema.compareVersionStrings("1.0", "01")).isZero();
    }

    @Test
    void upgradesRealFileBackedH2CatalogFromFrozenV1ToProductionV2PhaseTimings(
            @TempDir Path tempDir) throws Exception {
        Path dataDir = prepareLocalDataDir(tempDir);
        Path v1Dir = writeV1OnlyDirectory(tempDir.resolve("migrations-v1-only"), ManagedSchema.ddl());
        List<ManagedSchema.MigrationScript> v1Chain = v1MigrationChain();
        Set<String> v1Tables = ManagedSchema.canonicalTargetTables(v1Chain);
        DataSource v1Source = fileH2DataSource(dataDir);

        var strategyFactory = new ManagedSchemaConfiguration();
        Flyway v1Flyway =
                Flyway.configure()
                        .dataSource(v1Source)
                        .locations("filesystem:" + v1Dir.toAbsolutePath())
                        .load();
        strategyFactory.freshManagedSchema(v1Source, v1Chain).migrate(v1Flyway);
        seedHistoricalLocalData(v1Source);
        assertThat(ManagedSchema.schemaVersion(v1Source, v1Chain, v1Tables)).isEqualTo(1);

        DataSource v2Source = fileH2DataSource(dataDir);
        Flyway v2Flyway =
                Flyway.configure()
                        .dataSource(v2Source)
                        .locations(ManagedSchema.FLYWAY_LOCATION)
                        .load();
        strategyFactory.freshManagedSchema(v2Source).migrate(v2Flyway);

        assertThat(ManagedSchema.schemaVersion(v2Source)).isEqualTo(2);
        JdbcTemplate jdbc = new JdbcTemplate(v2Source);
        assertThat(
                        jdbc.queryForList(
                                "SELECT version FROM flyway_schema_history"
                                        + " WHERE success = TRUE AND version IS NOT NULL"
                                        + " ORDER BY installed_rank",
                                String.class))
                .containsExactly("1", "2");
        assertThat(
                        jdbc.queryForObject(
                                "SELECT phase_timings_json FROM ma_turn WHERE turn_id = 'turn-v1'",
                                String.class))
                .isNull();
        jdbc.update(
                "UPDATE ma_turn SET phase_timings_json = '{\"claimWaitMs\":12,\"dispatchAttempts\":1}'"
                        + " WHERE turn_id = 'turn-v1'");
        assertThat(
                        jdbc.queryForObject(
                                "SELECT phase_timings_json FROM ma_turn WHERE turn_id = 'turn-v1'",
                                String.class))
                .isEqualTo("{\"claimWaitMs\":12,\"dispatchAttempts\":1}");
        assertThat(
                        jdbc.queryForObject(
                                "SELECT status FROM ma_turn WHERE turn_id = 'turn-v1'",
                                String.class))
                .isEqualTo("COMPLETED");
        // Restart on V2 is idempotent and leaves history unchanged.
        var historyBeforeRestart =
                jdbc.queryForList(
                        "SELECT installed_rank, version, type, success FROM flyway_schema_history"
                                + " ORDER BY installed_rank");
        strategyFactory.freshManagedSchema(v2Source).migrate(v2Flyway);
        assertThat(
                        jdbc.queryForList(
                                "SELECT installed_rank, version, type, success FROM flyway_schema_history"
                                        + " ORDER BY installed_rank"))
                .isEqualTo(historyBeforeRestart);
    }

    @Test
    void upgradesRealFileBackedH2CatalogFromV1ToV2WithoutLosingHistoricalSessions(
            @TempDir Path tempDir) throws Exception {
        Path dataDir = prepareLocalDataDir(tempDir);
        Path v1Dir = writeV1OnlyDirectory(tempDir.resolve("migrations-v1"), ManagedSchema.ddl());
        Path v2MigrationsDir =
                writeMigrationDirectory(tempDir.resolve("migrations-v2"), ManagedSchema.ddl(), V2_SQL);
        DataSource v1Source = fileH2DataSource(dataDir);
        List<ManagedSchema.MigrationScript> v1Chain = v1MigrationChain();
        Set<String> v1Tables = ManagedSchema.canonicalTargetTables(v1Chain);

        var strategyFactory = new ManagedSchemaConfiguration();
        Flyway v1Flyway =
                Flyway.configure()
                        .dataSource(v1Source)
                        .locations("filesystem:" + v1Dir.toAbsolutePath())
                        .load();
        strategyFactory.freshManagedSchema(v1Source, v1Chain).migrate(v1Flyway);
        seedHistoricalLocalData(v1Source);
        assertThat(ManagedSchema.schemaVersion(v1Source, v1Chain, v1Tables)).isEqualTo(1);
        assertThat(Files.exists(dataDir.resolve("database").resolve("managed.mv.db"))).isTrue();

        // Drives freshManagedSchema (deriving expected tables from the chain, not a hand-built table set).
        List<ManagedSchema.MigrationScript> v2Chain = v2MigrationChain();
        Set<String> v2Tables = ManagedSchema.canonicalTargetTables(v2Chain);
        DataSource v2Source = fileH2DataSource(dataDir);
        Flyway v2Flyway =
                Flyway.configure()
                        .dataSource(v2Source)
                        .locations("filesystem:" + v2MigrationsDir.toAbsolutePath())
                        .load();
        strategyFactory.freshManagedSchema(v2Source, v2Chain).migrate(v2Flyway);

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
                                "SELECT parts_json FROM ma_message WHERE item_id = 'msg-v1'",
                                String.class))
                .isEqualTo("[{\"type\":\"text\",\"text\":\"hello from v1\"}]");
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

        // V2 CHECK constraint exists in INFORMATION_SCHEMA and rejects 129 chars with SQLState 23513
        // (column width is VARCHAR(200), so width alone cannot satisfy this assertion).
        assertThat(
                        jdbc.queryForObject(
                                "SELECT COUNT(*) FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS"
                                        + " WHERE LOWER(TABLE_NAME) = 'ma_session'"
                                        + " AND LOWER(CONSTRAINT_NAME) = 'ck_ma_session_local_note'"
                                        + " AND CONSTRAINT_TYPE = 'CHECK'",
                                Integer.class))
                .isEqualTo(1);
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
                .isInstanceOf(SQLException.class)
                .extracting(error -> ((SQLException) error).getSQLState())
                .isEqualTo("23513");

        // Restarting on V2 is idempotent and leaves flyway_schema_history unchanged.
        var historyBeforeRestart =
                jdbc.queryForList(
                        "SELECT installed_rank, version, type, success FROM flyway_schema_history"
                                + " ORDER BY installed_rank");
        strategyFactory.freshManagedSchema(v2Source, v2Chain).migrate(v2Flyway);
        assertThat(
                        jdbc.queryForList(
                                "SELECT installed_rank, version, type, success FROM flyway_schema_history"
                                        + " ORDER BY installed_rank"))
                .isEqualTo(historyBeforeRestart);
    }

    @Test
    void baselinesBrokerInitializedV2CatalogAtLatestVersionWithoutReapplyingV2(@TempDir Path tempDir)
            throws Exception {
        Path dataDir = prepareLocalDataDir(tempDir);
        Path v2MigrationsDir =
                writeMigrationDirectory(tempDir.resolve("migrations-v2"), ManagedSchema.ddl(), V2_SQL);
        DataSource source = fileH2DataSource(dataDir);
        List<ManagedSchema.MigrationScript> v2Chain = v2MigrationChain();
        Set<String> v2Tables = ManagedSchema.canonicalTargetTables(v2Chain);

        // Broker initialized the complete V1+V2 schema directly without flyway_schema_history.
        ManagedSchema.initialize(source, v2Chain, v2Tables);
        seedHistoricalLocalData(source);
        JdbcTemplate jdbc = new JdbcTemplate(source);
        jdbc.update("UPDATE ma_session SET local_note = 'broker-seed' WHERE session_id = 'sess-v1'");

        var strategyFactory = new ManagedSchemaConfiguration();
        Flyway v2Flyway =
                Flyway.configure()
                        .dataSource(source)
                        .locations("filesystem:" + v2MigrationsDir.toAbsolutePath())
                        .load();
        strategyFactory.freshManagedSchema(source, v2Chain).migrate(v2Flyway);

        assertThat(
                        jdbc.queryForList(
                                "SELECT version FROM flyway_schema_history WHERE type = 'BASELINE'",
                                String.class))
                .containsExactly("2");
        assertThat(
                        jdbc.queryForList(
                                "SELECT version FROM flyway_schema_history WHERE type = 'SQL'",
                                String.class))
                .isEmpty();
        assertThat(
                        jdbc.queryForObject(
                                "SELECT local_note FROM ma_session WHERE session_id = 'sess-v1'",
                                String.class))
                .isEqualTo("broker-seed");
        assertThat(ManagedSchema.schemaVersion(source, v2Chain, v2Tables)).isEqualTo(2);

        // Subsequent V3 migration on top of the Broker-baselined V2 catalog must validate
        // the full V1+V2 applied prefix (not just V2 alone) and apply V3 cleanly.
        String v3Sql = "ALTER TABLE ma_session ADD COLUMN local_tag VARCHAR(64) NULL;\n";
        Files.writeString(
                v2MigrationsDir.resolve("V3__add_local_tag.sql"),
                v3Sql,
                StandardCharsets.UTF_8);
        List<ManagedSchema.MigrationScript> v3Chain =
                List.of(
                        v2Chain.get(0),
                        v2Chain.get(1),
                        new ManagedSchema.MigrationScript("3", "V3__add_local_tag.sql", v3Sql));
        Set<String> v3Tables = ManagedSchema.canonicalTargetTables(v3Chain);
        Flyway v3Flyway =
                Flyway.configure()
                        .dataSource(source)
                        .locations("filesystem:" + v2MigrationsDir.toAbsolutePath())
                        .load();
        strategyFactory.freshManagedSchema(source, v3Chain).migrate(v3Flyway);
        assertThat(ManagedSchema.schemaVersion(source, v3Chain, v3Tables)).isEqualTo(3);
        assertThat(
                        jdbc.queryForObject(
                                "SELECT local_note FROM ma_session WHERE session_id = 'sess-v1'",
                                String.class))
                .isEqualTo("broker-seed");
    }

    @Test
    void refusesTamperedV1BaselineBeforeExecutingV2AndPreservesExistingData(
            @TempDir Path tempDir) throws Exception {
        Path dataDir = prepareLocalDataDir(tempDir);
        Path v1Dir = writeV1OnlyDirectory(tempDir.resolve("migrations-v1-tamper"), ManagedSchema.ddl());
        DataSource source = fileH2DataSource(dataDir);
        var strategyFactory = new ManagedSchemaConfiguration();
        Flyway v1Flyway =
                Flyway.configure()
                        .dataSource(source)
                        .locations("filesystem:" + v1Dir.toAbsolutePath())
                        .load();
        strategyFactory.freshManagedSchema(source, v1MigrationChain()).migrate(v1Flyway);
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
                                        .freshManagedSchema(source, tamperedChain)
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
        Path v1Dir = writeV1OnlyDirectory(tempDir.resolve("migrations-v1-corrupt"), ManagedSchema.ddl());
        DataSource source = fileH2DataSource(dataDir);
        var strategyFactory = new ManagedSchemaConfiguration();
        Flyway v1Flyway =
                Flyway.configure()
                        .dataSource(source)
                        .locations("filesystem:" + v1Dir.toAbsolutePath())
                        .load();
        strategyFactory.freshManagedSchema(source, v1MigrationChain()).migrate(v1Flyway);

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
                                        .freshManagedSchema(source, v2MigrationChain())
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
    void refusesForeignViewExtraManagedTableAndInvalidHistoryBeforeInvokingFlyway(
            @TempDir Path tempDir) throws Exception {
        // 1. Foreign non-ma_ table with forged history
        Path foreignDir = prepareLocalDataDir(tempDir.resolve("foreign"));
        DataSource foreignSource = fileH2DataSource(foreignDir);
        seedHistoryTable(foreignSource, "1");
        new JdbcTemplate(foreignSource).execute("CREATE TABLE foreign_data (id INT PRIMARY KEY)");
        Flyway foreignFlyway = mock(Flyway.class);
        assertThatThrownBy(
                        () ->
                                new ManagedSchemaConfiguration()
                                        .freshManagedSchema(foreignSource)
                                        .migrate(foreignFlyway))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("Managed schema validation failed");
        verifyNoInteractions(foreignFlyway);

        // 2. View inside catalog with history
        Path viewDir = prepareLocalDataDir(tempDir.resolve("view"));
        DataSource viewSource = fileH2DataSource(viewDir);
        seedHistoryTable(viewSource, "1");
        new JdbcTemplate(viewSource).execute("CREATE VIEW v_unexpected AS SELECT 1 AS id");
        Flyway viewFlyway = mock(Flyway.class);
        assertThatThrownBy(
                        () ->
                                new ManagedSchemaConfiguration()
                                        .freshManagedSchema(viewSource)
                                        .migrate(viewFlyway))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("Managed schema validation failed");
        verifyNoInteractions(viewFlyway);

        // 3. Unexpected ma_ table with history
        Path extraDir = prepareLocalDataDir(tempDir.resolve("extra-ma"));
        DataSource extraSource = fileH2DataSource(extraDir);
        seedHistoryTable(extraSource, "1");
        new JdbcTemplate(extraSource)
                .execute("CREATE TABLE ma_unexpected_extra (id INT PRIMARY KEY)");
        Flyway extraFlyway = mock(Flyway.class);
        assertThatThrownBy(
                        () ->
                                new ManagedSchemaConfiguration()
                                        .freshManagedSchema(extraSource)
                                        .migrate(extraFlyway))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("Managed schema validation failed");
        verifyNoInteractions(extraFlyway);

        // 4. Invalid history version string
        Path badVerDir = prepareLocalDataDir(tempDir.resolve("bad-ver"));
        DataSource badVerSource = fileH2DataSource(badVerDir);
        seedHistoryTable(badVerSource, "not-a-version");
        new JdbcTemplate(badVerSource).execute("CREATE TABLE ma_session (id INT PRIMARY KEY)");
        Flyway badVerFlyway = mock(Flyway.class);
        assertThatThrownBy(
                        () ->
                                new ManagedSchemaConfiguration()
                                        .freshManagedSchema(badVerSource)
                                        .migrate(badVerFlyway))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("Managed schema validation failed");
        verifyNoInteractions(badVerFlyway);
    }

    @Test
    void enforcesFrozenV1TableContractTripwireInsideCanonicalTargetTables() {
        List<ManagedSchema.MigrationScript> brokenV1 =
                List.of(
                        new ManagedSchema.MigrationScript(
                                "1",
                                "V1__managed_schema.sql",
                                "CREATE TABLE ma_session (id INT NOT NULL PRIMARY KEY) ENGINE=InnoDB;"));
        assertThatThrownBy(() -> ManagedSchema.canonicalTargetTables(brokenV1))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("ManagedSchemaContract.TABLES");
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
        strategyFactory.freshManagedSchema(source, v2MigrationChain()).migrate(v2Flyway);

        // Simulate booting an older distribution that only ships V1 against the V2 H2 database.
        Path v1OnlyDir = writeV1OnlyDirectory(tempDir.resolve("migrations-v1-older"), ManagedSchema.ddl());
        Flyway v1OnlyFlyway =
                Flyway.configure()
                        .dataSource(source)
                        .locations("filesystem:" + v1OnlyDir.toAbsolutePath())
                        .load();
        assertThatThrownBy(
                        () ->
                                strategyFactory
                                        .freshManagedSchema(source, v1MigrationChain())
                                        .migrate(v1OnlyFlyway))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Database schema version 2 is newer than or unsupported");
    }

    private static Path writeV1OnlyDirectory(Path dir, String v1Sql) throws Exception {
        Files.createDirectories(dir);
        Files.writeString(dir.resolve("V1__managed_schema.sql"), v1Sql, StandardCharsets.UTF_8);
        return dir;
    }

    private static List<ManagedSchema.MigrationScript> v1MigrationChain() {
        return List.of(
                new ManagedSchema.MigrationScript("1", "V1__managed_schema.sql", ManagedSchema.ddl()));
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

    private static void seedHistoryTable(DataSource source, String version) {
        JdbcTemplate jdbc = new JdbcTemplate(source);
        jdbc.execute(
                "CREATE TABLE flyway_schema_history ("
                        + "installed_rank INT PRIMARY KEY,"
                        + "version VARCHAR(50),"
                        + "success BOOLEAN NOT NULL)");
        jdbc.update("INSERT INTO flyway_schema_history VALUES (1, ?, TRUE)", version);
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
                "INSERT INTO ma_message (tenant_id, session_id, item_id, turn_id, item_type,"
                        + " item_role, item_status, attributes_json, first_sequence, last_sequence,"
                        + " gmt_create, gmt_modified, revision, parts_json)"
                        + " VALUES ('local', 'sess-v1', 'msg-v1', 'turn-v1', 'MESSAGE', 'USER',"
                        + " 'COMPLETED', '{}', 1, 1, 1000, 1000, 1,"
                        + " '[{\"type\":\"text\",\"text\":\"hello from v1\"}]')");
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
