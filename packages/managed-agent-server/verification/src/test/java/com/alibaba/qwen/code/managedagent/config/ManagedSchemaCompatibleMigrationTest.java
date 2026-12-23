package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.flywaydb.core.Flyway;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/** The shipped distribution stands in for an older build facing a database a newer build migrated. */
class ManagedSchemaCompatibleMigrationTest {
    static final int NEXT_VERSION = Integer.parseInt(ManagedSchema.latestVersion()) + 1;
    static final int FOLLOWING_VERSION = NEXT_VERSION + 1;
    static final String COMPATIBLE_NEXT = "V" + NEXT_VERSION + "__compat_add_turn_note.sql";
    static final String NEXT_SQL =
            """
            ALTER TABLE ma_turn ADD COLUMN turn_note VARCHAR(64) NULL;

            ALTER TABLE ma_turn ADD COLUMN note_revision BIGINT NOT NULL DEFAULT 0;

            CREATE INDEX idx_ma_turn_turn_note ON ma_turn (tenant_id, turn_note);

            CREATE TABLE ma_turn_note (
                note_id VARCHAR(64) NOT NULL,
                gmt_create BIGINT UNSIGNED NOT NULL,
                PRIMARY KEY (note_id)
            ) ENGINE=InnoDB;
            """;
    static final String REQUIRED_COLUMN_NEXT =
            "V" + NEXT_VERSION + "__compat_add_required_note.sql";
    static final String REQUIRED_COLUMN_SQL =
            "ALTER TABLE ma_turn ADD COLUMN required_note VARCHAR(64) NOT NULL;\n";
    static final String LITERAL_NULL_DEFAULT_NEXT =
            "V" + NEXT_VERSION + "__compat_add_literal_null_note.sql";
    static final String LITERAL_NULL_DEFAULT_SQL =
            "ALTER TABLE ma_turn ADD COLUMN literal_note VARCHAR(64) NOT NULL DEFAULT 'NULL';\n";
    static final String DROPPED_COLUMN_NEXT =
            "V" + NEXT_VERSION + "__compat_drop_turn_column.sql";
    static final String DROPPED_COLUMN_SQL =
            "ALTER TABLE ma_turn DROP COLUMN payload_digest;\n";

    @Test
    void shippedDistributionStartsOnACompatibleNewerSchemaWithoutMigrating(@TempDir Path tempDir)
            throws Exception {
        DataSource source = source();
        applyNewer(source, tempDir, Map.of(COMPATIBLE_NEXT, NEXT_SQL));
        var history = history(source);

        startShipped(source);
        ManagedSchema.initialize(source);
        ManagedSchema.validate(source);

        assertThat(history(source)).isEqualTo(history);
        assertWritesStillSucceed(source);
    }

    @Test
    void refusesTheSameNewerMigrationWithoutTheCompatibleMarker(@TempDir Path tempDir)
            throws Exception {
        DataSource source = source();
        applyNewer(source, tempDir, Map.of("V" + NEXT_VERSION + "__add_turn_note.sql", NEXT_SQL));

        assertThatThrownBy(() -> startShipped(source))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining(
                        "Database schema version " + NEXT_VERSION + " is newer than or unsupported");
        assertThatThrownBy(() -> ManagedSchema.validate(source))
                .isInstanceOf(IllegalStateException.class);
    }

    @Test
    void refusesACompatibleMigrationThatDidNotSucceed(@TempDir Path tempDir) throws Exception {
        DataSource source = source();
        applyNewer(source, tempDir, Map.of(COMPATIBLE_NEXT, NEXT_SQL));
        new JdbcTemplate(source).update(
                "UPDATE flyway_schema_history SET success = FALSE WHERE version = ?",
                String.valueOf(NEXT_VERSION));

        assertThatThrownBy(() -> startShipped(source))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("Managed schema validation failed");
        assertThatThrownBy(() -> ManagedSchema.validate(source))
                .isInstanceOf(IllegalStateException.class);
    }

