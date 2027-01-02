package com.alibaba.qwen.code.runtimebroker.managedschema;

import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.net.URL;
import java.net.URLClassLoader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.SQLException;
import java.util.List;
import java.util.Set;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class ManagedSchemaIncrementalDdlTest {
    private static final String BASE_TABLE = """
            CREATE TABLE t_demo (
                id VARCHAR(64) NOT NULL PRIMARY KEY,
                name VARCHAR(32) NULL,
                note VARCHAR(64) NULL,
                CONSTRAINT uk_demo_note UNIQUE (note),
                CONSTRAINT ck_demo CHECK (name IS NULL OR CHAR_LENGTH(name) <= 32)
            ) ENGINE=InnoDB;
            """;

    @Test
    void foldsIncrementalAlterAndIndexChanges() throws Exception {
        var parsed = ManagedSchemaDdlParser.parse(List.of(BASE_TABLE, """
                ALTER TABLE t_demo ADD COLUMN extra VARCHAR(128) NULL AFTER name;
                ALTER TABLE t_demo MODIFY COLUMN name VARCHAR(64) NOT NULL FIRST;
                ALTER TABLE t_demo ADD CONSTRAINT ck_extra CHECK (extra IS NULL OR CHAR_LENGTH(extra) <= 128);
                ALTER TABLE t_demo ADD UNIQUE KEY uk_name (name);
                ALTER TABLE t_demo DROP CONSTRAINT uk_demo_note;
                CREATE UNIQUE INDEX idx_extra ON t_demo (extra);
                CREATE INDEX idx_name_extra ON t_demo (name, extra);
                DROP INDEX idx_name_extra ON t_demo;
                ALTER TABLE t_demo DROP INDEX idx_extra;
                ALTER TABLE t_demo DROP CONSTRAINT ck_extra;
                ALTER TABLE t_demo DROP COLUMN note;
                UPDATE t_demo SET name = 'x';
                INSERT INTO t_demo (id, name) VALUES ('1', 'a');
                DELETE FROM t_demo WHERE id = '1';
                """));
        var table = parsed.tables().get("t_demo");
        assertThat(table).isNotNull();
        assertThat(table.columns())
                .extracting(ManagedSchemaDdlParser.ColumnSpec::name)
                .containsExactly("id", "name", "extra");
        assertThat(table.columns())
                .anyMatch(column -> column.name().equals("name") && column.length() == 64 && column.notNull());
        assertThat(table.columns())
                .anyMatch(column -> column.name().equals("extra") && column.length() == 128);
        assertThat(table.checks())
                .extracting(ManagedSchemaDdlParser.CheckSpec::name)
                .containsExactly("ck_demo");
        assertThat(table.uniqueKeys())
                .containsExactly(new ManagedSchemaDdlParser.UniqueKeySpec("uk_name", List.of("name")));
        assertThat(parsed.indexes()).isEmpty();
    }

    @Test
    void foldsDropConstraintDropColumnChangeColumnAndMatchesLiveH2Catalog() throws Exception {
        String v1 = """
                CREATE TABLE ma_alter_witness (
                    id VARCHAR(32) NOT NULL,
                    code VARCHAR(32) NOT NULL,
                    old_title VARCHAR(32) NOT NULL,
                    temp_tag VARCHAR(32) NULL,
                    CONSTRAINT pk_alter_witness PRIMARY KEY (id),
                    CONSTRAINT uk_alter_code UNIQUE (code),
                    CONSTRAINT uk_alter_title UNIQUE (old_title),
                    CONSTRAINT uk_alter_temp UNIQUE (temp_tag),
                    CONSTRAINT ck_alter_title CHECK (CHAR_LENGTH(old_title) > 0)
                ) ENGINE=InnoDB;
                CREATE INDEX idx_alter_title ON ma_alter_witness (old_title);
                CREATE INDEX idx_alter_temp ON ma_alter_witness (temp_tag);
                """;
        String v2 = """
                ALTER TABLE ma_alter_witness DROP CONSTRAINT uk_alter_code;
                ALTER TABLE ma_alter_witness CHANGE COLUMN old_title new_title VARCHAR(32) NOT NULL;
                ALTER TABLE ma_alter_witness MODIFY COLUMN new_title VARCHAR(64) NOT NULL;
                ALTER TABLE ma_alter_witness DROP COLUMN temp_tag;
                ALTER TABLE ma_alter_witness ADD CONSTRAINT ck_alter_new_len CHECK (CHAR_LENGTH(new_title) <= 64);
                """;
        var parsed = ManagedSchemaDdlParser.parse(List.of(v1, v2));
        var table = parsed.tables().get("ma_alter_witness");
        assertThat(table).isNotNull();
        assertThat(table.columns())
                .extracting(ManagedSchemaDdlParser.ColumnSpec::name)
                .containsExactly("id", "code", "new_title");
        assertThat(table.uniqueKeys())
                .containsExactly(new ManagedSchemaDdlParser.UniqueKeySpec("uk_alter_title", List.of("new_title")));
        assertThat(table.checks())
                .extracting(ManagedSchemaDdlParser.CheckSpec::name)
                .containsExactly("ck_alter_title", "ck_alter_new_len");
        assertThat(table.checks().getFirst().expression()).contains("new_title").doesNotContain("old_title");
        assertThat(parsed.indexes())
                .extracting(ManagedSchemaDdlParser.IndexSpec::name, ManagedSchemaDdlParser.IndexSpec::columns)
                .containsExactly(org.assertj.core.groups.Tuple.tuple("idx_alter_title", List.of("new_title")));

        JdbcDataSource source = new JdbcDataSource();
        source.setURL(
                "jdbc:h2:mem:alter-catalog-"
                        + UUID.randomUUID()
                        + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        try (Connection connection = source.getConnection();
                var stmt = connection.createStatement()) {
            for (String script : List.of(v1, v2)) {
                for (String sql : ManagedSchemaDdlParser.splitStatements(script)) {
                    if (!sql.isBlank()) {
                        stmt.execute(sql);
                    }
                }
            }
            ManagedSchemaCatalog.validate(connection, parsed, Set.of("ma_alter_witness"), false);
        }
    }

    @Test
    void honorsIfExistsAndIfNotExistsModifiersWithoutThrowing() throws Exception {
        var parsed = ManagedSchemaDdlParser.parse(List.of(BASE_TABLE, """
                CREATE TABLE IF NOT EXISTS t_demo (
                    id VARCHAR(64) NOT NULL PRIMARY KEY
                ) ENGINE=InnoDB;
                CREATE INDEX idx_name ON t_demo (name);
                CREATE INDEX IF NOT EXISTS idx_name ON t_demo (name);
                ALTER TABLE t_demo ADD COLUMN IF NOT EXISTS name VARCHAR(32) NULL;
                ALTER TABLE t_demo DROP COLUMN IF EXISTS absent_column;
                ALTER TABLE t_demo DROP CONSTRAINT IF EXISTS absent_constraint;
                ALTER TABLE t_demo DROP INDEX IF EXISTS absent_index;
                DROP INDEX IF EXISTS absent_index ON t_demo;
                """));
        var table = parsed.tables().get("t_demo");
        assertThat(table.columns())
                .extracting(ManagedSchemaDdlParser.ColumnSpec::name)
                .containsExactly("id", "name", "note");
        assertThat(parsed.indexes())
                .extracting(ManagedSchemaDdlParser.IndexSpec::name)
                .containsExactly("idx_name");
    }

    @Test
    void foldsPrimaryAndUnnamedUniqueKeyChanges() throws Exception {
        String plainTable = """
                CREATE TABLE t_pk (
                    id VARCHAR(8) NOT NULL,
                    name VARCHAR(8) NULL
                ) ENGINE=InnoDB;
                """;
        var parsed = ManagedSchemaDdlParser.parse(List.of(plainTable, """
                ALTER TABLE t_pk ADD COLUMN extra VARCHAR(8) NULL;
                ALTER TABLE t_pk ADD PRIMARY KEY (id);
                ALTER TABLE t_pk ADD UNIQUE (name, extra);
                """));
        var table = parsed.tables().get("t_pk");
        assertThat(table.primaryKey()).containsExactly("id");
        assertThat(table.uniqueKeys())
                .containsExactly(new ManagedSchemaDdlParser.UniqueKeySpec(null, List.of("name", "extra")));
    }

    @Test
    void foldsTextColumnCreationAndNarrowingWhilePreservingChecksAndValidatesOnH2() throws Exception {
        String v1 = """
                CREATE TABLE ma_text_probe (
                    id VARCHAR(32) NOT NULL,
                    inline_text TEXT NULL COMMENT 'Bounded inline text.',
                    rules_json LONGTEXT NULL COMMENT 'Bounded rules JSON.',
                    env_json LONGTEXT NULL COMMENT 'Bounded env JSON.',
                    CONSTRAINT pk_text_probe PRIMARY KEY (id),
                    CONSTRAINT ck_text_probe_rules CHECK (rules_json IS NULL OR OCTET_LENGTH(rules_json) <= 8192)
                ) ENGINE=InnoDB;
                """;
        String v2 = """
                ALTER TABLE ma_text_probe
                    MODIFY COLUMN rules_json TEXT NULL COMMENT 'Bounded rules JSON.';
                ALTER TABLE ma_text_probe
                    MODIFY COLUMN env_json TEXT NULL COMMENT 'Bounded env JSON.';
                """;
        var parsed = ManagedSchemaDdlParser.parse(List.of(v1, v2));
        var table = parsed.tables().get("ma_text_probe");
        assertThat(table).isNotNull();
        assertThat(table.columns())
                .extracting(
                        ManagedSchemaDdlParser.ColumnSpec::name,
                        ManagedSchemaDdlParser.ColumnSpec::type,
                        ManagedSchemaDdlParser.ColumnSpec::notNull)
                .containsExactly(
                        org.assertj.core.groups.Tuple.tuple("id", "VARCHAR", true),
                        org.assertj.core.groups.Tuple.tuple("inline_text", "TEXT", false),
                        org.assertj.core.groups.Tuple.tuple("rules_json", "TEXT", false),
                        org.assertj.core.groups.Tuple.tuple("env_json", "TEXT", false));
        assertThat(table.checks())
                .extracting(ManagedSchemaDdlParser.CheckSpec::name)
                .containsExactly("ck_text_probe_rules");

        JdbcDataSource source = new JdbcDataSource();
        source.setURL(
                "jdbc:h2:mem:text-narrow-"
                        + UUID.randomUUID()
                        + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        try (Connection connection = source.getConnection();
                var stmt = connection.createStatement()) {
            for (String script : List.of(v1, v2)) {
                for (String sql : ManagedSchemaDdlParser.splitStatements(script)) {
                    if (!sql.isBlank()) {
                        stmt.execute(sql);
                    }
                }
            }
            ManagedSchemaCatalog.validate(connection, parsed, Set.of("ma_text_probe"), false);
        }
    }

    @Test
    void discoversMigrationsRecursivelyAndCaseInsensitivelyLikeFlyway(@TempDir Path tempDir)
            throws Exception {
        Path schemaRoot = tempDir.resolve("db/managed-schema");
        Path nestedDir = schemaRoot.resolve("nested");
        Files.createDirectories(nestedDir);
        Files.writeString(
                schemaRoot.resolve("V1__managed_schema.sql"),
                ManagedSchema.ddl(),
                StandardCharsets.UTF_8);
        String v2Sql = "ALTER TABLE ma_session ADD COLUMN nested_col VARCHAR(32) NULL;\n";
        Files.writeString(
                nestedDir.resolve("V2__nested_migration.SQL"),
                v2Sql,
                StandardCharsets.UTF_8);

        try (var loader = new URLClassLoader(new URL[] {tempDir.toUri().toURL()}, null)) {
            List<ManagedSchema.MigrationScript> scripts = ManagedSchema.discoverMigrations(loader);
            assertThat(scripts)
                    .extracting(
                            ManagedSchema.MigrationScript::normalizedVersion,
                            ManagedSchema.MigrationScript::fileName)
                    .containsExactly(
                            org.assertj.core.groups.Tuple.tuple("1", "V1__managed_schema.sql"),
                            org.assertj.core.groups.Tuple.tuple("2", "V2__nested_migration.SQL"));
            assertThat(ManagedSchema.latestVersion(scripts)).isEqualTo("2");
        }

        // Duplicate version across two different subdirectories with identical filename/content must still fail.
        Files.writeString(
                schemaRoot.resolve("V2__nested_migration.SQL"),
                v2Sql,
                StandardCharsets.UTF_8);
        try (var dupLoader = new URLClassLoader(new URL[] {tempDir.toUri().toURL()}, null)) {
            assertThatThrownBy(() -> ManagedSchema.discoverMigrations(dupLoader))
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessageContaining("Duplicate Managed schema migration version 2");
        }
    }

    @Test
    void enforcesFrozenV1DigestAtDiscoveryAndDuplicateIndexRejection(@TempDir Path tempDir)
            throws Exception {
        assertThat(ManagedSchema.baselineDigest()).isEqualTo(ManagedSchema.FROZEN_V1_SHA256);
        ManagedSchema.requireFrozenBaseline(ManagedSchema.migrations());
        Files.createDirectories(tempDir.resolve("db/managed-schema"));
        Files.writeString(
                tempDir.resolve("db/managed-schema/V1__managed_schema.sql"),
                ManagedSchema.ddl() + "\n-- tampered discovery\n",
                StandardCharsets.UTF_8);
        try (var tamperedLoader =
                new URLClassLoader(new URL[] {tempDir.toUri().toURL()}, null)) {
            assertThatThrownBy(() -> ManagedSchema.discoverMigrations(tamperedLoader))
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessageContaining("Frozen V1 Managed schema baseline digest mismatch");
        }
        assertThatThrownBy(
                        () ->
                                ManagedSchema.requireFrozenBaseline(
                                        List.of(
                                                new ManagedSchema.MigrationScript(
                                                        "1",
                                                        "V1__managed_schema.sql",
                                                        ManagedSchema.ddl() + "\n-- tamper\n"))))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Frozen V1 Managed schema baseline digest mismatch");

        var duplicateIndexError =
                org.assertj.core.api.Assertions.catchThrowable(
                        () ->
                                ManagedSchemaDdlParser.parse(
                                        List.of(
                                                BASE_TABLE,
                                                "CREATE INDEX idx_name ON t_demo (name);",
                                                "CREATE INDEX idx_name ON t_demo (name);")));
        assertThat(duplicateIndexError)
                .isInstanceOf(SQLException.class)
                .hasMessageContaining("Canonical DDL repeats index: t_demo.idx_name");
    }

    @Test
    void rejectsUnknownOrUnsupportedIncrementalDdl() {
        for (String invalid : new String[] {
                "ALTER TABLE unknown_table ADD COLUMN x VARCHAR(8) NULL;",
                "ALTER TABLE t_demo ADD COLUMN id VARCHAR(64) NULL;",
                "ALTER TABLE t_demo ADD PRIMARY KEY (name);",
                "ALTER TABLE t_demo CHANGE COLUMN note name VARCHAR(64) NULL;",
                "ALTER TABLE t_demo DROP COLUMN nope;",
                "ALTER TABLE t_demo DROP CONSTRAINT nope;",
                "ALTER TABLE t_demo ADD CHECK (name IS NOT NULL);",
                "DROP INDEX nope ON t_demo;",
                "ALTER TABLE t_demo MODIFY COLUMN nope VARCHAR(8) NULL;",
                "ALTER TABLE t_demo ADD COLUMN x DECIMAL(10,2) NULL;",
                "TRUNCATE TABLE t_demo;"
        }) {
            assertThatThrownBy(() -> ManagedSchemaDdlParser.parse(List.of(BASE_TABLE, invalid)))
                    .as(invalid)
                    .isInstanceOf(SQLException.class);
        }
        assertThatThrownBy(() -> ManagedSchemaDdlParser.parse(List.of(BASE_TABLE, BASE_TABLE)))
                .isInstanceOf(SQLException.class);
        assertThatThrownBy(() -> ManagedSchemaDdlParser.parse(
                        List.of("CREATE TABLE t_x (id VARCHAR(8) NOT NULL, CHECK (id <> '')) ENGINE=InnoDB;")))
                .isInstanceOf(SQLException.class);
        assertThatThrownBy(() -> ManagedSchemaDdlParser.parse(
                        List.of("CREATE TABLE t_x (id VARCHAR(8) NOT NULL) ENGINE=MyISAM;")))
                .isInstanceOf(SQLException.class);
    }
}
