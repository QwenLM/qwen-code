package com.alibaba.qwen.code.runtimebroker.managedschema;

import org.junit.jupiter.api.Test;

import java.sql.SQLException;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class ManagedSchemaIncrementalDdlTest {
    private static final String BASE_TABLE = """
            CREATE TABLE t_demo (
                id VARCHAR(64) NOT NULL PRIMARY KEY,
                name VARCHAR(32) NULL,
                note VARCHAR(64) NULL,
                CONSTRAINT ck_demo CHECK (name IS NULL OR CHAR_LENGTH(name) <= 32)
            ) ENGINE=InnoDB;
            """;

    @Test
    void foldsIncrementalAlterAndIndexChanges() throws Exception {
        var parsed = ManagedSchemaDdlParser.parse(List.of(BASE_TABLE, """
                ALTER TABLE t_demo ADD COLUMN extra VARCHAR(128) NULL;
                ALTER TABLE t_demo MODIFY COLUMN name VARCHAR(64) NOT NULL;
                ALTER TABLE t_demo ADD CONSTRAINT ck_extra CHECK (extra IS NULL OR CHAR_LENGTH(extra) <= 128);
                ALTER TABLE t_demo ADD UNIQUE KEY uk_name (name);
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
        assertThat(table.uniqueKeys()).containsExactly(List.of("name"));
        assertThat(parsed.indexes()).isEmpty();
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
        assertThat(table.uniqueKeys()).containsExactly(List.of("name", "extra"));
    }

    @Test
    void rejectsUnknownOrUnsupportedIncrementalDdl() throws Exception {
        for (String invalid : new String[] {
                "ALTER TABLE unknown_table ADD COLUMN x VARCHAR(8) NULL;",
                "ALTER TABLE t_demo ADD COLUMN id VARCHAR(64) NULL;",
                "ALTER TABLE t_demo DROP COLUMN nope;",
                "ALTER TABLE t_demo DROP CONSTRAINT nope;",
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
                        List.of("CREATE TABLE t_x (id VARCHAR(8) NOT NULL) ENGINE=MyISAM;")))
                .isInstanceOf(SQLException.class);
    }
}