    @Test
    void refusesACompatibleMigrationFollowedByAnUnmarkedOne(@TempDir Path tempDir)
            throws Exception {
        DataSource source = source();
        var migrations = new LinkedHashMap<String, String>();
        migrations.put(COMPATIBLE_NEXT, NEXT_SQL);
        migrations.put(
                "V" + FOLLOWING_VERSION + "__add_turn_flag.sql",
                "ALTER TABLE ma_turn ADD COLUMN turn_flag INT NULL;\n");
        applyNewer(source, tempDir, migrations);

        assertThatThrownBy(() -> startShipped(source))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining(
                        "Database schema version " + NEXT_VERSION + " is newer than or unsupported")
                .hasMessageContaining("only when every newer migration is marked compatible");
    }

    @Test
    void refusesACompatibleMigrationThatAddsARequiredColumnWithoutADefault(@TempDir Path tempDir)
            throws Exception {
        DataSource source = source();
        applyNewer(source, tempDir, Map.of(REQUIRED_COLUMN_NEXT, REQUIRED_COLUMN_SQL));

        assertRequiredColumnRefused(source);
    }

    @Test
    void refusesACompatibleMigrationThatAddsARequiredColumnWithSqlNullDefault(@TempDir Path tempDir)
            throws Exception {
        DataSource source = source();
        applyNewer(
                source,
                tempDir,
                Map.of(
                        REQUIRED_COLUMN_NEXT,
                        "ALTER TABLE ma_turn ADD COLUMN required_note VARCHAR(64) NOT NULL DEFAULT NULL;\n"));

        assertRequiredColumnRefused(source);
        assertThatThrownBy(() -> ManagedSchema.validate(source))
                .isInstanceOf(IllegalStateException.class)
                .hasRootCauseMessage(
                        "Managed schema column added by a newer migration must be nullable or have"
                                + " a default: ma_turn.required_note");
    }

    @Test
    void admitsACompatibleMigrationWithLiteralStringNullDefault(@TempDir Path tempDir)
            throws Exception {
        DataSource source = source();
        applyNewer(source, tempDir, Map.of(LITERAL_NULL_DEFAULT_NEXT, LITERAL_NULL_DEFAULT_SQL));

        assertLiteralNullDefaultAdmitted(source);
    }

    @Test
    void refusesAnUnmarkedIndexOnlyNewerMigrationOnEmbeddedPaths(@TempDir Path tempDir)
            throws Exception {
        for (String[] ddlCase :
                new String[][] {
                    {"non-unique", "CREATE INDEX idx_ma_turn_only_status ON ma_turn (status);\n"},
                    {
                        "unique",
                        "CREATE UNIQUE INDEX uk_ma_turn_only_prompt ON ma_turn (tenant_id, prompt_id);\n"
                    }
                }) {
            DataSource source = source();
            applyNewer(
                    source,
                    tempDir.resolve(ddlCase[0]),
                    Map.of("V" + NEXT_VERSION + "__add_turn_index.sql", ddlCase[1]));

            assertThatThrownBy(() -> startShipped(source))
                    .as(ddlCase[0] + " flyway")
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessageContaining(
                            "Database schema version "
                                    + NEXT_VERSION
                                    + " is newer than or unsupported");
            assertThatThrownBy(() -> ManagedSchema.initialize(source))
                    .as(ddlCase[0] + " initialize")
                    .isInstanceOf(IllegalStateException.class)
                    .hasRootCauseMessage(
                            "Database schema version "
                                    + NEXT_VERSION
                                    + " is newer than or unsupported by this server"
                                    + " distribution (latest supported: "
                                    + ManagedSchema.latestVersion()
                                    + "); an older distribution starts only when every newer"
                                    + " migration is marked compatible");
            assertThatThrownBy(() -> ManagedSchema.validate(source))
                    .as(ddlCase[0] + " validate")
                    .isInstanceOf(IllegalStateException.class)
                    .hasRootCauseMessage(
                            "Database schema version "
                                    + NEXT_VERSION
                                    + " is newer than or unsupported by this server"
                                    + " distribution (latest supported: "
                                    + ManagedSchema.latestVersion()
                                    + "); an older distribution starts only when every newer"
                                    + " migration is marked compatible");
        }
    }

