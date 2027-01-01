package com.alibaba.qwen.code.runtimebroker.managedschema;

import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.SingleConnectionDataSource;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class ManagedSchemaCatalogTest {
    private static final String BODY = "\n    CONSTRAINT ck_probe CHECK (state = 'OK')\n";

    @Test
    void requiresStrictSessionSqlModeWithoutReadingGlobalDefaults() throws Exception {
        for (String product : new String[] {"MySQL", "MariaDB"}) {
            try (var data = fixture(false)) {
                ManagedSchemaCatalog.requireApplicationCatalog(adapted(data, product, "8.4.11", 1, 1,
                        "STRICT_ALL_TABLES"));
                ManagedSchemaCatalog.requireApplicationCatalog(adapted(data, product, "8.4.11", 1, 1,
                        "NO_ENGINE_SUBSTITUTION,STRICT_TRANS_TABLES"));
                for (String mode : new String[] {"", "NO_STRICT_TRANS_TABLES", "STRICT_ALL_TABLES_DISABLED"}) {
                    var connection = adapted(data, product, "8.4.11", 1, 1, mode);
                    var error = assertThrows(SQLException.class,
                            () -> ManagedSchemaCatalog.requireApplicationCatalog(connection));
                    assertTrue(error.getMessage().contains("requires strict SQL mode"));
                }
            }
        }
    }

    @Test
    void requiresReadCommittedSessionIsolationWithoutReadingGlobalDefaults() throws Exception {
        for (String[] engine : new String[][] {
                {"MySQL", "8.4.11"},
                {"MariaDB", "10.11.18-MariaDB"},
                {"MySQL", "10.11.18-MariaDB"}}) {
            try (var data = fixture(false)) {
                ManagedSchemaCatalog.requireApplicationCatalog(adapted(data, engine[0], engine[1], 1, 1,
                        "STRICT_TRANS_TABLES", "READ-COMMITTED"));
                for (String isolation : new String[] {
                        "", "REPEATABLE-READ", "READ-UNCOMMITTED", "SERIALIZABLE"}) {
                    var connection = adapted(data, engine[0], engine[1], 1, 1, "STRICT_TRANS_TABLES", isolation);
                    var error = assertThrows(SQLException.class,
                            () -> ManagedSchemaCatalog.requireApplicationCatalog(connection));
                    assertTrue(error.getMessage().contains("requires READ COMMITTED transaction isolation"));
                }
            }
        }
    }

    @Test
    void acceptsMariaDbMetadataWithEitherDriverProductName() throws Exception {
        for (String product : new String[] {"MySQL", "MariaDB"}) {
            try (var data = fixture(false)) {
                Connection connection = mariaDb(data, product, 1, 1);
                ManagedSchemaCatalog.requireApplicationCatalog(connection);
                ManagedSchemaCatalog.validateChecks(connection, "ma_operation", BODY);
            }
        }
    }

    @Test
    void acceptsNumericBooleanCaseWithoutAcceptingConstraintDrift() throws Exception {
        String body = "\n    CONSTRAINT ck_probe CHECK (CASE is_resource_gc_completed"
                + " WHEN FALSE THEN 1 WHEN TRUE THEN 1 ELSE 0 END = 1)\n";
        String numeric = "CASE is_resource_gc_completed WHEN 0 THEN 1 WHEN 1 THEN 1 ELSE 0 END = 1";
        try (var data = fixture(false); var update = data.prepareStatement(
                "UPDATE catalog_fixture.check_constraints SET check_clause=?")) {
            Connection connection = mariaDb(data, "MySQL", 1, 1);
            update.setString(1, numeric);
            update.executeUpdate();
            ManagedSchemaCatalog.validateChecks(connection, "ma_operation", body);
            for (String changed : new String[] {
                    numeric.replace("WHEN 1", "WHEN 2"),
                    numeric.replace("WHEN 0", "WHEN 2"),
                    numeric.replace("ELSE 0", "ELSE 1"),
                    numeric.replace("THEN 1", "THEN 0"),
                    numeric.replace("= 1", "<> 1"),
                    numeric.replace("WHEN 0", "WHEN 'FALSE'"),
                    numeric.replace("WHEN 1", "WHEN 'TRUE'")}) {
                update.setString(1, changed);
                update.executeUpdate();
                assertThrows(SQLException.class,
                        () -> ManagedSchemaCatalog.validateChecks(connection, "ma_operation", body),
                        changed);
            }
        }
    }

    @Test
    void acceptsMariaDbNumericBooleansInPlanChecksWithoutAcceptingDrift() throws Exception {
        // MariaDB stores a bare FALSE as 0 and drops the grouping parentheses
        // it can infer from precedence; both V10 plan checks hit this shape.
        String sessionBody = "\n    CONSTRAINT ck_probe CHECK (is_plan_enabled = FALSE"
                + " OR (selected_approval_mode IS NOT NULL AND approval_revision >= 1))\n";
        String sessionStored = "`is_plan_enabled` = 0 or `selected_approval_mode` is not null"
                + " and `approval_revision` >= 1";
        String turnBody = "\n    CONSTRAINT ck_probe CHECK (is_plan_enabled IS NULL"
                + " OR (approval_mode IS NOT NULL AND approval_revision IS NOT NULL"
                + " AND (is_plan_enabled = FALSE OR approval_revision >= 1)))\n";
        String turnStored = "`is_plan_enabled` is null or `approval_mode` is not null"
                + " and `approval_revision` is not null and (`is_plan_enabled` = 0"
                + " or `approval_revision` >= 1)";
        try (var data = fixture(false); var update = data.prepareStatement(
                "UPDATE catalog_fixture.check_constraints SET check_clause=?")) {
            Connection connection = mariaDb(data, "MySQL", 1, 1);
            update.setString(1, sessionStored);
            update.executeUpdate();
            ManagedSchemaCatalog.validateChecks(connection, "ma_operation", sessionBody);
            update.setString(1, turnStored);
            update.executeUpdate();
            ManagedSchemaCatalog.validateChecks(connection, "ma_operation", turnBody);
            String[][] drift = {
                    {sessionBody, sessionStored.replace(">= 1", ">= 2")},
                    {sessionBody, sessionStored.replace("`is_plan_enabled` = 0", "`is_plan_enabled` = 1")},
                    {turnBody, turnStored.replace(" is null or", " is not null or")},
                    {turnBody, turnStored.replace("`is_plan_enabled` = 0", "`is_plan_enabled` = 1")}};
            for (String[] arm : drift) {
                update.setString(1, arm[1]);
                update.executeUpdate();
                assertThrows(SQLException.class,
                        () -> ManagedSchemaCatalog.validateChecks(connection, "ma_operation", arm[0]),
                        arm[1]);
            }
        }
    }

    @Test
    void acceptsMySqlByteLengthAliasWithoutAcceptingConstraintDrift() throws Exception {
        for (String mode : new String[] {"selected_approval_mode", "approval_mode"}) {
            String body = "\n    CONSTRAINT ck_probe CHECK (permission_rules_json IS NULL OR ("
                    + mode + " IS NOT NULL AND approval_revision >= 1"
                    + " AND OCTET_LENGTH(permission_rules_json) <= 8192))\n";
            String stored = "`permission_rules_json` is null or (`" + mode + "` is not null"
                    + " and `approval_revision` >= 1 and length(`permission_rules_json`) <= 8192)";
            try (var data = fixture(true); var update = data.prepareStatement(
                    "UPDATE catalog_fixture.check_constraints SET check_clause=?")) {
                update.setString(1, stored);
                update.executeUpdate();
                ManagedSchemaCatalog.validateChecks(data, "ma_operation", body);
                for (String changed : new String[] {
                        stored.replace("length(", "char_length("),
                        stored.replace("8192", "8193"),
                        stored.replace("<=", "<"),
                        stored.replace(">= 1", ">= 0"),
                        stored.replace(" is null or", " is not null or")}) {
                    update.setString(1, changed);
                    update.executeUpdate();
                    assertThrows(SQLException.class,
                            () -> ManagedSchemaCatalog.validateChecks(data, "ma_operation", body),
                            changed);
                }
            }
        }
        String childProofBody = "\n    CONSTRAINT ck_probe CHECK (external_package_child_proof_json IS NULL OR ("
                + "parent_session_id IS NOT NULL AND child_depth = 1"
                + " AND OCTET_LENGTH(external_package_child_proof_json) <= 65536))\n";
        String childProofStored = "(`external_package_child_proof_json` is null) or ((`parent_session_id` is not null)"
                + " and (`child_depth` = 1) and (length(`external_package_child_proof_json`) <= 65536))";
        try (var data = fixture(true); var update = data.prepareStatement(
                "UPDATE catalog_fixture.check_constraints SET check_clause=?")) {
            update.setString(1, childProofStored);
            update.executeUpdate();
            ManagedSchemaCatalog.validateChecks(data, "ma_operation", childProofBody);
            update.setString(1, childProofStored.replace("65536", "65537"));
            update.executeUpdate();
            assertThrows(SQLException.class,
                    () -> ManagedSchemaCatalog.validateChecks(data, "ma_operation", childProofBody));
        }
    }

    @Test
    void doesNotNormalizeByteLengthNamesInsideStringLiterals() throws Exception {
        String body = "\n    CONSTRAINT ck_probe CHECK (state = 'octet_length')\n";
        try (var data = fixture(true); var update = data.prepareStatement(
                "UPDATE catalog_fixture.check_constraints SET check_clause=?")) {
            update.setString(1, "state = 'octet_length'");
            update.executeUpdate();
            ManagedSchemaCatalog.validateChecks(data, "ma_operation", body);
            update.setString(1, "state = 'length'");
            update.executeUpdate();
            assertThrows(SQLException.class,
                    () -> ManagedSchemaCatalog.validateChecks(data, "ma_operation", body));
        }
    }

    @Test
    void acceptsNumericGeneratedBooleansWithoutAcceptingExpressionDrift() throws Exception {
        String body = "\n    is_probe_pending BOOLEAN GENERATED ALWAYS AS (COALESCE("
                + "probe_kind = 'probe/1' OR probe_key IS NOT NULL, FALSE))\n";
        String numeric = "coalesce(`probe_kind` = 'probe/1'"
                + " or `probe_key` is not null,0)";
        try (var data = fixture(false); var update = data.prepareStatement(
                "UPDATE catalog_fixture.columns SET generation_expression=?")) {
            Connection connection = mariaDb(data, "MySQL", 1, 1);
            update.setString(1, numeric);
            update.executeUpdate();
            ManagedSchemaCatalog.validateGeneratedColumns(connection, "ma_generated_probe", body);
            for (String changed : new String[] {
                    numeric.replace(",0)", ",1)"),
                    numeric.replace(",0)", ",'FALSE')"),
                    numeric.replace(" = ", " <> ")}) {
                update.setString(1, changed);
                update.executeUpdate();
                assertThrows(SQLException.class,
                        () -> ManagedSchemaCatalog.validateGeneratedColumns(connection, "ma_generated_probe", body),
                        changed);
            }
        }
    }

    @Test
    void rejectsNonTransactionalTablesWithEitherMariaDbDriverProductName() throws Exception {
        for (String product : new String[] {"MySQL", "MariaDB"}) {
            try (var data = fixture(false); var statement = data.createStatement()) {
                for (String table : ManagedSchemaContract.TABLES) {
                    statement.execute("CREATE TABLE " + table + " (witness INT)");
                }
                Connection connection = mariaDb(data, product, 1, 1);
                SQLException error = assertThrows(SQLException.class,
                        () -> ManagedSchemaCatalog.validate(connection, ManagedSchema.ddl()));
                assertTrue(error.getMessage().contains("requires InnoDB: MA_TENANT_GUARD"),
                        error.getMessage());
            }
        }
    }

    @Test
    void rejectsDisabledMariaDbGlobalOrSessionChecks() throws Exception {
        for (int[] settings : new int[][] {{0, 1}, {1, 0}}) {
            try (var data = fixture(false)) {
                Connection connection = mariaDb(data, "MySQL", settings[0], settings[1]);
                assertThrows(SQLException.class,
                        () -> ManagedSchemaCatalog.requireApplicationCatalog(connection));
            }
        }
    }

    @Test
    void missingCheckDoesNotHideAnInvalidOrUnreadableSibling() throws Exception {
        String body = "\n    CONSTRAINT ck_absent CHECK (state <> 'NEW')," + BODY;
        try (var data = fixture(true); var statement = data.createStatement()) {
            ManagedSchemaCatalog.validateChecks(data, "ma_operation", body);
            statement.execute("UPDATE catalog_fixture.table_constraints SET enforced='NO'");
            assertThrows(SQLException.class,
                    () -> ManagedSchemaCatalog.validateChecks(data, "ma_operation", body));
            statement.execute("UPDATE catalog_fixture.table_constraints SET enforced='YES'");
            statement.execute("UPDATE catalog_fixture.check_constraints SET check_clause='1 = 0'");
            assertThrows(SQLException.class,
                    () -> ManagedSchemaCatalog.validateChecks(data, "ma_operation", body));
            statement.execute("DELETE FROM catalog_fixture.check_constraints");
            assertThrows(SQLException.class,
                    () -> ManagedSchemaCatalog.validateChecks(data, "ma_operation", body));
            statement.execute("DELETE FROM catalog_fixture.table_constraints");
            ManagedSchemaCatalog.validateChecks(data, "ma_operation", body);
            ManagedSchemaCatalog.validateChecks(
                    mariaDb(data, "MySQL", 1, 1), "ma_operation", body);
        }
    }

    @Test
    void stillRejectsMySqlNotEnforcedAndBothEnginesExpressionDrift() throws Exception {
        try (var data = fixture(true); var statement = data.createStatement()) {
            ManagedSchemaCatalog.validateChecks(data, "ma_operation", BODY);
            statement.execute("UPDATE catalog_fixture.table_constraints SET enforced='NO'");
            assertThrows(SQLException.class,
                    () -> ManagedSchemaCatalog.validateChecks(data, "ma_operation", BODY));
            statement.execute("UPDATE catalog_fixture.table_constraints SET enforced='YES'");
            statement.execute("UPDATE catalog_fixture.check_constraints SET check_clause='state <> ''OK''' ");
            assertThrows(SQLException.class,
                    () -> ManagedSchemaCatalog.validateChecks(data, "ma_operation", BODY));
            assertThrows(SQLException.class,
                    () -> ManagedSchemaCatalog.validateChecks(mariaDb(data, "MySQL", 1, 1),
                            "ma_operation", BODY));
        }
    }

    @Test
    void validatesFullSchemaWithSchemaWideQueriesInsteadOfPerTableLookups() throws Exception {
        var url = "jdbc:h2:mem:catalog-bulk-" + UUID.randomUUID() + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE";
        try (var raw = DriverManager.getConnection(url)) {
            ManagedSchema.initialize(new SingleConnectionDataSource(raw, true));
            var metadataCalls = new AtomicInteger();
            var preparedStatements = new AtomicInteger();
            DatabaseMetaData countingMetadata = (DatabaseMetaData) Proxy.newProxyInstance(
                    ManagedSchemaCatalogTest.class.getClassLoader(),
                    new Class<?>[] {DatabaseMetaData.class},
                    (proxy, method, args) -> {
                        if (method.getName().startsWith("get")
                                && java.sql.ResultSet.class.equals(method.getReturnType())) {
                            metadataCalls.incrementAndGet();
                        }
                        return invoke(method, raw.getMetaData(), args);
                    });
            Connection countingConnection = (Connection) Proxy.newProxyInstance(
                    ManagedSchemaCatalogTest.class.getClassLoader(),
                    new Class<?>[] {Connection.class},
                    (proxy, method, args) -> {
                        if ("getMetaData".equals(method.getName())) {
                            return countingMetadata;
                        }
                        if ("prepareStatement".equals(method.getName())) {
                            preparedStatements.incrementAndGet();
                        }
                        return invoke(method, raw, args);
                    });
            ManagedSchema.validate(new SingleConnectionDataSource(countingConnection, true));
            // Schema-wide validation issues O(1) metadata + SQL calls regardless of table count (63+ tables).
            assertTrue(metadataCalls.get() <= 2, "Expected <= 2 metadata ResultSet calls, got " + metadataCalls.get());
            assertTrue(preparedStatements.get() <= 6,
                    "Expected <= 6 prepared statements, got " + preparedStatements.get());
            // Schema-wide foreign key check still rejects any added foreign key constraint.
            try (var st = raw.createStatement()) {
                st.execute("ALTER TABLE ma_session ADD CONSTRAINT fk_probe_tenant"
                        + " FOREIGN KEY (tenant_id) REFERENCES ma_tenant_guard(tenant_id)");
            }
            var fkError = assertThrows(IllegalStateException.class,
                    () -> ManagedSchema.validate(new SingleConnectionDataSource(raw, true)));
            assertTrue(fkError.getCause() != null
                    && fkError.getCause().getMessage().contains("must not contain foreign keys: ma_session"),
                    String.valueOf(fkError.getCause()));
        }
    }

    @Test
    void fullSchemaSnapshotRejectsDisabledAndUnreadableChecksWhileAllowingAbsentOnes() throws Exception {
        var url = "jdbc:h2:mem:catalog-check-states-" + UUID.randomUUID() + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE";
        try (var raw = DriverManager.getConnection(url)) {
            ManagedSchema.initialize(new SingleConnectionDataSource(raw, true));
            // 1. Disabled CHECK (ENFORCED = 'NO') must fail closed through the full-schema snapshot path.
            Connection disabledCheckConnection = (Connection) Proxy.newProxyInstance(
                    ManagedSchemaCatalogTest.class.getClassLoader(),
                    new Class<?>[] {Connection.class},
                    (proxy, method, args) -> {
                        if ("prepareStatement".equals(method.getName())
                                && ((String) args[0]).contains("INFORMATION_SCHEMA.CHECK_CONSTRAINTS")) {
                            args[0] = ((String) args[0]).replace(
                                    "t.ENFORCED",
                                    "CASE WHEN LOWER(t.CONSTRAINT_NAME) = 'ck_ma_operation_kind'"
                                            + " THEN 'NO' ELSE t.ENFORCED END");
                        }
                        return invoke(method, raw, args);
                    });
            var disabledError = assertThrows(IllegalStateException.class,
                    () -> ManagedSchema.validate(new SingleConnectionDataSource(disabledCheckConnection, true)));
            assertTrue(disabledError.getCause() != null
                    && disabledError.getCause().getMessage()
                            .contains("Managed schema check differs: ma_operation.ck_ma_operation_kind")
                    && disabledError.getCause().getMessage().contains("actual=null"),
                    String.valueOf(disabledError.getCause()));

            // 2. Unreadable CHECK (present in TABLE_CONSTRAINTS, missing from CHECK_CONSTRAINTS) must fail closed.
            Connection unreadableCheckConnection = (Connection) Proxy.newProxyInstance(
                    ManagedSchemaCatalogTest.class.getClassLoader(),
                    new Class<?>[] {Connection.class},
                    (proxy, method, args) -> {
                        if ("prepareStatement".equals(method.getName())
                                && ((String) args[0]).contains("INFORMATION_SCHEMA.CHECK_CONSTRAINTS")) {
                            args[0] = ((String) args[0]).replace(
                                    "AND c.CONSTRAINT_NAME = t.CONSTRAINT_NAME",
                                    "AND c.CONSTRAINT_NAME = t.CONSTRAINT_NAME"
                                            + " AND LOWER(c.CONSTRAINT_NAME) <> 'ck_ma_operation_kind'");
                        }
                        return invoke(method, raw, args);
                    });
            var unreadableError = assertThrows(IllegalStateException.class,
                    () -> ManagedSchema.validate(new SingleConnectionDataSource(unreadableCheckConnection, true)));
            assertTrue(unreadableError.getCause() != null
                    && unreadableError.getCause().getMessage()
                            .contains("Managed schema check differs: ma_operation.ck_ma_operation_kind")
                    && unreadableError.getCause().getMessage().contains("actual=null"),
                    String.valueOf(unreadableError.getCause()));

            // 3. Genuinely absent CHECK (dropped from TABLE_CONSTRAINTS) remains accepted per #21306.
            try (var st = raw.createStatement()) {
                st.execute("ALTER TABLE ma_operation DROP CONSTRAINT ck_ma_operation_kind");
            }
            ManagedSchema.validate(new SingleConnectionDataSource(raw, true));
        }
    }

    @Test
    void parsesUnindentedMultiLineAndQuotedSemicolonDdlWithoutFormattingSensitivity() throws Exception {
        String body = """
            -- unindented column with same-line generated comment and semicolons/parens in comments
            is_probe_pending
                BOOLEAN
                GENERATED ALWAYS AS (
                    COALESCE(probe_kind = 'probe/1' OR probe_key IS NOT NULL, FALSE)
                ) COMMENT 'same-line comment; with (parentheses), commas, and -- dashes',
            CONSTRAINT
                ck_probe
                CHECK (
                    state = 'OK'
                )
            """;
        String numeric = "coalesce(`probe_kind` = 'probe/1' or `probe_key` is not null,0)";
        try (var data = fixture(true);
                var updateGen = data.prepareStatement(
                        "UPDATE catalog_fixture.columns SET generation_expression=?");
                var updateChk = data.prepareStatement(
                        "UPDATE catalog_fixture.check_constraints SET check_clause=?")) {
            updateGen.setString(1, numeric);
            updateGen.executeUpdate();
            updateChk.setString(1, "(state = 'OK')");
            updateChk.executeUpdate();
            ManagedSchemaCatalog.validateGeneratedColumns(
                    mariaDb(data, "MySQL", 1, 1), "ma_generated_probe", body);
            ManagedSchemaCatalog.validateChecks(data, "ma_operation", body);
        }

        // Canonical V1 DDL remains valid when arbitrary 4-space indentation is collapsed or tabs are used.
        String unindentedDdl = ManagedSchema.ddl().replaceAll("(?m)^    ", "\t");
        var statements = ManagedSchemaDdlParser.splitStatements(
                "CREATE TABLE ma_probe (id BIGINT COMMENT 'semi;colon') ENGINE=InnoDB;\n-- trailing\n");
        assertTrue(statements.size() == 1 && statements.getFirst().contains("semi;colon"));
        var parsedCanonical = ManagedSchemaDdlParser.parse(ManagedSchema.ddl());
        var parsedTabIndented = ManagedSchemaDdlParser.parse(unindentedDdl);
        org.junit.jupiter.api.Assertions.assertEquals(parsedCanonical, parsedTabIndented);
    }

    @Test
    void validatesTextColumnMetadataAndRejectsNarrowOrMismatchedTypes() throws Exception {
        String textTableDdl = """
                CREATE TABLE ma_text_meta (
                    id VARCHAR(32) NOT NULL,
                    payload TEXT NULL,
                    wide_body LONGTEXT NULL,
                    CONSTRAINT pk_text_meta PRIMARY KEY (id)
                ) ENGINE=InnoDB;
                """;
        var parsed = ManagedSchemaDdlParser.parse(textTableDdl);
        var tables = java.util.Set.of("ma_text_meta");
        var url = "jdbc:h2:mem:catalog-text-" + UUID.randomUUID() + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE";
        try (var raw = DriverManager.getConnection(url);
                var stmt = raw.createStatement()) {
            stmt.execute(textTableDdl);
            ManagedSchemaCatalog.validate(raw, parsed, tables, false);

            // Narrow VARCHAR fails the TEXT capacity floor on H2 as well.
            stmt.execute("ALTER TABLE ma_text_meta MODIFY COLUMN payload VARCHAR(8192) NULL");
            var narrowError = assertThrows(SQLException.class,
                    () -> ManagedSchemaCatalog.validate(raw, parsed, tables, false));
            assertTrue(narrowError.getMessage().contains("Managed schema body capacity differs: ma_text_meta.payload"),
                    narrowError.getMessage());

            // Non-character column fails compatibleType.
            stmt.execute("ALTER TABLE ma_text_meta MODIFY COLUMN payload BIGINT NULL");
            var incompatibleError = assertThrows(SQLException.class,
                    () -> ManagedSchemaCatalog.validate(raw, parsed, tables, false));
            assertTrue(incompatibleError.getMessage().contains("Managed schema column type differs: ma_text_meta.payload"),
                    incompatibleError.getMessage());

            // Restore TEXT and verify simulated MySQL metadata accepts TEXT (16383 utf8mb4 chars)
            // and rejects LONGTEXT, MEDIUMTEXT, TINYTEXT, VARCHAR for TEXT, as well as TEXT for LONGTEXT.
            stmt.execute("ALTER TABLE ma_text_meta MODIFY COLUMN payload TEXT NULL");
            ManagedSchemaCatalog.validate(
                    mySqlTextProxy(raw, "TEXT", java.sql.Types.LONGVARCHAR, 16_383,
                            "LONGTEXT", java.sql.Types.LONGVARCHAR, Integer.MAX_VALUE),
                    parsed, tables, false);

            for (Object[] badPayload : new Object[][] {
                    {"LONGTEXT", java.sql.Types.LONGVARCHAR, Integer.MAX_VALUE, "storage type differs"},
                    {"MEDIUMTEXT", java.sql.Types.LONGVARCHAR, 4_194_303, "storage type differs"},
                    {"VARCHAR", java.sql.Types.VARCHAR, 16_383, "storage type differs"},
                    {"TINYTEXT", java.sql.Types.VARCHAR, 63, "capacity differs"}
            }) {
                var mismatch = assertThrows(SQLException.class,
                        () -> ManagedSchemaCatalog.validate(
                                mySqlTextProxy(raw, (String) badPayload[0], (int) badPayload[1], (int) badPayload[2],
                                        "LONGTEXT", java.sql.Types.LONGVARCHAR, Integer.MAX_VALUE),
                                parsed, tables, false));
                assertTrue(mismatch.getMessage().contains((String) badPayload[3]),
                        badPayload[0] + ": " + mismatch.getMessage());
            }

            var narrowedLongtext = assertThrows(SQLException.class,
                    () -> ManagedSchemaCatalog.validate(
                            mySqlTextProxy(raw, "TEXT", java.sql.Types.LONGVARCHAR, 16_383,
                                    "TEXT", java.sql.Types.LONGVARCHAR, 16_383),
                            parsed, tables, false));
            assertTrue(narrowedLongtext.getMessage().contains("Managed schema body capacity differs: ma_text_meta.wide_body"),
                    narrowedLongtext.getMessage());
        }
    }

    private static Connection mySqlTextProxy(
            Connection raw,
            String payloadTypeName,
            int payloadDataType,
            int payloadSize,
            String wideTypeName,
            int wideDataType,
            int wideSize) {
        DatabaseMetaData metadata = (DatabaseMetaData) Proxy.newProxyInstance(
                ManagedSchemaCatalogTest.class.getClassLoader(),
                new Class<?>[] {DatabaseMetaData.class},
                (proxy, method, args) -> {
                    if ("getDatabaseProductName".equals(method.getName())) {
                        return "MySQL";
                    }
                    if ("getDatabaseProductVersion".equals(method.getName())) {
                        return "8.4.11";
                    }
                    if ("getColumns".equals(method.getName())) {
                        java.sql.ResultSet rs = (java.sql.ResultSet) invoke(method, raw.getMetaData(), args);
                        return Proxy.newProxyInstance(
                                ManagedSchemaCatalogTest.class.getClassLoader(),
                                new Class<?>[] {java.sql.ResultSet.class},
                                (rsProxy, rsMethod, rsArgs) -> {
                                    if (("getString".equals(rsMethod.getName()) || "getInt".equals(rsMethod.getName()))
                                            && rsArgs != null && rsArgs.length == 1 && rsArgs[0] instanceof String col) {
                                        String columnName = rs.getString("COLUMN_NAME");
                                        if ("payload".equalsIgnoreCase(columnName)) {
                                            if ("TYPE_NAME".equals(col)) {
                                                return payloadTypeName;
                                            }
                                            if ("DATA_TYPE".equals(col)) {
                                                return payloadDataType;
                                            }
                                            if ("COLUMN_SIZE".equals(col)) {
                                                return payloadSize;
                                            }
                                        }
                                        if ("wide_body".equalsIgnoreCase(columnName)) {
                                            if ("TYPE_NAME".equals(col)) {
                                                return wideTypeName;
                                            }
                                            if ("DATA_TYPE".equals(col)) {
                                                return wideDataType;
                                            }
                                            if ("COLUMN_SIZE".equals(col)) {
                                                return wideSize;
                                            }
                                        }
                                    }
                                    return invoke(rsMethod, rs, rsArgs);
                                });
                    }
                    return invoke(method, raw.getMetaData(), args);
                });
        return (Connection) Proxy.newProxyInstance(
                ManagedSchemaCatalogTest.class.getClassLoader(),
                new Class<?>[] {Connection.class},
                (proxy, method, args) -> {
                    if ("getMetaData".equals(method.getName())) {
                        return metadata;
                    }
                    if ("prepareStatement".equals(method.getName())) {
                        String sql = (String) args[0];
                        if ("SELECT @@SESSION.sql_mode".equals(sql)) {
                            args[0] = "SELECT 'STRICT_TRANS_TABLES'";
                        } else if ("SELECT @@SESSION.transaction_isolation".equals(sql)) {
                            args[0] = "SELECT 'READ-COMMITTED'";
                        } else if (sql.startsWith("SELECT TABLE_NAME, ENGINE")) {
                            args[0] = "SELECT TABLE_NAME, 'InnoDB' AS ENGINE FROM INFORMATION_SCHEMA.TABLES"
                                    + " WHERE TABLE_SCHEMA = ?";
                        } else if (sql.contains("COLUMN_TYPE, COLLATION_NAME, GENERATION_EXPRESSION")) {
                            args[0] = "SELECT TABLE_NAME, COLUMN_NAME, 'varchar(32)' AS COLUMN_TYPE,"
                                    + " 'utf8mb4_bin' AS COLLATION_NAME, GENERATION_EXPRESSION"
                                    + " FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ?";
                        } else if (sql.contains("INFORMATION_SCHEMA.STATISTICS")) {
                            args[0] = "SELECT TABLE_NAME, 'PRIMARY' AS INDEX_NAME, 0 AS NON_UNIQUE,"
                                    + " 1 AS SEQ_IN_INDEX, 'id' AS COLUMN_NAME, CAST(NULL AS INT) AS SUB_PART"
                                    + " FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ?"
                                    + " AND LOWER(TABLE_NAME) = 'ma_text_meta'";
                        }
                    }
                    return invoke(method, raw, args);
                });
    }

    private static Connection fixture(boolean enforcedColumn) throws SQLException {
        Connection data = DriverManager.getConnection("jdbc:h2:mem:catalog-" + UUID.randomUUID());
        try (var statement = data.createStatement()) {
            statement.execute("CREATE SCHEMA catalog_fixture");
            statement.execute("CREATE TABLE catalog_fixture.columns"
                    + " (column_name VARCHAR, generation_expression VARCHAR, table_schema VARCHAR, table_name VARCHAR)");
            statement.execute("INSERT INTO catalog_fixture.columns"
                    + " VALUES ('is_probe_pending',NULL,'PUBLIC','MA_GENERATED_PROBE')");
            statement.execute("CREATE TABLE catalog_fixture.table_constraints"
                    + " (constraint_name VARCHAR, constraint_schema VARCHAR, table_schema VARCHAR,"
                    + " table_name VARCHAR, constraint_type VARCHAR"
                    + (enforcedColumn ? ", enforced VARCHAR DEFAULT 'YES'" : "") + ")");
            statement.execute("CREATE TABLE catalog_fixture.check_constraints"
                    + " (constraint_name VARCHAR, constraint_schema VARCHAR, check_clause VARCHAR)");
            statement.execute("INSERT INTO catalog_fixture.table_constraints"
                    + " VALUES ('ck_probe','PUBLIC','PUBLIC','MA_OPERATION','CHECK'"
                    + (enforcedColumn ? ",'YES'" : "") + ")");
            statement.execute("INSERT INTO catalog_fixture.check_constraints"
                    + " VALUES ('ck_probe','PUBLIC','(state = ''OK'')')");
        }
        return adapted(data, "MySQL", "8.4.11", 1, 1, "STRICT_TRANS_TABLES");
    }

    private static Connection mariaDb(Connection data, String product, int global, int session) {
        return adapted(data, product, "10.11.18-MariaDB", global, session,
                "STRICT_TRANS_TABLES");
    }

    private static Connection adapted(Connection data, String product, String version,
            int global, int session, String sessionMode) {
        return adapted(data, product, version, global, session, sessionMode, "READ-COMMITTED");
    }

    private static Connection adapted(Connection data, String product, String version,
            int global, int session, String sessionMode, String sessionIsolation) {
        DatabaseMetaData metadata = (DatabaseMetaData) Proxy.newProxyInstance(
                ManagedSchemaCatalogTest.class.getClassLoader(), new Class<?>[] {DatabaseMetaData.class},
                (proxy, method, args) -> switch (method.getName()) {
                    case "getDatabaseProductName" -> product;
                    case "getDatabaseProductVersion" -> version;
                    default -> invoke(method, data.getMetaData(), args);
                });
        boolean mariaDb = "MariaDB".equals(product) || version.toLowerCase(java.util.Locale.ROOT).contains("mariadb");
        return (Connection) Proxy.newProxyInstance(ManagedSchemaCatalogTest.class.getClassLoader(),
                new Class<?>[] {Connection.class}, (proxy, method, args) -> {
                    if ("getMetaData".equals(method.getName())) {
                        return metadata;
                    }
                    if ("prepareStatement".equals(method.getName())) {
                        String sql = (String) args[0];
                        if (sql.contains("@@GLOBAL.sql_mode")
                                || sql.contains("@@GLOBAL.transaction_isolation")
                                || sql.contains("@@GLOBAL.tx_isolation")) {
                            throw new AssertionError("Schema admission must not require global SQL defaults");
                        } else if (sql.equals("SELECT @@SESSION.sql_mode")) {
                            args[0] = "SELECT '" + sessionMode + "'";
                        } else if (sql.equals(mariaDb
                                ? "SELECT @@SESSION.tx_isolation"
                                : "SELECT @@SESSION.transaction_isolation")) {
                            args[0] = "SELECT '" + sessionIsolation + "'";
                        } else {
                            args[0] = sql.contains("@@GLOBAL.check_constraint_checks")
                                    ? "SELECT " + global + ", " + session
                                    : sql.startsWith("SELECT TABLE_NAME, ENGINE")
                                            ? "SELECT TABLE_NAME, CASE WHEN TABLE_NAME='MA_TENANT_GUARD'"
                                                    + " THEN 'MyISAM' ELSE 'InnoDB' END AS ENGINE FROM"
                                                    + " INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ?"
                                            : sql.replace("INFORMATION_SCHEMA.TABLE_CONSTRAINTS", "catalog_fixture.table_constraints")
                                            .replace("INFORMATION_SCHEMA.CHECK_CONSTRAINTS", "catalog_fixture.check_constraints")
                                            .replace("INFORMATION_SCHEMA.COLUMNS", "catalog_fixture.columns");
                        }
                    }
                    return invoke(method, data, args);
                });
    }

    private static Object invoke(java.lang.reflect.Method method, Object target, Object[] args)
            throws Throwable {
        try {
            return method.invoke(target, args);
        } catch (InvocationTargetException error) {
            throw error.getCause();
        }
    }
}
