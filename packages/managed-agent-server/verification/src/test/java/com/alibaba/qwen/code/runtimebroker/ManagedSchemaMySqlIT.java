package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.managedagent.config.ManagedSchemaConfiguration;
import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.datasource.SingleConnectionDataSource;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.sql.DatabaseMetaData;
import java.sql.SQLException;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;

import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** Destructive schema checks use their own database; system catalogs remain untouched. */
class ManagedSchemaMySqlIT {
    @Test
    void refusesSystemCatalogsBeforeChangingAnyTables() throws Exception {
        String url = required("mysql.url");
        int path = url.indexOf('/', "jdbc:mysql://".length());
        int query = url.indexOf('?', path);
        for (String catalog :
                new String[] {"mysql", "sys", "information_schema", "performance_schema"}) {
            DataSource source =
                    new DriverManagerDataSource(
                            url.substring(0, path + 1)
                                    + catalog
                                    + (query < 0 ? "" : url.substring(query)),
                            required("mysql.user"),
                            System.getProperty("mysql.password", ""));
            var before = catalogTables(source, catalog);
            var error =
                    assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
            assertTrue(error.getCause().getMessage().contains("refused before DDL"));
            assertThrows(IllegalStateException.class, () -> ManagedSchema.validate(source));
            assertEquals(before, catalogTables(source, catalog));
        }
    }

    private static java.util.Set<String> catalogTables(DataSource source, String catalog)
            throws SQLException {
        var tables = new HashSet<String>();
        try (var connection = source.getConnection();
                var query =
                        connection.prepareStatement(
                                "SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.tables"
                                        + " WHERE TABLE_SCHEMA=?")) {
            query.setString(1, catalog);
            try (var rows = query.executeQuery()) {
                while (rows.next()) {
                    tables.add(rows.getString(1) + ":" + rows.getString(2));
                }
            }
        }
        return tables;
    }