    @Test
    void refusesACompatibleMigrationThatAddsANonManagedTable(@TempDir Path tempDir) throws Exception {
        DataSource source = source();
        String rogueTableSql =
                """
                CREATE TABLE rogue_turn_note (
                    note_id VARCHAR(64) NOT NULL,
                    PRIMARY KEY (note_id)
                ) ENGINE=InnoDB;
                """;
        applyNewer(
                source,
                tempDir,
                Map.of("V" + NEXT_VERSION + "__compat_add_rogue_table.sql", rogueTableSql));

        assertThatThrownBy(() -> startShipped(source))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("Managed schema validation failed");
        assertThatThrownBy(() -> ManagedSchema.initialize(source))
                .isInstanceOf(IllegalStateException.class)
                .rootCause()
                .hasMessageContaining("only newer ma_ tables")
                .hasMessageContaining("rogue_turn_note");
        assertThatThrownBy(() -> ManagedSchema.validate(source))
                .isInstanceOf(IllegalStateException.class)
                .rootCause()
                .hasMessageContaining("only newer ma_ tables")
                .hasMessageContaining("rogue_turn_note");
    }

    @Test
    void refusesACompatibleMigrationThatDamagesShippedStructure(@TempDir Path tempDir)
            throws Exception {
        DataSource droppedColumnSource = source();
        applyNewerWithFlywayOnly(
                droppedColumnSource,
                tempDir.resolve("drop-column"),
                Map.of(DROPPED_COLUMN_NEXT, DROPPED_COLUMN_SQL));
        assertDroppedColumnRefused(droppedColumnSource);

        DataSource droppedTableSource = source();
        applyNewerWithFlywayOnly(
                droppedTableSource,
                tempDir.resolve("drop-table"),
                Map.of(
                        "V" + NEXT_VERSION + "__compat_drop_public_event.sql",
                        "DROP TABLE ma_public_event;\n"));
        assertThatThrownBy(() -> startShipped(droppedTableSource))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("Managed schema validation failed")
                .rootCause()
                .hasMessageContaining("target tables and only newer ma_ tables");
        assertThatThrownBy(() -> ManagedSchema.initialize(droppedTableSource))
                .isInstanceOf(IllegalStateException.class)
                .rootCause()
                .hasMessageContaining("target tables and only newer ma_ tables");
        assertThatThrownBy(() -> ManagedSchema.validate(droppedTableSource))
                .isInstanceOf(IllegalStateException.class)
                .rootCause()
                .hasMessageContaining("target tables and only newer ma_ tables");
    }

    @Test
    void ignoresFlywaySchemaCreationRowAndRefusesUnrecognizedRepeatableMigration(
            @TempDir Path tempDir) throws Exception {
        DataSource source = source();
        applyNewer(source, tempDir, Map.of(COMPATIBLE_NEXT, NEXT_SQL));
        JdbcTemplate jdbc = new JdbcTemplate(source);
        jdbc.update(
                "INSERT INTO flyway_schema_history (installed_rank, version, description, type,"
                        + " script, checksum, installed_by, execution_time, success)"
                        + " VALUES (0, NULL, '<< Flyway Schema Creation >>', 'SCHEMA', 'PUBLIC',"
                        + " NULL, 'test', 0, TRUE)");

        startShipped(source);
        ManagedSchema.initialize(source);
        ManagedSchema.validate(source);

        jdbc.update(
                "INSERT INTO flyway_schema_history (installed_rank, version, description, type,"
                        + " script, checksum, installed_by, execution_time, success)"
                        + " VALUES (99, NULL, 'compat add extra view', 'SQL',"
                        + " 'R__compat_add_extra_view.sql', 0, 'test', 0, TRUE)");

        assertThatThrownBy(() -> startShipped(source))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("Managed schema validation failed")
                .rootCause()
                .hasMessageContaining("unsupported versionless migration");
        assertThatThrownBy(() -> ManagedSchema.initialize(source))
                .isInstanceOf(IllegalStateException.class)
                .rootCause()
                .hasMessageContaining("unsupported versionless migration");
        assertThatThrownBy(() -> ManagedSchema.validate(source))
                .isInstanceOf(IllegalStateException.class)
                .rootCause()
                .hasMessageContaining("unsupported versionless migration");
    }

