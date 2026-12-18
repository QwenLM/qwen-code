package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.managedagent.config.ManagedSchemaConfiguration;
import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.Test;
import org.springframework.dao.DataAccessException;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;

import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** Real-MySQL gate for the managed identity VARCHAR budgets and table-default collation. */
class ManagedSchemaIdentityColumnsMySqlIT {
    @Test
    void upgradesWorkspaceIdsToTheTableCollationWithoutChangingIdentity() {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var source = database.source();
            Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION)
                    .target("1").load().migrate();
            var jdbc = new JdbcTemplate(source);
            String insert = "INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                    + " storage_id, display_name, config_ref, policy_ref, state)"
                    + " VALUES (?, ?, 1, 'storage', 'name', 'config', 'policy', 'ACTIVE')";
            jdbc.update(insert, "tenant", "Workspace");
            Long id = jdbc.queryForObject("SELECT id FROM ma_workspace", Long.class);
            var flyway = Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION).load();
            new ManagedSchemaConfiguration().freshManagedSchema(source).migrate(flyway);

            assertEquals("utf8mb4_bin", jdbc.queryForObject(
                    "SELECT COLLATION_NAME FROM information_schema.columns WHERE TABLE_SCHEMA = DATABASE()"
                            + " AND TABLE_NAME = 'ma_workspace' AND COLUMN_NAME = 'workspace_id'", String.class));
            assertEquals(id, jdbc.queryForObject(
                    "SELECT id FROM ma_workspace WHERE tenant_id = 'tenant' AND workspace_id = 'Workspace'", Long.class));
            assertThrows(DuplicateKeyException.class, () -> jdbc.update(insert, "tenant", "Workspace "));
            assertEquals(1, jdbc.update(insert, "tenant", "workspace"));
            assertEquals(1, jdbc.update(insert, "other", "Workspace"));
        }
    }

    @Test
    void refusesToBaselineAnUnmigratedWorkspaceColumn() {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var source = database.source();
            ManagedSchema.initialize(source);
            new JdbcTemplate(source).execute("ALTER TABLE ma_workspace MODIFY COLUMN workspace_id"
                    + " VARCHAR(128) COLLATE utf8mb4_0900_as_cs NOT NULL");
            var flyway = Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION).load();
            var strategy = new ManagedSchemaConfiguration().freshManagedSchema(source);
            var error = assertThrows(IllegalStateException.class, () -> strategy.migrate(flyway));
            assertTrue(error.getCause().getMessage().contains("ma_workspace.workspace_id"));
            assertEquals(0, new JdbcTemplate(source).queryForObject(
                    "SELECT COUNT(*) FROM information_schema.tables WHERE TABLE_SCHEMA = DATABASE()"
                            + " AND TABLE_NAME = 'flyway_schema_history'", Integer.class));
        }
    }

    @Test
    void upgradesOrdinaryIndexNamesWithoutChangingLookupKeys() {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var source = database.source();
            Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION)
                    .target("5").load().migrate();
            var flyway = Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION).load();
            new ManagedSchemaConfiguration().freshManagedSchema(source).migrate(flyway);

            var jdbc = new JdbcTemplate(source);
            assertEquals(List.of(
                    "ma_journal_pack.idx_ma_journal_pack_state:state,gmt_modified",
                    "ma_journal_pack.idx_ma_journal_pack_through:tenant_id,session_id,through_revision",
                    "ma_runtime_binding.idx_ma_runtime_harness_bindings:isolation_key,isolation_class",
                    "ma_runtime_binding.idx_ma_runtime_storage_bindings:storage_id,binding_id"),
                    jdbc.queryForList("SELECT CONCAT(TABLE_NAME, '.', INDEX_NAME, ':',"
                            + " GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX))"
                            + " FROM information_schema.statistics WHERE TABLE_SCHEMA = DATABASE()"
                            + " AND NON_UNIQUE = 1 AND INDEX_NAME IN ('idx_ma_journal_pack_state',"
                            + " 'idx_ma_journal_pack_through', 'idx_ma_runtime_harness_bindings',"
                            + " 'idx_ma_runtime_storage_bindings') GROUP BY TABLE_NAME, INDEX_NAME"
                            + " ORDER BY TABLE_NAME, INDEX_NAME", String.class));
            assertEquals(List.of(), jdbc.queryForList(
                    "SELECT DISTINCT INDEX_NAME FROM information_schema.statistics"
                            + " WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME LIKE 'ma!_%' ESCAPE '!'"
                            + " AND NON_UNIQUE = 1 AND LEFT(INDEX_NAME, 4) <> 'idx_'", String.class));
        }
    }

    @Test
    void coordinationTablesUseIdPrimaryKeysAndLockOrderedTenantGuardKey() {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var source = database.source();
            ManagedSchema.initialize(source);
            var jdbc = new JdbcTemplate(source);
            assertEquals(List.of(), jdbc.queryForList(
                    "SELECT CONCAT(TABLE_NAME, ':', GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX))"
                            + " FROM information_schema.statistics"
                            + " WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME LIKE 'ma!_%' ESCAPE '!'"
                            + " AND INDEX_NAME = 'PRIMARY'"
                            + " GROUP BY TABLE_NAME"
                            + " HAVING GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) <> 'id'",
                    String.class));
            assertEquals(List.of(
                    "ma_session.uk_ma_session_business_key:tenant_id:A,session_id:A",
                    "ma_tenant_guard.uk_ma_tenant_guard_business_key:tenant_id:A,guard_domain:A"),
                    jdbc.queryForList(
                            "SELECT CONCAT(TABLE_NAME, '.', INDEX_NAME, ':',"
                                    + " GROUP_CONCAT(CONCAT(COLUMN_NAME, ':', COLLATION) ORDER BY SEQ_IN_INDEX))"
                                    + " FROM information_schema.statistics"
                                    + " WHERE TABLE_SCHEMA = DATABASE() AND NON_UNIQUE = 0"
                                    + " AND INDEX_NAME IN ('uk_ma_session_business_key',"
                                    + " 'uk_ma_tenant_guard_business_key')"
                                    + " GROUP BY TABLE_NAME, INDEX_NAME ORDER BY TABLE_NAME, INDEX_NAME",
                            String.class));
            assertEquals(List.of(), jdbc.queryForList(
                    "SELECT DISTINCT INDEX_NAME FROM information_schema.statistics"
                            + " WHERE TABLE_SCHEMA = DATABASE()"
                            + " AND INDEX_NAME IN ('uk_ma_session_id', 'uk_ma_tenant_guard_id')",
                    String.class));
            jdbc.update("INSERT INTO ma_tenant_guard (tenant_id, guard_domain) VALUES ('tenant', 'placement')");
            jdbc.update("INSERT INTO ma_tenant_guard (tenant_id, guard_domain) VALUES ('tenant', 'publication')");
            for (String invalid : List.of("runtime_placement", "output_publication", "placement ", "publication ")) {
                assertThrows(DataAccessException.class, () -> jdbc.update(
                        "INSERT INTO ma_tenant_guard (tenant_id, guard_domain) VALUES ('tenant-invalid', ?)",
                        invalid));
            }
            jdbc.execute("DELETE FROM ma_tenant_guard");
            jdbc.execute("ALTER TABLE ma_tenant_guard DROP CHECK ck_ma_guard_domain");
            jdbc.execute("ALTER TABLE ma_tenant_guard ADD CONSTRAINT ck_ma_guard_domain CHECK"
                    + " ((CASE guard_domain WHEN 'runtime_placement' THEN 17 WHEN 'output_publication' THEN 18"
                    + " ELSE -1 END = CHAR_LENGTH(guard_domain)))");
            assertThrows(IllegalStateException.class, () -> ManagedSchema.validate(source));
        }
    }

    @Test
    void tenantAndSessionIdentityColumnsUseTheApprovedVarcharBudgets() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(database.source());
            List<String> violations = new ArrayList<>();
            int inspected = 0;
            try (var connection = database.source().getConnection();
                    var query = connection.prepareStatement(
                            "SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE, CHARACTER_MAXIMUM_LENGTH,"
                                    + " COLLATION_NAME FROM information_schema.COLUMNS"
                                    + " WHERE TABLE_SCHEMA = ? AND TABLE_NAME LIKE 'ma!_%' ESCAPE '!'"
                                    + " AND (COLUMN_NAME = 'tenant_id' OR COLUMN_NAME LIKE '%session!_id' ESCAPE '!')"
                                    + " ORDER BY TABLE_NAME, COLUMN_NAME")) {
                query.setString(1, connection.getCatalog());
                try (var rows = query.executeQuery()) {
                    while (rows.next()) {
                        inspected++;
                        String table = rows.getString("TABLE_NAME");
                        String column = rows.getString("COLUMN_NAME");
                        String type = rows.getString("DATA_TYPE");
                        long length = rows.getLong("CHARACTER_MAXIMUM_LENGTH");
                        String collation = rows.getString("COLLATION_NAME");
                        long expected = "tenant_id".equals(column)
                                ? ("ma_tenant_guard".equals(table) ? 96 : 36)
                                : ("runtime_session_id".equals(column) ? 128 : 64);
                        if (!"varchar".equalsIgnoreCase(type) || length != expected
                                || !"utf8mb4_bin".equalsIgnoreCase(collation)) {
                            violations.add(table + "." + column + " " + type + "(" + length
                                    + ") " + collation);
                        }
                    }
                }
            }
            assertTrue(inspected > 0, "no identity columns inspected");
            assertTrue(violations.isEmpty(), () -> "identity column drift: " + violations);
        }
    }

    @Test
    void everyIndexStaysWithinTheInnoDbKeyBudget() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(database.source());
            List<String> violations = new ArrayList<>();
            int inspected = 0;
            try (var connection = database.source().getConnection();
                    var query = connection.prepareStatement(
                            "SELECT s.TABLE_NAME, s.INDEX_NAME, s.SEQ_IN_INDEX, s.COLUMN_NAME,"
                                    + " s.SUB_PART, c.DATA_TYPE, c.CHARACTER_MAXIMUM_LENGTH,"
                                    + " c.CHARACTER_OCTET_LENGTH"
                                    + " FROM information_schema.STATISTICS s"
                                    + " JOIN information_schema.COLUMNS c"
                                    + " ON c.TABLE_SCHEMA = s.TABLE_SCHEMA"
                                    + " AND c.TABLE_NAME = s.TABLE_NAME"
                                    + " AND c.COLUMN_NAME = s.COLUMN_NAME"
                                    + " WHERE s.TABLE_SCHEMA = ? AND s.TABLE_NAME LIKE 'ma!_%' ESCAPE '!'"
                                    + " ORDER BY s.TABLE_NAME, s.INDEX_NAME, s.SEQ_IN_INDEX")) {
                query.setString(1, connection.getCatalog());
                String currentKey = null;
                long bytes = 0;
                try (var rows = query.executeQuery()) {
                    while (rows.next()) {
                        inspected++;
                        String key = rows.getString("TABLE_NAME") + "." + rows.getString("INDEX_NAME");
                        if (!key.equals(currentKey)) {
                            checkBudget(violations, currentKey, bytes);
                            currentKey = key;
                            bytes = 0;
                        }
                        bytes += columnBytes(rows.getString("DATA_TYPE"),
                                rows.getObject("SUB_PART") == null ? null : rows.getLong("SUB_PART"),
                                rows.getObject("CHARACTER_MAXIMUM_LENGTH") == null
                                        ? null : rows.getLong("CHARACTER_MAXIMUM_LENGTH"),
                                rows.getObject("CHARACTER_OCTET_LENGTH") == null
                                        ? null : rows.getLong("CHARACTER_OCTET_LENGTH"));
                    }
                }
                checkBudget(violations, currentKey, bytes);
            }
            assertTrue(inspected > 0, "no index columns inspected");
            assertTrue(violations.isEmpty(), () -> "index key budget drift: " + violations);
        }
    }

    private static void checkBudget(List<String> violations, String key, long bytes) {
        if (key != null && bytes > 3072) {
            violations.add(key + "=" + bytes);
        }
    }

    private static long columnBytes(String dataType, Long subPart, Long charLength, Long octetLength)
            throws SQLException {
        String type = dataType.toLowerCase();
        if (subPart != null) {
            if (charLength != null && octetLength != null && charLength > 0) {
                return subPart * (octetLength / charLength);
            }
            return subPart;
        }
        if (charLength != null && octetLength != null) {
            return octetLength;
        }
        return switch (type) {
            case "tinyint" -> 1;
            case "smallint" -> 2;
            case "mediumint" -> 3;
            case "int", "integer" -> 4;
            case "bigint" -> 8;
            case "float" -> 4;
            case "double", "decimal", "numeric" -> 8;
            case "date" -> 3;
            case "datetime", "timestamp" -> 8;
            case "time" -> 3;
            case "year" -> 1;
            case "char", "varchar", "binary", "varbinary", "text", "mediumtext", "longtext",
                    "blob", "mediumblob", "longblob" -> octetLength == null ? 0 : octetLength;
            default -> 0;
        };
    }
}