    @Test
    void refusesNonStrictConnectionsAndRejectsNegativeUnsignedWrites() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase();
                var connection = database.source().getConnection();
                var statement = connection.createStatement()) {
            var source = new SingleConnectionDataSource(connection, true);
            String originalMode;
            try (var result = statement.executeQuery("SELECT @@SESSION.sql_mode")) {
                assertTrue(result.next());
                originalMode = result.getString(1);
            }
            try {
                statement.execute("SET SESSION sql_mode = ''");
                var freshError = assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
                assertTrue(freshError.getCause().getMessage().contains("requires strict SQL mode"));
                assertTrue(catalogTables(database.source(), connection.getCatalog()).isEmpty());
                for (String mode : new String[] {"STRICT_TRANS_TABLES", "STRICT_ALL_TABLES"}) {
                    statement.execute("SET SESSION sql_mode = '" + mode + "'");
                    ManagedSchema.initialize(source);
                    statement.execute("INSERT INTO ma_read_lease"
                            + " (lease_id, tenant_id, session_id, retirement_generation, expires_at)"
                            + " VALUES ('" + mode + "', REPEAT('a',36), REPEAT('b',64), 7, 1)");
                    var rangeError = assertThrows(SQLException.class, () -> statement.execute(
                            "UPDATE ma_read_lease SET retirement_generation = -1 WHERE lease_id = '" + mode + "'"));
                    assertEquals(1264, rangeError.getErrorCode());
                    try (var result = statement.executeQuery(
                            "SELECT retirement_generation FROM ma_read_lease WHERE lease_id = '" + mode + "'")) {
                        assertTrue(result.next());
                        assertEquals(7, result.getLong(1));
                    }
                }
                var before = catalogTables(database.source(), connection.getCatalog());
                statement.execute("SET SESSION sql_mode = ''");
                assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
                var validationError = assertThrows(IllegalStateException.class, () -> ManagedSchema.validate(source));
                assertTrue(validationError.getCause().getMessage().contains("requires strict SQL mode"));
                assertEquals(before, catalogTables(database.source(), connection.getCatalog()));
                statement.execute("SET SESSION sql_mode = 'STRICT_TRANS_TABLES'");
                statement.execute("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ");
                try {
                    var initIsolationError = assertThrows(IllegalStateException.class,
                            () -> ManagedSchema.initialize(source));
                    assertTrue(initIsolationError.getCause().getMessage()
                            .contains("requires READ COMMITTED transaction isolation"));
                    var validateIsolationError = assertThrows(IllegalStateException.class,
                            () -> ManagedSchema.validate(source));
                    assertTrue(validateIsolationError.getCause().getMessage()
                            .contains("requires READ COMMITTED transaction isolation"));
                    assertEquals(before, catalogTables(database.source(), connection.getCatalog()));
                } finally {
                    statement.execute("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED");
                }
            } finally {
                try (var restore = connection.prepareStatement("SET SESSION sql_mode = ?")) {
                    restore.setString(1, originalMode);
                    restore.execute();
                }
            }
        }
    }

    @Test
    void baselineAndConstraintsWorkOnRealMySql() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            verifyBaselineAndConstraints(database.source());
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"10", "11", "12", "13", "14", "15", "16", "17"})
    void upgradingPreservesRuntimeSessionsWithoutGrantingAMountClaim(String version) throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var source = database.source();
            Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION)
                    .target(version).load().migrate();
            var jdbc = new ManagedSchemaJdbcTemplate(source);
            jdbc.update("""
                    INSERT INTO ma_runtime_session
                        (scope_id, runtime_session_id, tenant_id, workspace_id, workspace_generation,
                         canonical_cwd, capability_digest, isolation_class, harness_session_id, turn_kind,
                         binding_id, runtime_generation, session_state, record_version, last_active_at)
                    VALUES ('scope', 'runtime', 'tenant', 'workspace', 1, '/workspace', 'digest', 'session',
                            'harness', 'bootstrap', 'binding', 1, 'READY', 0, 1)
                    """);

            var flyway = Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION).load();
            new ManagedSchemaConfiguration().freshManagedSchema(source).migrate(flyway);

            assertEquals(32, ManagedSchema.schemaVersion(source));
            assertThat(jdbc.queryForMap("SELECT * FROM ma_runtime_session WHERE runtime_session_id = 'runtime'"))
                    .containsEntry("session_state", "READY")
                    .containsEntry("mount_claim_hash", null)
                    .containsEntry("mount_operation_id", null)
                    .containsEntry("mount_operation_until", null);
        }
    }

    @Test
    void upgradingFromV3ReordersCaptureColumnsAndPreservesExistingRows() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var source = database.source();
            Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION)
                    .target("3").load().migrate();
            var jdbc = new ManagedSchemaJdbcTemplate(source);
            try (var connection = source.getConnection()) {
                insertCaptureWithoutTimestamps(connection, "a".repeat(36));
            }
            jdbc.update("UPDATE ma_output_capture SET gmt_create = 1234, gmt_modified = 1235");
            var existing = jdbc.queryForMap("SELECT * FROM ma_output_capture");

            var flyway = Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION).load();
            new ManagedSchemaConfiguration().freshManagedSchema(source).migrate(flyway);

            assertEquals(32, ManagedSchema.schemaVersion(source));
            assertEquals(List.of("id", "gmt_create", "gmt_modified"), jdbc.queryForList(
                    "SELECT COLUMN_NAME FROM information_schema.columns WHERE TABLE_SCHEMA = DATABASE()"
                            + " AND TABLE_NAME = 'ma_output_capture' ORDER BY ORDINAL_POSITION LIMIT 3",
                    String.class));
            assertThat(jdbc.queryForMap("SELECT * FROM ma_output_capture"))
                    .usingRecursiveComparison().isEqualTo(existing);
            try (var connection = source.getConnection()) {
                insertCaptureWithoutTimestamps(connection, "b".repeat(36));
            }
            long existingId = ((Number) existing.get("id")).longValue();
            assertEquals(List.of(existingId + 1, 0L, 0L), jdbc.queryForObject(
                    "SELECT id, gmt_create, gmt_modified FROM ma_output_capture WHERE id > ?",
                    (row, index) -> List.of(row.getLong("id"), row.getLong("gmt_create"), row.getLong("gmt_modified")),
                    existingId));
        }
    }

    @Test
    void upgradingFromV12CreatesOpsStatusTablesAndPreservesExistingRows() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var source = database.source();
            Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION)
                    .target("12").load().migrate();
            var jdbc = new ManagedSchemaJdbcTemplate(source);
            assertEquals(List.of("1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12"), jdbc.queryForList(
                    "SELECT version FROM flyway_schema_history WHERE version IS NOT NULL"
                            + " ORDER BY installed_rank",
                    String.class));
            jdbc.update("""
                    INSERT INTO ma_runtime_session
                        (scope_id, runtime_session_id, tenant_id, workspace_id, workspace_generation,
                         canonical_cwd, capability_digest, isolation_class, harness_session_id, turn_kind,
                         binding_id, runtime_generation, session_state, record_version, last_active_at)
                    VALUES ('scope-v13', 'runtime-v13', 'tenant', 'workspace', 1, '/workspace', 'digest',
                            'session', 'harness', 'bootstrap', 'binding', 1, 'READY', 0, 1)
                    """);
            var witness = seedCleanupAndReceiptWitness(source);
            assertEquals(0, jdbc.queryForObject(
                    "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE()"
                            + " AND table_name = 'ma_tenant_quota'",
                    Integer.class));
            assertEquals(0, jdbc.queryForObject(
                    "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE()"
                            + " AND table_name = 'ma_model_preference'",
                    Integer.class));

            var flyway = Flyway.configure().dataSource(source)
                    .locations(ManagedSchema.FLYWAY_LOCATION).load();
            new ManagedSchemaConfiguration().freshManagedSchema(source).migrate(flyway);

            assertEquals(32, ManagedSchema.schemaVersion(source));
            assertEquals(List.of("1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15", "16", "17", "18", "19", "20", "21", "22", "23", "25", "26", "27", "28", "29", "30", "31", "32"),
                    jdbc.queryForList(
                            "SELECT version FROM flyway_schema_history WHERE version IS NOT NULL"
                                    + " ORDER BY installed_rank",
                            String.class));
            assertThat(jdbc.queryForMap("SELECT * FROM ma_runtime_session WHERE runtime_session_id = 'runtime-v13'"))
                    .containsEntry("session_state", "READY")
                    .containsEntry("mount_claim_hash", null);
            assertEquals(1, jdbc.queryForObject(
                    "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE()"
                            + " AND table_name = 'ma_model_preference'",
                    Integer.class));
            assertWitnessPreserved(source, witness);

            String tenant = "v12-tenant";
            jdbc.update("INSERT INTO ma_tenant_quota (tenant_id, gmt_create, gmt_modified)"
                    + " VALUES (?, 1, 1)", tenant);
            assertEquals(32, jdbc.queryForObject(
                    "SELECT max_concurrent_turns FROM ma_tenant_quota WHERE tenant_id = ?",
                    Integer.class, tenant));
            jdbc.update("INSERT INTO ma_usage_rollup_hourly (tenant_id, bucket_hour_ms,"
                    + " workspace_id, source_kind, model_key, model_display_name,"
                    + " gmt_create, gmt_modified)"
                    + " VALUES (?, 1, 'ws-v12', 'main', ?, 'qwen', 1, 1)",
                    tenant, "a".repeat(64));
            assertEquals(1, jdbc.queryForObject(
                    "SELECT COUNT(*) FROM ma_usage_rollup_hourly WHERE tenant_id = ?",
                    Integer.class, tenant));
            jdbc.update("INSERT INTO ma_ops_audit_log (audit_id, operator_principal,"
                    + " action_kind, target_scope, target_id, idempotency_key,"
                    + " request_digest, reason, outcome, result_json, gmt_create)"
                    + " VALUES ('audit-v12', 'ops', 'HARNESS_DRAIN', 'HARNESS', 'harness-v12',"
                    + " 'idem-v12', ?, 'upgrade check', 'APPLIED', '{}', 1)",
                    "sha256:" + "b".repeat(64));
            jdbc.update("INSERT INTO ma_ops_harness_drain (instance_id, is_draining, reason,"
                    + " operator_principal, last_audit_id, gmt_create, gmt_modified)"
                    + " VALUES ('harness-v12', 1, 'upgrade check', 'ops', 'audit-v12', 1, 1)");
            jdbc.update("INSERT INTO ma_ops_tenant_throttle (tenant_id, max_active_turns,"
                    + " reason, operator_principal, last_audit_id, gmt_create, gmt_modified)"
                    + " VALUES (?, 2, 'upgrade check', 'ops', 'audit-v12', 1, 1)", tenant);
            assertThat(jdbc.queryForObject(
                    "SELECT is_draining FROM ma_ops_harness_drain WHERE instance_id = 'harness-v12'",
                    Integer.class)).isEqualTo(1);
            for (String index : List.of(
                    "idx_ma_turn_tenant_status_modified",
                    "idx_ma_runtime_workspace_active",
                    "idx_ma_usage_rollup_tenant_hour",
                    "idx_ma_usage_rollup_tenant_ws_hour",
                    "idx_ma_ops_audit_target",
                    "idx_ma_ops_audit_created",
                    "idx_ma_ops_tenant_throttle_expiry")) {
                assertEquals(1, jdbc.queryForObject(
                        "SELECT COUNT(DISTINCT index_name) FROM information_schema.statistics"
                                + " WHERE table_schema = DATABASE() AND index_name = ?",
                        Integer.class, index), index);
            }
        }
    }

    @Test
    void flywayAndBrokerInitializationParityAndFailClosedRefusalWorkOnRealMySql() throws Exception {
        var strategyFactory = new ManagedSchemaConfiguration();
        Map<String, TableShape> flywayShape;
        try (var flywayFirst = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var flyway = Flyway.configure().dataSource(flywayFirst.source())
                    .locations(ManagedSchema.FLYWAY_LOCATION).load();
            var strategy = strategyFactory.freshManagedSchema(flywayFirst.source());
            strategy.migrate(flyway);
            var witness = seedCleanupAndReceiptWitness(flywayFirst.source());
            var jdbc = new ManagedSchemaJdbcTemplate(flywayFirst.source());
            var history = jdbc.queryForList(
                    "SELECT installed_rank, version, type, success FROM flyway_schema_history"
                            + " ORDER BY installed_rank");
            strategy.migrate(flyway);
            ManagedSchema.initialize(flywayFirst.source());
            ManagedSchema.validate(flywayFirst.source());
            assertEquals(32, ManagedSchema.schemaVersion(flywayFirst.source()));
            assertEquals(history, jdbc.queryForList(
                    "SELECT installed_rank, version, type, success FROM flyway_schema_history"
                            + " ORDER BY installed_rank"));
            assertEquals(List.of("1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15", "16", "17", "18", "19", "20", "21", "22", "23", "25", "26", "27", "28", "29", "30", "31", "32"),
                    jdbc.queryForList(
                            "SELECT version FROM flyway_schema_history WHERE version IS NOT NULL ORDER BY installed_rank", String.class));
            assertWitnessPreserved(flywayFirst.source(), witness);
            flywayShape = describeSchema(flywayFirst.source());
            assertEquals(ManagedSchemaContract.TABLES, flywayShape.keySet());
        }
        try (var brokerFirst = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(brokerFirst.source());
            var witness = seedCleanupAndReceiptWitness(brokerFirst.source());
            var flyway = Flyway.configure().dataSource(brokerFirst.source())
                    .locations(ManagedSchema.FLYWAY_LOCATION).load();
            var strategy = strategyFactory.freshManagedSchema(brokerFirst.source());
            strategy.migrate(flyway);
            strategy.migrate(flyway);
            ManagedSchema.initialize(brokerFirst.source());
            ManagedSchema.validate(brokerFirst.source());
            var jdbc = new ManagedSchemaJdbcTemplate(brokerFirst.source());
            assertEquals(32, ManagedSchema.schemaVersion(brokerFirst.source()));
            assertEquals(List.of("32"), jdbc.queryForList(
                    "SELECT version FROM flyway_schema_history WHERE version IS NOT NULL ORDER BY installed_rank", String.class));
            assertEquals(List.of("32"), jdbc.queryForList(
                    "SELECT version FROM flyway_schema_history WHERE type = 'BASELINE'", String.class));
            assertEquals(flywayShape, describeSchema(brokerFirst.source()));
            assertWitnessPreserved(brokerFirst.source(), witness);
        }
        try (var legacy = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var jdbc = new ManagedSchemaJdbcTemplate(legacy.source());
            jdbc.execute("CREATE TABLE qwen_runtime_binding (binding_id VARCHAR(64) PRIMARY KEY)");
            jdbc.update("INSERT INTO qwen_runtime_binding VALUES ('legacy-row')");
            var flyway = Flyway.configure().dataSource(legacy.source())
                    .locations(ManagedSchema.FLYWAY_LOCATION).load();
            assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(legacy.source()));
            assertThrows(IllegalStateException.class,
                    () -> strategyFactory.freshManagedSchema(legacy.source()).migrate(flyway));
            assertEquals("legacy-row",
                    jdbc.queryForObject("SELECT binding_id FROM qwen_runtime_binding", String.class));
            try (var connection = legacy.source().getConnection()) {
                assertEquals(java.util.Set.of("qwen_runtime_binding:BASE TABLE"),
                        catalogTables(legacy.source(), connection.getCatalog()));
            }
        }
        try (var historyOnly = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var jdbc = new ManagedSchemaJdbcTemplate(historyOnly.source());
            jdbc.execute("CREATE TABLE flyway_schema_history (installed_rank INT PRIMARY KEY)");
            var flyway = Flyway.configure().dataSource(historyOnly.source())
                    .locations(ManagedSchema.FLYWAY_LOCATION).load();
            var brokerError = assertThrows(IllegalStateException.class,
                    () -> ManagedSchema.initialize(historyOnly.source()));
            assertTrue(brokerError.getCause().getMessage().contains("history-only"));
            var error = assertThrows(IllegalStateException.class,
                    () -> strategyFactory.freshManagedSchema(historyOnly.source()).migrate(flyway));
            assertTrue(error.getMessage().contains("history-only"));
            try (var connection = historyOnly.source().getConnection()) {
                assertEquals(java.util.Set.of("flyway_schema_history:BASE TABLE"),
                        catalogTables(historyOnly.source(), connection.getCatalog()));
            }
        }
        try (var downgraded = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(downgraded.source());
            var jdbc = new ManagedSchemaJdbcTemplate(downgraded.source());
            var flyway = Flyway.configure().dataSource(downgraded.source())
                    .locations(ManagedSchema.FLYWAY_LOCATION).load();
            jdbc.execute("ALTER TABLE ma_session_head DROP COLUMN cleanup_head_revision");
            assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(downgraded.source()));
            assertThrows(IllegalStateException.class, () -> ManagedSchema.validate(downgraded.source()));
            assertThrows(IllegalStateException.class,
                    () -> strategyFactory.freshManagedSchema(downgraded.source()).migrate(flyway));
            try (var connection = downgraded.source().getConnection()) {
                assertFalse(catalogTables(downgraded.source(), connection.getCatalog())
                        .contains("flyway_schema_history:BASE TABLE"));
            }
        }
        try (var missingRetryTable = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(missingRetryTable.source());
            var jdbc = new ManagedSchemaJdbcTemplate(missingRetryTable.source());
            var flyway = Flyway.configure().dataSource(missingRetryTable.source())
                    .locations(ManagedSchema.FLYWAY_LOCATION).load();
            jdbc.execute("DROP TABLE ma_hosted_cleanup_retry");
            assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(missingRetryTable.source()));
            assertThrows(IllegalStateException.class, () -> ManagedSchema.validate(missingRetryTable.source()));
            assertThrows(IllegalStateException.class,
                    () -> strategyFactory.freshManagedSchema(missingRetryTable.source()).migrate(flyway));
            try (var connection = missingRetryTable.source().getConnection()) {
                assertFalse(catalogTables(missingRetryTable.source(), connection.getCatalog())
                        .contains("flyway_schema_history:BASE TABLE"));
            }
        }
    }

    private record SchemaWitness(ToolExecutionRecord settledExecution, String tenant, String sessionId) { }

    private static SchemaWitness seedCleanupAndReceiptWitness(DataSource source) {
        var executions = new JdbcToolExecutionRepository(source);
        var prepared = executions.findOrCreate(ToolExecutionRecord.prepared(
                "schema-parity-exec", "schema-parity-key",
                "schema-parity-binding", 1, "schema-parity-session", "schema-parity-runtime",
                "schema-parity-turn", "call-1", "digest",
                Map.of("sessionId", "schema-parity-runtime", "promptId", "schema-parity-turn",
                        "callId", "call-1", "argsDigest", "digest")));
        var settled = executions.settlePrepared(prepared, Map.of("executionStatus", "success"),
                Instant.parse("2000-01-01T00:00:00Z"));
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        String tenant = "schema-parity-tenant";
        String sessionId = "schema-parity-session";
        jdbc.update("INSERT INTO ma_session_head (tenant_id, session_id, workspace_id, harness_session_id,"
                + " head_kind, state, writer_generation, journal_revision, committed_sequence,"
                + " activation_epoch, cleanup_head_revision, gmt_create, gmt_modified)"
                + " VALUES (?, ?, 'workspace', ?, 'MANAGED_SESSION', 'OPEN', 1, 2, 2, 1, 2, 1000, 1000)",
                tenant, sessionId, sessionId);
        jdbc.update("INSERT INTO ma_resource_ref (owner_kind, owner_ref, owner_revision, resource_id,"
                + " tenant_id, workspace_id, session_id, runtime_binding_id, gmt_create)"
                + " VALUES ('HOSTED_CLEANUP', ?, 1, 'desc-1', ?, 'workspace', ?, 'schema-parity-binding', 1000)",
                ManagedSchemaKeys.identity("cleanup-1"), tenant, sessionId);
        jdbc.update("INSERT INTO ma_hosted_cleanup_retry (tenant_id, session_id, owner_ref,"
                + " claim_lease_until, failure_count, gmt_create, gmt_modified)"
                + " VALUES (?, ?, ?, 2000, 1, 1000, 1000)",
                tenant, sessionId, ManagedSchemaKeys.identity("cleanup-1"));
        return new SchemaWitness(settled, tenant, sessionId);
    }

    private static void assertWitnessPreserved(DataSource source, SchemaWitness witness) {
        var executions = new JdbcToolExecutionRepository(source);
        var loaded = executions.findByIdempotencyKey("schema-parity-key");
        assertEquals(witness.settledExecution().getExecutionCallId(), loaded.getExecutionCallId());
        assertEquals(witness.settledExecution().getState(), loaded.getState());
        assertEquals(witness.settledExecution().getSettledAt(), loaded.getSettledAt());
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        assertEquals(2L, jdbc.queryForObject(
                "SELECT cleanup_head_revision FROM ma_session_head WHERE tenant_id = ? AND session_id = ?",
                Long.class, witness.tenant(), witness.sessionId()));
        assertEquals("schema-parity-binding", jdbc.queryForObject(
                "SELECT runtime_binding_id FROM ma_resource_ref WHERE tenant_id = ? AND session_id = ?"
                        + " AND owner_kind = 'HOSTED_CLEANUP'",
                String.class, witness.tenant(), witness.sessionId()));
        assertEquals(1, jdbc.queryForObject(
                "SELECT failure_count FROM ma_hosted_cleanup_retry WHERE tenant_id = ? AND session_id = ?",
                Integer.class, witness.tenant(), witness.sessionId()));
    }

    private record TableShape(Map<String, String> columns, List<String> primaryKey, List<String> indexes) { }

    private static Map<String, TableShape> describeSchema(DataSource source) throws SQLException {
        try (var connection = source.getConnection()) {
            DatabaseMetaData metadata = connection.getMetaData();
            String catalog = connection.getCatalog();
            Map<String, Map<String, String>> columns = new TreeMap<>();
            try (var rows = metadata.getColumns(catalog, null, "%", "%")) {
                while (rows.next()) {
                    String table = rows.getString("TABLE_NAME");
                    if ("flyway_schema_history".equalsIgnoreCase(table)) {
                        continue;
                    }
                    String definition = rows.getString("TYPE_NAME")
                            + "(" + rows.getInt("COLUMN_SIZE") + "," + rows.getInt("DECIMAL_DIGITS") + ")"
                            + ("NO".equals(rows.getString("IS_NULLABLE")) ? " NOT NULL" : "");
                    columns.computeIfAbsent(table, ignored -> new TreeMap<>())
                            .put(rows.getString("COLUMN_NAME"), definition);
                }
            }
            Map<String, TableShape> tables = new TreeMap<>();
            for (var entry : columns.entrySet()) {
                Map<Short, String> pk = new TreeMap<>();
                try (var keys = metadata.getPrimaryKeys(catalog, null, entry.getKey())) {
                    while (keys.next()) {
                        pk.put(keys.getShort("KEY_SEQ"), keys.getString("COLUMN_NAME"));
                    }
                }
                Map<String, Map<Short, String>> indexCols = new TreeMap<>();
                Map<String, Boolean> unique = new TreeMap<>();
                try (var idx = metadata.getIndexInfo(catalog, null, entry.getKey(), false, false)) {
                    while (idx.next()) {
                        String name = idx.getString("INDEX_NAME");
                        if (name == null) {
                            continue;
                        }
                        unique.put(name, !idx.getBoolean("NON_UNIQUE"));
                        indexCols.computeIfAbsent(name, ignored -> new TreeMap<>())
                                .put(idx.getShort("ORDINAL_POSITION"), idx.getString("COLUMN_NAME"));
                    }
                }
                List<String> indexes = new ArrayList<>();
                indexCols.forEach((name, cols) ->
                        indexes.add((unique.get(name) ? "UNIQUE " : "INDEX ") + name + " " + cols.values()));
                indexes.sort(null);
                tables.put(entry.getKey(), new TableShape(entry.getValue(), List.copyOf(pk.values()), indexes));
            }
            return tables;
        }
    }

    private static void verifyBaselineAndConstraints(DataSource source) throws Exception {
        ManagedSchema.initialize(source);
        ManagedSchema.initialize(source);
        ManagedSchema.validate(source);
        String prefix = "schema-it-" + java.util.UUID.randomUUID();
        String tenant = prefix.substring(0, 36);
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            boolean mariaDb = connection.getMetaData().getDatabaseProductVersion()
                    .contains("MariaDB");
            String dropCheck = mariaDb ? "DROP CONSTRAINT " : "DROP CHECK ";
            var tables = new HashSet<String>();
            try (var rows =
                    connection
                            .getMetaData()
                            .getTables(
                                    connection.getCatalog(), null, "%", new String[] {"TABLE"})) {
                while (rows.next()) {
                    if (!"flyway_schema_history".equals(rows.getString("TABLE_NAME"))) {
                        tables.add(rows.getString("TABLE_NAME"));
                    }
                }
            }
            assertEquals(ManagedSchemaContract.TABLES, tables);
            verifyMaximumStorageScopeKeys(connection, prefix);
            verifyCaptureTimestampDefaults(connection, prefix);
            statement.execute("DROP INDEX idx_ma_head_workspace ON ma_session_head");
            try {
                assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
            } finally {
                statement.execute(
                        ManagedSchema.ddl()
                                .lines()
                                .filter(
                                        line ->
                                                line.startsWith(
                                                        "CREATE INDEX idx_ma_head_workspace "))
                                .findFirst()
                                .orElseThrow());
            }
            ManagedSchema.initialize(source);
            statement.execute("DROP INDEX idx_ma_storage_owner_host ON ma_storage_owner");
            statement.execute("CREATE INDEX idx_ma_storage_owner_host ON ma_storage_owner (mount_host_id, storage_kind)");
            try {
                assertThrows(IllegalStateException.class, () -> ManagedSchema.validate(source));
            } finally {
                statement.execute("DROP INDEX idx_ma_storage_owner_host ON ma_storage_owner");
                statement.execute(ManagedSchema.ddl().lines()
                        .filter(line -> line.startsWith("CREATE INDEX idx_ma_storage_owner_host "))
                        .findFirst().orElseThrow());
            }
            ManagedSchema.validate(source);
            try (var row = statement.executeQuery("SELECT CAST(18446744073709551615 AS UNSIGNED) AS invalid_time")) {
                assertTrue(row.next());
                assertThrows(SQLException.class, () -> ManagedSchemaTime.timestamp(row, "invalid_time"));
            }
            assertThrows(SQLException.class, () -> statement.execute(
                    "INSERT INTO ma_session (tenant_id,session_id,agent_id,gmt_create,gmt_modified)"
                            + " VALUES ('" + tenant + "','session','agent',-1,0)"));
            try (var row =
                    statement.executeQuery(
                            "SELECT CURRENT_TIMESTAMP(6) AS observed_at, CAST('tenant ' AS BINARY) AS tenant_id, X'0102' AS inline_bytes, X'0304' AS record_bytes")) {
                assertTrue(row.next());
                var values = ManagedSchemaRows.read(row);
                assertTrue(values.get("observed_at") instanceof java.sql.Timestamp);
                assertEquals("tenant ", values.get("tenant_id"));
                org.junit.jupiter.api.Assertions.assertArrayEquals(
                        new byte[] {1, 2}, (byte[]) values.get("inline_bytes"));
                org.junit.jupiter.api.Assertions.assertArrayEquals(
                        new byte[] {3, 4}, (byte[]) values.get("record_bytes"));
            }
            try (var row = statement.executeQuery("SELECT VERSION()")) {
                assertTrue(row.next());
                System.out.println("Managed schema MySQL DDL server version: " + row.getString(1));
            }
            statement.execute(
                    "INSERT INTO ma_session (tenant_id,session_id,agent_id,gmt_create,gmt_modified)"
                            + " VALUES ('"
                            + tenant
                            + "','"
                            + prefix
                            + "session','agent',0,0)");
            assertThrows(SQLException.class,
                    () -> statement.execute("UPDATE ma_session SET child_depth=-1"));
            assertThrows(SQLException.class,
                    () -> statement.execute("UPDATE ma_session SET is_recovery_protected=2"));
            try (var rows = statement.executeQuery("SELECT id FROM ma_session")) {
                assertTrue(rows.next());
                assertTrue(rows.getLong(1) > 0);
            }
            // utf8mb4_bin is PAD SPACE, so a trailing-space variant of an
            // existing session_id is the same unique business key: the insert folds
            // to a duplicate-key error rather than storing a second row.
            assertThrows(SQLException.class,
                    () -> statement.execute(
                            "INSERT INTO ma_session (tenant_id,session_id,agent_id,gmt_create,gmt_modified)"
                                    + " VALUES ('"
                                    + tenant
                                    + "','"
                                    + prefix
                                    + "session ','agent',0,0)"));
            assertThrows(
                    SQLException.class,
                    () ->
                            statement.execute(
                                    "INSERT INTO ma_operation"
                                        + " (operation_ref,scope_kind,scope_id,operation_id,operation_kind,tenant_id,target_kind,target_id,request_digest,request_json,state,phase,gmt_create,gmt_modified)"
                                        + " VALUES ('invalid','SESSION','scope','invalid','CLOSE"
                                        + " ','tenant','SESSION','target','digest','{}','PENDING','ADMITTED',0,0)"));
            statement.execute(
                    "INSERT INTO ma_resource_ref"
                        + " (owner_kind,owner_ref,owner_revision,resource_id,tenant_id,session_id,gmt_create)"
                        + " VALUES"
                        + " ('JOURNAL','scope',1,'missing','tenant','session'," + ManagedSchemaTime.SQL_NOW + ")");
            byte[] largeBody = new byte[17 * 1024 * 1024];
            largeBody[0] = 1;
            largeBody[largeBody.length - 1] = 2;
            try (var insert =
                    connection.prepareStatement(
                            "INSERT INTO ma_resource ("
                                + "tenant_id,session_id,resource_id,kind,schema_version,byte_length,sha256,storage_kind,inline_bytes,state,gmt_create)"
                                + " VALUES"
                                + " (?,?,?,'message-body/1',1,?,?,'MYSQL_INLINE',?,'PUBLISHED'," + ManagedSchemaTime.SQL_NOW + ")")) {
                insert.setString(1, tenant);
                insert.setString(2, prefix + "session");
                insert.setString(3, "large-message");
                insert.setLong(4, largeBody.length);
                insert.setString(
                        5,
                        java.util.HexFormat.of()
                                .formatHex(
                                        java.security.MessageDigest.getInstance("SHA-256")
                                                .digest(largeBody)));
                insert.setBytes(6, largeBody);
                insert.executeUpdate();
            }
            try (var read =
                    connection.prepareStatement(
                            "SELECT byte_length,OCTET_LENGTH(inline_bytes) FROM ma_resource WHERE"
                                    + " tenant_id=? AND session_id=? AND resource_id=?")) {
                read.setString(1, tenant);
                read.setString(2, prefix + "session");
                read.setString(3, "large-message");
                try (var row = read.executeQuery()) {
                    assertTrue(row.next());
                    assertEquals(largeBody.length, row.getLong(1));
                    assertEquals(largeBody.length, row.getLong(2));
                }
            }
            try (var remove =
                    connection.prepareStatement(
                            "DELETE FROM ma_resource WHERE tenant_id=? AND session_id=? AND resource_id=?")) {
                remove.setString(1, tenant);
                remove.setString(2, prefix + "session");
                remove.setString(3, "large-message");
                remove.executeUpdate();
            }
            statement.execute("CREATE TABLE managed_schema_foreign_witness (value INT NOT NULL)");
            try {
                statement.execute("INSERT INTO managed_schema_foreign_witness VALUES (42)");
                assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
                try (var row =
                        statement.executeQuery(
                                "SELECT value FROM managed_schema_foreign_witness")) {
                    assertTrue(row.next());
                    assertEquals(42, row.getInt(1));
                }
            } finally {
                statement.execute("DROP TABLE managed_schema_foreign_witness");
            }
            ManagedSchema.initialize(source);
            statement.execute(
                    "ALTER TABLE ma_runtime_binding MODIFY is_provision_seeded TINYINT UNSIGNED GENERATED"
                            + " ALWAYS AS (provision_seed_ciphertext IS NULL)");
            try {
                assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
            } finally {
                statement.execute(
                        "ALTER TABLE ma_runtime_binding MODIFY is_provision_seeded TINYINT UNSIGNED GENERATED"
                                + " ALWAYS AS (provision_seed_ciphertext IS NOT NULL)");
            }
            ManagedSchema.initialize(source);
            statement.execute(
                    "ALTER TABLE ma_session_head MODIFY writer_lease_until BIGINT NULL");
            try {
                assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
            } finally {
                statement.execute(
                        "ALTER TABLE ma_session_head MODIFY writer_lease_until BIGINT UNSIGNED NULL");
            }
            ManagedSchema.initialize(source);
            for (String[] column : new String[][] {
                {"is_plan_enabled", "TINYINT NOT NULL DEFAULT 0", "TINYINT UNSIGNED NOT NULL DEFAULT 0"},
                {"child_depth", "INT NULL", "INT UNSIGNED NULL"}
            }) {
                statement.execute("ALTER TABLE ma_session MODIFY " + column[0] + " " + column[1]);
                try {
                    assertThrows(IllegalStateException.class, () -> ManagedSchema.validate(source));
                } finally {
                    statement.execute("ALTER TABLE ma_session MODIFY " + column[0] + " " + column[2]);
                }
                ManagedSchema.validate(source);
            }
            if (mariaDb) {
                String url = connection.getMetaData().getURL();
                DataSource disabledChecks = new DriverManagerDataSource(
                        url + (url.contains("?") ? "&" : "?")
                                + "sessionVariables=check_constraint_checks=0",
                        required("mysql.user"), System.getProperty("mysql.password", ""));
                assertThrows(IllegalStateException.class,
                        () -> ManagedSchema.initialize(disabledChecks));
            } else {
                statement.execute(
                        "ALTER TABLE ma_operation ALTER CHECK ck_ma_operation_kind NOT ENFORCED");
                try {
                    assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
                } finally {
                    statement.execute(
                            "ALTER TABLE ma_operation ALTER CHECK ck_ma_operation_kind ENFORCED");
                }
            }
            String operationCheck = ManagedSchema.migrations().stream()
                    .flatMap(script -> script.sql().lines())
                    .filter(line -> line.contains("CONSTRAINT ck_ma_operation_kind CHECK"))
                    .reduce((first, second) -> second).orElseThrow()
                    .trim()
                    .replaceFirst("^ALTER TABLE ma_operation ADD ", "")
                    .replaceFirst("[,;]$", "");
            statement.execute("ALTER TABLE ma_operation " + dropCheck + "ck_ma_operation_kind");
            ManagedSchema.validate(source);
            statement.execute("ALTER TABLE ma_operation ADD "
                    + operationCheck.replace("'CLOSE'", "'BROKE'"));
            try {
                assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
            } finally {
                statement.execute("ALTER TABLE ma_operation " + dropCheck + "ck_ma_operation_kind");
                statement.execute("ALTER TABLE ma_operation ADD " + operationCheck);
            }
            String resourceCheck =
                    ManagedSchema.ddl()
                            .lines()
                            .filter(
                                    line ->
                                            line.contains(
                                                    "CONSTRAINT ck_ma_resource_length"
                                                            + " CHECK"))
                            .findFirst()
                            .orElseThrow()
                            .trim()
                            .replaceFirst(",$", "");
            statement.execute("ALTER TABLE ma_resource " + dropCheck + "ck_ma_resource_length");
            statement.execute(
                    "ALTER TABLE ma_resource ADD "
                            + resourceCheck.replace("byte_length >= 0", "byte_length >= -1"));
            try {
                assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
            } finally {
                statement.execute(
                        "ALTER TABLE ma_resource " + dropCheck + "ck_ma_resource_length");
                statement.execute("ALTER TABLE ma_resource ADD " + resourceCheck);
            }
            statement.execute("ALTER TABLE ma_session_head " + dropCheck + "ck_ma_head_counters");
            statement.execute(
                    "ALTER TABLE ma_session_head ADD CONSTRAINT ck_ma_head_counters CHECK"
                            + " ((claim_generation >= 0 AND writer_generation IS NULL OR"
                            + " writer_generation >= 0) AND (activation_epoch IS NULL OR"
                            + " activation_epoch >= 0))");
            try {
                assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
            } finally {
                statement.execute("ALTER TABLE ma_session_head " + dropCheck + "ck_ma_head_counters");
                statement.execute(
                        "ALTER TABLE ma_session_head ADD CONSTRAINT ck_ma_head_counters CHECK"
                                + " (claim_generation >= 0 AND (writer_generation IS NULL OR"
                                + " writer_generation >= 0) AND (activation_epoch IS NULL OR"
                                + " activation_epoch >= 0))");
            }
            statement.execute("ALTER TABLE ma_tenant_guard ENGINE=MyISAM");
            try {
                assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
            } finally {
                statement.execute("ALTER TABLE ma_tenant_guard ENGINE=InnoDB");
            }
            ManagedSchema.initialize(source);
            try (var rs = statement.executeQuery(
                    "SELECT CHARACTER_MAXIMUM_LENGTH, COLLATION_NAME FROM information_schema.columns"
                            + " WHERE table_schema = DATABASE() AND table_name = 'ma_tenant_guard'"
                            + " AND column_name = 'tenant_id'")) {
                org.junit.jupiter.api.Assertions.assertTrue(rs.next());
                org.junit.jupiter.api.Assertions.assertEquals(96L, rs.getLong(1));
                org.junit.jupiter.api.Assertions.assertEquals("utf8mb4_bin", rs.getString(2));
            }
        }
    }

    private static void verifyCaptureTimestampDefaults(java.sql.Connection connection, String prefix)
            throws SQLException {
        String scope = insertCaptureWithoutTimestamps(connection, prefix);
        try (var query = connection.prepareStatement(
                "SELECT gmt_create, gmt_modified FROM ma_output_capture WHERE scope_ref=?")) {
            query.setString(1, scope);
            try (var row = query.executeQuery()) {
                assertTrue(row.next());
                assertEquals(0, row.getLong("gmt_create"));
                assertEquals(0, row.getLong("gmt_modified"));
            }
        } finally {
            try (var remove = connection.prepareStatement("DELETE FROM ma_output_capture WHERE scope_ref=?")) {
                remove.setString(1, scope);
                remove.executeUpdate();
            }
        }
    }

    private static String insertCaptureWithoutTimestamps(java.sql.Connection connection, String prefix)
            throws SQLException {
        String tenant = prefix.substring(0, 36);
        String scope = ManagedIdentityRefs.publicationScopeRef(tenant, "workspace", "session");
        try (var insert = connection.prepareStatement(
                "INSERT INTO ma_output_capture (scope_ref,tenant_id,workspace_id,session_id,"
                        + "publication_id,execution_call_id,capture_id,binding_json,binding_digest,token_hash,state,"
                        + "capture_bytes,producer_bytes,admission_bytes) VALUES (?,?,?,?,?,?,?,'{}',?,?,'OPEN',1,1,1)")) {
            insert.setString(1, scope);
            insert.setString(2, tenant);
            insert.setString(3, "workspace");
            insert.setString(4, "session");
            insert.setString(5, "publication");
            insert.setString(6, "execution");
            insert.setString(7, "capture");
            insert.setString(8, ManagedSchemaKeys.key(prefix, "binding"));
            insert.setString(9, ManagedSchemaKeys.key(prefix, "token"));
            assertEquals(1, insert.executeUpdate());
        }
        return scope;
    }

    private static void verifyMaximumStorageScopeKeys(java.sql.Connection connection, String prefix)
            throws Exception {
        // Opaque identities padded to each column's budget: the probe exercises
        // indexed access at maximum width, not reference shape.
        String tenant = prefix.substring(0, 36);
        String session = prefix + "s".repeat(64 - prefix.length());
        String storage = "v".repeat(256);
        String bindingStorage = "v".repeat(256);
        String workspace = prefix + "w".repeat(512 - prefix.length());
        byte[] binding =
                (prefix + "b".repeat(128 - prefix.length())).getBytes(StandardCharsets.UTF_8);
        String request = "r".repeat(3000);
        String scope = "c".repeat(2048);
        String physical = "p".repeat(512);
        try (var insert =
                connection.prepareStatement(
                        "INSERT INTO"
                            + " ma_session(tenant_id,session_id,session_kind,workspace_storage_id,gmt_create,gmt_modified)"
                            + " VALUES(?,?,'CONTROL',?,0,0)")) {
            insert.setString(1, tenant);
            insert.setString(2, session);
            insert.setString(3, storage);
            insert.executeUpdate();
        }
        try {
            try (var invalid =
                    connection.prepareStatement(
                            "UPDATE ma_session SET is_resource_gc_completed=2 WHERE tenant_id=? AND"
                                    + " session_id=?")) {
                invalid.setString(1, tenant);
                invalid.setString(2, session);
                assertThrows(SQLException.class, invalid::executeUpdate);
            }
            try (var insert =
                    connection.prepareStatement(
                            "INSERT INTO"
                                + " ma_session_head(tenant_id,session_id,workspace_id,"
                                + "harness_session_id,head_kind,state,"
                                + "writer_generation,journal_revision,committed_sequence,activation_epoch,gmt_create,gmt_modified)"
                                + " VALUES(?,?,?,?,'MANAGED_SESSION','OPEN',"
                                + "0,0,0,0," + ManagedSchemaTime.SQL_NOW + "," + ManagedSchemaTime.SQL_NOW + ")")) {
                insert.setString(1, tenant);
                insert.setString(2, session);
                insert.setString(3, workspace);
                insert.setString(4, session);
                insert.executeUpdate();
            }
            try (var insert =
                    connection.prepareStatement(
                            "INSERT INTO"
                                + " ma_runtime_binding(binding_id,request_id,scope_id,tenant_id,"
                                + "workspace_id,workspace_generation,canonical_cwd,capability_digest,"
                                + "isolation_class,provisioner_kind,storage_id,runtime_generation,"
                                + "binding_state,attestation_generation,is_drain_requested,operation_generation,record_version,last_active_at)"
                                + " VALUES(?,?,?,?,?,?,'cwd',?,'WORKSPACE',"
                                + "'schema-test',?,1,'ACTIVE',0,FALSE,0,0," + ManagedSchemaTime.SQL_NOW + ")")) {
                insert.setBytes(1, binding);
                insert.setString(2, request);
                insert.setString(3, scope);
                insert.setString(4, tenant);
                insert.setString(5, session);
                insert.setBytes(6, new byte[] {'1'});
                insert.setBytes(7, new byte[] {'c'});
                insert.setString(8, bindingStorage);
                insert.executeUpdate();
            }
            try (var insert =
                    connection.prepareStatement(
                            "INSERT INTO ma_storage_owner(physical_id,binding_id,runtime_generation)"
                                    + " VALUES(?,?,1)")) {
                insert.setString(1, physical);
                insert.setBytes(2, binding);
                insert.executeUpdate();
            }
            // binding_id is VARCHAR(128): a 129-byte value must be refused,
            // pinning 128 as the ceiling rather than the old 2048-byte budget.
            // A distinct physical_id keeps the unconditional unique key out of
            // the way, so the refusal can only come from the column width.
            try (var overflow =
                    connection.prepareStatement(
                            "INSERT INTO ma_storage_owner(physical_id,binding_id,runtime_generation)"
                                    + " VALUES(?,?,1)")) {
                overflow.setString(1, physical + "-overflow");
                overflow.setBytes(2,
                        (prefix + "b".repeat(129 - prefix.length())).getBytes(StandardCharsets.UTF_8));
                assertThrows(SQLException.class, overflow::executeUpdate);
            }
            try (var read =
                    connection.prepareStatement(
                            "SELECT physical_id FROM ma_storage_owner WHERE binding_id=? AND"
                                    + " runtime_generation=1")) {
                read.setBytes(1, binding);
                try (var row = read.executeQuery()) {
                    assertTrue(row.next());
                    assertEquals(physical, row.getString(1));
                    assertFalse(row.next());
                }
            }
            try (var read =
                    connection.prepareStatement(
                            "SELECT session_id FROM ma_session_head FORCE"
                                    + " INDEX(idx_ma_head_workspace) WHERE tenant_id=? AND"
                                    + " workspace_id=?")) {
                read.setString(1, tenant);
                read.setString(2, workspace);
                try (var row = read.executeQuery()) {
                    assertTrue(row.next());
                    assertEquals(session, row.getString(1));
                    assertFalse(row.next());
                }
            }
            try (var read =
                    connection.prepareStatement(
                            "SELECT session_id FROM ma_session FORCE"
                                    + " INDEX(idx_ma_session_storage_scope) WHERE tenant_id=? AND"
                                    + " workspace_storage_id=? AND is_resource_gc_completed=0")) {
                read.setString(1, tenant);
                read.setString(2, storage);
                try (var row = read.executeQuery()) {
                    assertTrue(row.next());
                    assertEquals(session, row.getString(1));
                    assertFalse(row.next());
                }
            }
            try (var read =
                    connection.prepareStatement(
                            "SELECT binding_id FROM ma_runtime_binding FORCE"
                                    + " INDEX(idx_ma_runtime_storage_alias_state) WHERE"
                                    + " tenant_id=? AND storage_id=? AND binding_state='ACTIVE' AND"
                                    + " is_provision_seeded=FALSE")) {
                read.setString(1, tenant);
                read.setString(2, bindingStorage);
                try (var row = read.executeQuery()) {
                    assertTrue(row.next());
                    org.junit.jupiter.api.Assertions.assertArrayEquals(binding, row.getBytes(1));
                    assertFalse(row.next());
                }
            }
            try (var read =
                    connection.prepareStatement(
                            "SELECT runtime_session_id FROM ma_runtime_session FORCE"
                                    + " INDEX(idx_ma_runtime_session_harness) WHERE"
                                    + " harness_session_id=? AND tenant_id=?")) {
                read.setString(1, session);
                read.setString(2, tenant);
                try (var row = read.executeQuery()) {
                    assertFalse(row.next());
                }
            }
        } finally {
            try (var remove =
                    connection.prepareStatement(
                            "DELETE FROM ma_storage_owner WHERE physical_id=?")) {
                remove.setString(1, physical);
                remove.executeUpdate();
            }
            try (var remove =
                    connection.prepareStatement(
                            "DELETE FROM ma_runtime_binding WHERE binding_id=?")) {
                remove.setBytes(1, binding);
                remove.executeUpdate();
            }
            try (var remove =
                    connection.prepareStatement(
                            "DELETE FROM ma_session_head WHERE tenant_id=? AND harness_session_id=?")) {
                remove.setString(1, tenant);
                remove.setString(2, session);
                remove.executeUpdate();
            }
            try (var remove =
                    connection.prepareStatement(
                            "DELETE FROM ma_session WHERE tenant_id=? AND session_id=?")) {
                remove.setString(1, tenant);
                remove.setString(2, session);
                remove.executeUpdate();
            }
        }
    }

    private static String required(String name) {
        String value = System.getProperty(name);
        if (value == null || value.isBlank()) {
            throw new IllegalStateException(
                    name + " is required for the isolated MySQL schema test");
        }
        return value;
    }
}