    @Test
    void refusesMissingShippedMigrationEvenWhenNewerMigrationIsCompatible(@TempDir Path tempDir)
            throws Exception {
        DataSource source = source();
        applyNewer(source, tempDir.resolve("applied"), Map.of(COMPATIBLE_NEXT, NEXT_SQL));

        List<ManagedSchema.MigrationScript> shipped = ManagedSchema.migrations();
        ManagedSchema.MigrationScript omitted = shipped.get(shipped.size() - 2);
        Path partialDir = Files.createDirectories(tempDir.resolve("missing-shipped"));
        for (ManagedSchema.MigrationScript script : shipped) {
            if (!script.equals(omitted)) {
                Files.writeString(
                        partialDir.resolve(script.fileName()),
                        script.sql(),
                        StandardCharsets.UTF_8);
            }
        }
        Flyway flyway =
                Flyway.configure()
                        .dataSource(source)
                        .locations("filesystem:" + partialDir.toAbsolutePath())
                        .load();

        assertThatThrownBy(() -> new ManagedSchemaConfiguration().freshManagedSchema(source).migrate(flyway))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining(
                        "Database schema version "
                                + omitted.normalizedVersion()
                                + " is newer than or unsupported");
    }

    @Test
    void refusesACompatibleNewerCatalogWithoutFlywayHistory() {
        DataSource source = source();
        List<ManagedSchema.MigrationScript> chain = newerChain(Map.of(COMPATIBLE_NEXT, NEXT_SQL));
        ManagedSchema.initialize(source, chain, ManagedSchema.canonicalTargetTables(chain));

        assertThatThrownBy(() -> startShipped(source))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("Managed schema validation failed");
        assertThatThrownBy(() -> ManagedSchema.initialize(source))
                .isInstanceOf(IllegalStateException.class);
    }

    @Test
    void everyShippedCompatibleMigrationKeepsThePreviousDistributionValid() {
        List<ManagedSchema.MigrationScript> shipped = ManagedSchema.migrations();
        for (int i = 1; i < shipped.size(); i++) {
            ManagedSchema.MigrationScript migration = shipped.get(i);
            if (!migration.fileName().contains("__compat_")) {
                continue;
            }
            DataSource source = source();
            Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION)
                    .target(migration.version()).load().migrate();
            List<ManagedSchema.MigrationScript> previous = shipped.subList(0, i);
            assertThatCode(() -> ManagedSchema.validate(
                            source, previous, ManagedSchema.canonicalTargetTables(previous)))
                    .as(migration.fileName())
                    .doesNotThrowAnyException();
        }
    }

    static void applyNewer(DataSource source, Path tempDir, Map<String, String> migrations)
            throws Exception {
        List<ManagedSchema.MigrationScript> chain = newerChain(migrations);
        Path dir = Files.createDirectories(tempDir.resolve("newer-migrations"));
        for (ManagedSchema.MigrationScript script : chain) {
            Files.writeString(dir.resolve(script.fileName()), script.sql(), StandardCharsets.UTF_8);
        }
        Flyway flyway = Flyway.configure().dataSource(source)
                .locations("filesystem:" + dir.toAbsolutePath()).load();
        new ManagedSchemaConfiguration()
                .migrationStrategy(source, chain, ManagedSchema.canonicalTargetTables(chain))
                .migrate(flyway);
    }

    static void applyNewerWithFlywayOnly(
            DataSource source, Path tempDir, Map<String, String> migrations) throws Exception {
        List<ManagedSchema.MigrationScript> chain = newerChain(migrations);
        Path dir = Files.createDirectories(tempDir.resolve("newer-migrations"));
        for (ManagedSchema.MigrationScript script : chain) {
            Files.writeString(dir.resolve(script.fileName()), script.sql(), StandardCharsets.UTF_8);
        }
        Flyway.configure()
                .dataSource(source)
                .locations("filesystem:" + dir.toAbsolutePath())
                .load()
                .migrate();
    }

    static void startShipped(DataSource source) {
        Flyway flyway = Flyway.configure().dataSource(source)
                .locations(ManagedSchema.FLYWAY_LOCATION).load();
        new ManagedSchemaConfiguration().freshManagedSchema(source).migrate(flyway);
    }

    static List<Map<String, Object>> history(DataSource source) {
        return new JdbcTemplate(source).queryForList(
                "SELECT installed_rank, version, description, checksum, success"
                        + " FROM flyway_schema_history ORDER BY installed_rank");
    }

    static void assertWritesStillSucceed(DataSource source) {
        JdbcTemplate jdbc = new JdbcTemplate(source);
        jdbc.update(
                "INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json,"
                        + " payload_digest, status, gmt_create, gmt_modified)"
                        + " VALUES ('local', 'sess-1', 'turn-1', 'prompt-1', '[]', 'digest-1',"
                        + " 'COMPLETED', 1000, 1000)");
        assertThat(jdbc.queryForMap("SELECT turn_note, note_revision FROM ma_turn"))
                .containsEntry("turn_note", null)
                .containsEntry("note_revision", 0L);
    }

    static void assertLiteralNullDefaultAdmitted(DataSource source) {
        startShipped(source);
        ManagedSchema.initialize(source);
        ManagedSchema.validate(source);

        JdbcTemplate jdbc = new JdbcTemplate(source);
        jdbc.update(
                "INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json,"
                        + " payload_digest, status, gmt_create, gmt_modified)"
                        + " VALUES ('local', 'sess-null', 'turn-null', 'prompt-null', '[]',"
                        + " 'digest-null', 'COMPLETED', 1000, 1000)");
        assertThat(jdbc.queryForObject(
                        "SELECT literal_note FROM ma_turn WHERE turn_id = 'turn-null'",
                        String.class))
                .isEqualTo("NULL");
    }

    static void assertRequiredColumnRefused(DataSource source) {
        String refusal = "Managed schema column added by a newer migration must be nullable or have"
                + " a default: ma_turn.required_note";
        assertThatThrownBy(() -> startShipped(source))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("Managed schema validation failed")
                .hasRootCauseMessage(refusal);
        assertThatThrownBy(() -> ManagedSchema.initialize(source))
                .isInstanceOf(IllegalStateException.class)
                .hasRootCauseMessage(refusal);
    }

    static void assertDroppedColumnRefused(DataSource source) {
        String refusal = "Managed schema column is missing: ma_turn.payload_digest";
        assertThatThrownBy(() -> startShipped(source))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("Managed schema validation failed")
                .hasRootCauseMessage(refusal);
        assertThatThrownBy(() -> ManagedSchema.initialize(source))
                .isInstanceOf(IllegalStateException.class)
                .hasRootCauseMessage(refusal);
        assertThatThrownBy(() -> ManagedSchema.validate(source))
                .isInstanceOf(IllegalStateException.class)
                .hasRootCauseMessage(refusal);
    }

    private static List<ManagedSchema.MigrationScript> newerChain(Map<String, String> migrations) {
        List<ManagedSchema.MigrationScript> chain = new ArrayList<>(ManagedSchema.migrations());
        migrations.forEach((file, sql) -> chain.add(
                new ManagedSchema.MigrationScript(file.substring(1, file.indexOf("__")), file, sql)));
        return chain;
    }

    private static DataSource source() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:managed-schema-compatible-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        return source;
    }
}
