package com.alibaba.qwen.code.runtimebroker.managedschema;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaCatalogSnapshot.ColumnMeta;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaCatalogSnapshot.TableKeys;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaDdlParser.CheckSpec;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaDdlParser.ColumnSpec;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaDdlParser.IndexSpec;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaDdlParser.ParsedDdl;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaDdlParser.TableSpec;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaDdlParser.UniqueKeySpec;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract;

import java.sql.Connection;
import java.sql.SQLException;
import java.sql.Types;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.regex.Pattern;

/** Catalog validation derived from the one canonical DDL resource. */
final class ManagedSchemaCatalog {
    private static final Pattern SHAPE_TOKEN = Pattern.compile(
            "'(?:[^']|'')*'|[a-zA-Z_][a-zA-Z0-9_]*|[0-9]+|>=|<=|<>|!=|[()=+*/<>-]");
    private static final Pattern EXPRESSION_TOKEN = Pattern.compile(
            "'(?:[^']|'')*'|[a-zA-Z_][a-zA-Z0-9_]*|[0-9]+|>=|<=|<>|!=|[=+*/<>-]");
    private static final Pattern PORTABLE_LITERAL = Pattern.compile(
            "(?i)x'([0-9a-f]*)'|0x([0-9a-f]+)|'(?:[^']|'')*'|_[a-zA-Z0-9]+(?=')");

    private static final String COMPATIBLE_DESCRIPTION = "compat ";

    private ManagedSchemaCatalog() {}

    static void requireApplicationCatalog(Connection connection) throws SQLException {
        String product = connection.getMetaData().getDatabaseProductName();
        if ("MySQL".equals(product) || "MariaDB".equals(product)) {
            String name = connection.getCatalog();
            if (name == null || name.isBlank()
                    || Set.of("mysql", "sys", "information_schema", "performance_schema")
                            .contains(lower(name))) {
                throw new SQLException("Managed schema requires a dedicated application catalog;"
                        + " system or missing catalog refused before DDL: " + name);
            }
            try (var statement = connection.prepareStatement("SELECT @@SESSION.sql_mode");
                    var result = statement.executeQuery()) {
                if (!result.next() || !strictSqlMode(result.getString(1))) {
                    throw new SQLException("Managed schema requires strict SQL mode"
                            + " (STRICT_TRANS_TABLES or STRICT_ALL_TABLES) for the current session;"
                            + " refused before DDL");
                }
            }
            String isolation = sessionTransactionIsolation(connection);
            if (isolation == null || !"READ-COMMITTED".equalsIgnoreCase(isolation.trim())) {
                throw new SQLException("Managed schema requires READ COMMITTED transaction isolation"
                        + " for the current session; refused before DDL");
            }
            if (isMariaDb(connection)) {
                try (var statement = connection.prepareStatement(
                        "SELECT @@GLOBAL.check_constraint_checks, @@SESSION.check_constraint_checks");
                        var result = statement.executeQuery()) {
                    if (!result.next() || result.getInt(1) != 1 || result.getInt(2) != 1) {
                        throw new SQLException("Managed schema requires MariaDB CHECK enforcement"
                                + " globally and for the current session; refused before DDL");
                    }
                }
            }
        }
    }

    private static String sessionTransactionIsolation(Connection connection) throws SQLException {
        // Query the server session variable directly instead of Connection.getTransactionIsolation(),
        // which pooled wrappers such as Druid cache at physical connection creation time.
        try (var statement = isMariaDb(connection)
                        ? connection.prepareStatement("SELECT @@SESSION.tx_isolation")
                        : connection.prepareStatement("SELECT @@SESSION.transaction_isolation");
                var result = statement.executeQuery()) {
            return result.next() ? result.getString(1) : null;
        }
    }

    private static boolean strictSqlMode(String modes) {
        for (String mode : modes.split(",")) {
            if ("STRICT_TRANS_TABLES".equalsIgnoreCase(mode.trim())
                    || "STRICT_ALL_TABLES".equalsIgnoreCase(mode.trim())) {
                return true;
            }
        }
        return false;
    }

    private static boolean isMariaDb(Connection connection) throws SQLException {
        var metadata = connection.getMetaData();
        String version = metadata.getDatabaseProductVersion();
        return "MariaDB".equals(metadata.getDatabaseProductName())
                || version != null && lower(version).contains("mariadb");
    }

    record CatalogTables(Map<String, String> tables, boolean hasHistory) {}

    record FutureHistory(boolean compatible, boolean incompatible, String message) {
        static final FutureHistory NONE = new FutureHistory(false, false, null);
        static final FutureHistory COMPATIBLE = new FutureHistory(true, false, null);

        static FutureHistory incompatible(String message) {
            return new FutureHistory(false, true, message);
        }
    }

    static Map<String, String> tables(Connection connection) throws SQLException {
        return catalogTables(connection).tables();
    }

    static CatalogTables catalogTables(Connection connection) throws SQLException {
        requireApplicationCatalog(connection);
        Map<String, String> tables = new LinkedHashMap<>();
        try (var result =
                connection
                        .getMetaData()
                        .getTables(
                                connection.getCatalog(),
                                connection.getSchema(),
                                "%",
                                new String[] {"TABLE", "VIEW"})) {
            while (result.next()) {
                tables.put(lower(result.getString("TABLE_NAME")), result.getString("TABLE_TYPE"));
            }
        }
        String history = tables.remove("flyway_schema_history");
        if (history != null && history.toUpperCase(Locale.ROOT).contains("VIEW")) {
            throw new SQLException("Flyway history must be a table");
        }
        return new CatalogTables(tables, history != null);
    }

    static boolean hasHistory(Connection connection) throws SQLException {
        try (var rows =
                connection
                        .getMetaData()
                        .getTables(
                                connection.getCatalog(),
                                connection.getSchema(),
                                storedName(connection, "flyway_schema_history"),
                                new String[] {"TABLE", "VIEW"})) {
            return rows.next();
        }
    }

    static List<String> appliedHistoryVersions(Connection connection) throws SQLException {
        if (!hasHistory(connection)) {
            return List.of();
        }
        List<String> versions = new ArrayList<>();
        try (var statement =
                connection.prepareStatement(
                        "SELECT version FROM flyway_schema_history"
                                + " WHERE success = TRUE AND version IS NOT NULL"
                                + " ORDER BY installed_rank")) {
            try (var rows = statement.executeQuery()) {
                while (rows.next()) {
                    String version = rows.getString(1);
                    if (version != null && !version.isBlank()) {
                        versions.add(version.trim());
                    }
                }
            }
        }
        return versions;
    }

    private record HistoryReport(
            List<String> applied, FutureHistory future, String unsupportedVersionless) {}

    static boolean newerMigrationsCompatible(Connection connection, String latestVersion)
            throws SQLException {
        return hasHistory(connection) && inspectFutureHistory(connection, latestVersion).compatible();
    }

    static FutureHistory inspectFutureHistory(Connection connection, String latestVersion)
            throws SQLException {
        return readHistory(connection, latestVersion).future();
    }

    private static HistoryReport readHistory(Connection connection, String latestVersion)
            throws SQLException {
        List<String> applied = new ArrayList<>();
        boolean newer = false;
        String incompatibleMessage = null;
        String unsupportedVersionless = null;
        try (var statement =
                        connection.prepareStatement(
                                "SELECT version, description, type, success"
                                        + " FROM flyway_schema_history ORDER BY installed_rank");
                var rows = statement.executeQuery()) {
            while (rows.next()) {
                String rawVersion = rows.getString(1);
                String description = rows.getString(2);
                String type = rows.getString(3);
                boolean success = rows.getBoolean(4);
                if (rawVersion == null) {
                    if (success
                            && ("SCHEMA".equalsIgnoreCase(type) || "TABLE".equalsIgnoreCase(type))) {
                        continue;
                    }
                    String message =
                            "Managed schema history contains unsupported versionless migration: "
                                    + (type == null ? "unknown" : type)
                                    + (description == null ? "" : " (" + description + ")");
                    unsupportedVersionless = firstMessage(unsupportedVersionless, message);
                    incompatibleMessage = firstMessage(incompatibleMessage, message);
                    continue;
                }
                if (!rawVersion.isBlank() && success) {
                    applied.add(rawVersion.trim());
                }
                String normalized;
                int order;
                try {
                    normalized = ManagedSchema.normalizeVersion(rawVersion);
                    order = ManagedSchema.compareVersionStrings(normalized, latestVersion);
                } catch (IllegalArgumentException invalid) {
                    incompatibleMessage =
                            firstMessage(
                                    incompatibleMessage,
                                    "Managed schema history contains invalid version: " + rawVersion);
                    continue;
                }
                if (order <= 0) {
                    continue;
                }
                if (!success) {
                    incompatibleMessage =
                            firstMessage(
                                    incompatibleMessage,
                                    "Database schema version "
                                            + normalized
                                            + " failed and cannot be served by this distribution"
                                            + " (latest supported: "
                                            + latestVersion
                                            + ")");
                    continue;
                }
                if (!"SQL".equalsIgnoreCase(type)
                        || description == null
                        || !description.startsWith(COMPATIBLE_DESCRIPTION)) {
                    incompatibleMessage =
                            firstMessage(
                                    incompatibleMessage,
                                    "Database schema version "
                                            + normalized
                                            + " is newer than or unsupported by this server"
                                            + " distribution (latest supported: "
                                            + latestVersion
                                            + "); an older distribution starts only when every"
                                            + " newer migration is marked compatible");
                    continue;
                }
                newer = true;
            }
        }
        FutureHistory future =
                incompatibleMessage != null
                        ? FutureHistory.incompatible(incompatibleMessage)
                        : (newer ? FutureHistory.COMPATIBLE : FutureHistory.NONE);
        return new HistoryReport(applied, future, unsupportedVersionless);
    }

    private static String firstMessage(String existing, String candidate) {
        return existing != null ? existing : candidate;
    }

    static boolean validatePreMigrationCatalog(
            Connection connection,
            Set<String> allowedTables,
            Set<String> knownVersions,
            String latestVersion)
            throws SQLException {
        CatalogTables catalog = catalogTables(connection);
        Map<String, String> actual = catalog.tables();
        if (actual.isEmpty()) {
            throw new SQLException("A history-only catalog is not a fresh Managed database");
        }
        if (actual.values().stream()
                .anyMatch(type -> type.toUpperCase(Locale.ROOT).contains("VIEW"))) {
            throw new SQLException("Managed schema cannot contain views before migration: " + actual.keySet());
        }
        List<String> unexpected =
                actual.keySet().stream()
                        .filter(table -> !allowedTables.contains(table))
                        .sorted()
                        .toList();
        boolean nonManagedForeign =
                unexpected.stream().anyMatch(table -> !table.startsWith("ma_"));
        if (nonManagedForeign) {
            throw new SQLException(
                    "Managed schema contains unexpected tables before migration: " + unexpected);
        }
        if (!catalog.hasHistory()) {
            throw new SQLException(
                    "Managed schema history has no successfully applied migration version");
        }
        HistoryReport report = readHistory(connection, latestVersion);
        if (report.applied().isEmpty()) {
            throw new SQLException(
                    "Managed schema history has no successfully applied migration version");
        }
        if (report.unsupportedVersionless() != null) {
            throw new SQLException(report.unsupportedVersionless());
        }
        boolean compatibleNewer = report.future().compatible();
        for (String rawVersion : report.applied()) {
            String normalized;
            try {
                normalized = ManagedSchema.normalizeVersion(rawVersion);
            } catch (IllegalArgumentException error) {
                throw new SQLException(
                        "Managed schema history contains invalid version: " + rawVersion, error);
            }
            boolean newer = ManagedSchema.compareVersionStrings(normalized, latestVersion) > 0;
            if (newer && compatibleNewer) {
                continue;
            }
            if (!knownVersions.contains(normalized) || newer) {
                throw new IllegalStateException(
                        "Database schema version "
                                + normalized
                                + " is newer than or unsupported by this server distribution"
                                + " (latest supported: "
                                + latestVersion
                                + ")"
                                + (newer
                                        ? "; an older distribution starts only when every newer"
                                                + " migration is marked compatible"
                                        : ""));
            }
        }
        if (!unexpected.isEmpty() && !compatibleNewer) {
            throw new SQLException(
                    "Managed schema contains unexpected tables before migration: " + unexpected);
        }
        if (report.future().incompatible()) {
            throw new SQLException(report.future().message());
        }
        return compatibleNewer;
    }

    static void validate(Connection connection, String ddl) throws SQLException {
        validate(connection, ManagedSchemaDdlParser.parse(ddl), ManagedSchemaContract.TABLES, false);
    }

    static void validate(
            Connection connection, ParsedDdl parsed, Set<String> expectedTables, boolean allowNewer)
            throws SQLException {
        validate(connection, parsed, expectedTables, allowNewer, catalogTables(connection).tables());
    }

    static void validate(
            Connection connection,
            ParsedDdl parsed,
            Set<String> expectedTables,
            boolean allowNewer,
            Map<String, String> actual)
            throws SQLException {
        boolean views = actual.values().stream()
                .anyMatch(type -> type.toUpperCase(Locale.ROOT).contains("VIEW"));
        if (allowNewer) {
            if (views || !actual.keySet().containsAll(expectedTables)
                    || actual.keySet().stream()
                            .anyMatch(table -> !expectedTables.contains(table) && !table.startsWith("ma_"))) {
                throw new SQLException(
                        "Managed schema must contain the " + expectedTables.size()
                                + " target tables and only newer ma_ tables: " + actual.keySet());
            }
        } else if (views || !actual.keySet().equals(expectedTables)) {
            throw new SQLException(
                    "Managed schema must contain exactly the " + expectedTables.size()
                            + " target tables: " + actual.keySet());
        }
        String product = connection.getMetaData().getDatabaseProductName();
        boolean mariaDb = isMariaDb(connection);
        String schema = schema(connection);
        if ("MySQL".equals(product) || mariaDb) {
            try (var statement =
                    connection.prepareStatement(
                            "SELECT TABLE_NAME, ENGINE FROM INFORMATION_SCHEMA.TABLES WHERE"
                                    + " TABLE_SCHEMA = ?")) {
                statement.setString(1, schema);
                try (var result = statement.executeQuery()) {
                    while (result.next()) {
                        if (expectedTables.contains(lower(result.getString(1)))
                                && !"InnoDB".equals(result.getString(2))) {
                            throw new SQLException(
                                    "Managed schema requires InnoDB: " + result.getString(1));
                        }
                    }
                }
            }
        }
        if (!parsed.tables().keySet().equals(expectedTables)) {
            throw new SQLException(
                    "Canonical DDL table declarations differ from the target contract");
        }
        Map<String, List<IndexSpec>> externalIndexes = new HashMap<>();
        for (IndexSpec index : parsed.indexes()) {
            externalIndexes.computeIfAbsent(index.table(), ignored -> new ArrayList<>()).add(index);
        }
        ManagedSchemaCatalogSnapshot snapshot = ManagedSchemaCatalogSnapshot.load(
                connection, expectedTables, schema, product, mariaDb);
        for (TableSpec table : parsed.tables().values()) {
            validateColumns(snapshot, table, allowNewer);
            verifyGeneratedColumns(table.name(), table.columns(), snapshot.generatedExpressions(table.name()));
            validateKeys(snapshot, table, externalIndexes.getOrDefault(table.name(), List.of()));
            verifyChecks(product, table.name(), table.checks(), snapshot.checks(table.name()));
            if (snapshot.hasForeignKeys(table.name())) {
                throw new SQLException("Managed schema must not contain foreign keys: " + table.name());
            }
        }
    }

    private static void validateColumns(
            ManagedSchemaCatalogSnapshot snapshot, TableSpec table, boolean allowNewer)
            throws SQLException {
        String name = table.name();
        Map<String, ColumnMeta> actual = snapshot.columns(name);
        boolean nativeDatabase = snapshot.nativeDatabase();
        Map<String, Boolean> unsigned = snapshot.unsignedColumns(name);
        if (nativeDatabase) {
            // Do not baseline a history-free catalog before its workspace collation matches V5.
            boolean checkWorkspaceId = "ma_workspace".equals(name) && table.columns().stream()
                    .anyMatch(column -> "workspace_id".equals(column.name()) && column.collation() == null);
            if (checkWorkspaceId && unsigned.containsKey("workspace_id")
                    && !"utf8mb4_bin".equalsIgnoreCase(snapshot.columnCollations(name).get("workspace_id"))) {
                throw new SQLException("Managed schema collation differs: ma_workspace.workspace_id"
                        + " must use utf8mb4_bin");
            }
        }
        Set<String> expected = new HashSet<>();
        Set<String> primaryColumns = new HashSet<>(table.primaryKey());
        for (ColumnSpec column : table.columns()) {
            String key = column.name();
            if (!expected.add(key)) {
                throw new SQLException("Canonical DDL repeats a column: " + name + "." + key);
            }
            ColumnMeta meta = actual.get(key);
            if (meta == null) {
                throw new SQLException("Managed schema column is missing: " + name + "." + key);
            }
            if (!compatibleType(column.type(), meta.dataType())) {
                throw new SQLException("Managed schema column type differs: " + name + "." + key);
            }
            if (nativeDatabase && Set.of("BIGINT", "INT", "TINYINT").contains(column.type())
                    && column.unsigned() != Boolean.TRUE.equals(unsigned.get(key))) {
                throw new SQLException(
                        "Managed schema integer signedness differs: " + name + "." + key);
            }
            if (column.autoIncrement() != meta.autoIncrement()) {
                throw new SQLException(
                        "Managed schema identity generation differs: " + name + "." + key);
            }
            if (Set.of("LONGTEXT", "MEDIUMTEXT", "MEDIUMBLOB", "LONGBLOB").contains(column.type())
                    && meta.size() < 1_048_576) {
                throw new SQLException("Managed schema body capacity differs: " + name + "." + key);
            }
            if ("MySQL".equals(snapshot.product())
                    && Set.of("LONGTEXT", "MEDIUMTEXT", "MEDIUMBLOB", "LONGBLOB")
                            .contains(column.type())
                    && !column.type().equalsIgnoreCase(meta.typeName())) {
                throw new SQLException(
                        "Managed schema body storage type differs: " + name + "." + key);
            }
            boolean requiredByModel =
                    column.notNull() || column.inlinePrimaryKey() || primaryColumns.contains(key);
            if (requiredByModel != meta.notNull()) {
                throw new SQLException(
                        "Managed schema column nullability differs: " + name + "." + key);
            }
            if (column.length() != null
                    && Set.of("VARBINARY", "VARCHAR", "CHAR").contains(column.type())
                    && meta.size() != column.length()) {
                throw new SQLException(
                        "Managed schema identity width differs: " + name + "." + key);
            }
        }
        for (Map.Entry<String, ColumnMeta> column : actual.entrySet()) {
            if (expected.contains(column.getKey())) {
                continue;
            }
            if (!allowNewer) {
                throw new SQLException(
                        "Managed schema columns differ: "
                                + name
                                + " expected="
                                + expected
                                + " actual="
                                + actual.keySet());
            }
            if (column.getValue().notNull() && !column.getValue().hasDefault()) {
                throw new SQLException(
                        "Managed schema column added by a newer migration must be nullable or have"
                                + " a default: " + name + "." + column.getKey());
            }
        }
    }

    private static void validateKeys(
            ManagedSchemaCatalogSnapshot snapshot, TableSpec table, List<IndexSpec> externalIndexes)
            throws SQLException {
        String name = table.name();
        TableKeys keys = snapshot.keys(name);
        if (!keys.primaryKey().equals(table.primaryKey())) {
            throw new SQLException("Managed schema primary key differs: " + name);
        }
        Map<String, List<String>> indexes = keys.indexes();
        Set<String> uniqueIndexes = keys.uniqueIndexes();
        for (UniqueKeySpec required : table.uniqueKeys()) {
            boolean found =
                    uniqueIndexes.stream()
                            .anyMatch(
                                    index ->
                                            indexes.getOrDefault(index, List.of()).equals(required.columns()));
            if (!found) {
                throw new SQLException(
                        "Managed schema unique key is missing: " + name + required.columns());
            }
        }
        for (IndexSpec index : externalIndexes) {
            List<String> actual = indexes.get(index.name());
            if (actual == null
                    || !actual.equals(index.columns())
                    || index.unique() && !uniqueIndexes.contains(index.name())) {
                throw new SQLException("Managed schema index differs: " + index.name());
            }
            if (snapshot.nativeDatabase()) {
                Map<Integer, Integer> actualPrefixes = keys.indexPrefixes().getOrDefault(index.name(), Map.of());
                for (Map.Entry<Integer, Integer> entry : actualPrefixes.entrySet()) {
                    Integer expected = index.prefixes().get(entry.getKey() - 1);
                    if (!Objects.equals(expected, entry.getValue())) {
                        throw new SQLException("Managed schema index prefix differs: " + index.name());
                    }
                }
            }
        }
        for (IndexSpec inline : table.inlineIndexes()) {
            List<String> actual = indexes.get(inline.name());
            if (actual == null || !actual.equals(inline.columns())) {
                throw new SQLException("Managed schema index differs: " + inline.name());
            }
        }
    }

    private static boolean compatibleType(String declaration, int type) {
        return switch (declaration) {
            case "VARBINARY" -> type == Types.VARBINARY;
            case "VARCHAR" -> type == Types.VARCHAR;
            case "CHAR" -> type == Types.CHAR;
            case "BIGINT" -> type == Types.BIGINT;
            case "INT" -> type == Types.INTEGER;
            case "TINYINT" -> type == Types.TINYINT;
            case "BOOLEAN" ->
                    type == Types.BOOLEAN
                            || type == Types.BIT
                            || type == Types.TINYINT;
            case "DATETIME" -> type == Types.TIMESTAMP;
            case "LONGTEXT", "MEDIUMTEXT" ->
                    type == Types.LONGVARCHAR
                            || type == Types.CLOB
                            || type == Types.VARCHAR;
            case "MEDIUMBLOB", "LONGBLOB" ->
                    type == Types.LONGVARBINARY
                            || type == Types.BLOB
                            || type == Types.VARBINARY;
            default -> false;
        };
    }

    static void validateGeneratedColumns(Connection connection, String name, String body)
            throws SQLException {
        Map<String, String> actual = new HashMap<>();
        try (var statement =
                connection.prepareStatement(
                        "SELECT COLUMN_NAME, GENERATION_EXPRESSION FROM INFORMATION_SCHEMA.COLUMNS"
                                + " WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?")) {
            statement.setString(1, schema(connection));
            statement.setString(2, storedName(connection, name));
            try (var result = statement.executeQuery()) {
                while (result.next()) {
                    actual.put(lower(result.getString(1)), result.getString(2));
                }
            }
        }
        verifyGeneratedColumns(name, ManagedSchemaDdlParser.parseTableBody(name, body).columns(), actual);
    }

    private static void verifyGeneratedColumns(
            String name, List<ColumnSpec> columns, Map<String, String> actual) throws SQLException {
        for (ColumnSpec column : columns) {
            if (column.generatedExpression() == null) {
                continue;
            }
            String stored = actual.get(column.name());
            List<String> expectedTokens =
                    numericBooleans(expressionTokens(column.generatedExpression()));
            List<String> actualTokens =
                    stored == null ? List.of() : numericBooleans(expressionTokens(stored));
            if (!expectedTokens.equals(actualTokens)) {
                throw new SQLException(
                        "Managed schema generated column differs: " + name + "." + column.name());
            }
        }
    }

    static void validateChecks(Connection connection, String name, String body)
            throws SQLException {
        Map<String, String> actual = new HashMap<>();
        String enforcement = isMariaDb(connection) ? "'YES'" : "t.ENFORCED";
        try (var statement =
                connection.prepareStatement(
                        "SELECT t.CONSTRAINT_NAME, c.CHECK_CLAUSE, " + enforcement + " FROM"
                            + " INFORMATION_SCHEMA.TABLE_CONSTRAINTS t LEFT JOIN"
                            + " INFORMATION_SCHEMA.CHECK_CONSTRAINTS c ON c.CONSTRAINT_SCHEMA ="
                            + " t.CONSTRAINT_SCHEMA AND c.CONSTRAINT_NAME = t.CONSTRAINT_NAME WHERE"
                            + " t.TABLE_SCHEMA = ? AND t.TABLE_NAME = ? AND t.CONSTRAINT_TYPE ="
                            + " 'CHECK'")) {
            statement.setString(1, schema(connection));
            statement.setString(2, storedName(connection, name));
            try (var result = statement.executeQuery()) {
                while (result.next()) {
                    // A disabled or unreadable CHECK is present and must still fail validation.
                    boolean enforced = "YES".equalsIgnoreCase(result.getString(3));
                    actual.put(lower(result.getString(1)), enforced ? result.getString(2) : null);
                }
            }
        }
        verifyChecks(
                connection.getMetaData().getDatabaseProductName(),
                name,
                ManagedSchemaDdlParser.parseTableBody(name, body).checks(),
                actual);
    }

    private static void verifyChecks(
            String product, String name, List<CheckSpec> checks, Map<String, String> actual)
            throws SQLException {
        for (CheckSpec check : checks) {
            if (!actual.containsKey(check.name())) {
                continue;
            }
            String expression = check.expression();
            String stored = actual.get(check.name());
            List<String> expected = expressionTokens(expression);
            boolean compareExpression =
                    !"H2".equals(product) || expected.contains("case");
            if (stored == null
                    || compareExpression && !checkShape(expression).equals(checkShape(stored))) {
                throw new SQLException(
                        "Managed schema check differs: "
                                + name
                                + "."
                                + check.name()
                                + " expected="
                                + expected
                                + " actual="
                                + (stored == null ? null : expressionTokens(stored)));
            }
        }
    }

    private static String schema(Connection connection) throws SQLException {
        return connection.getSchema() == null ? connection.getCatalog() : connection.getSchema();
    }

    private static List<String> checkShape(String expression) {
        List<String> flat = expressionTokens(expression);
        if (flat.contains("case")) {
            return flat;
        }
        String portable = portableExpression(expression);
        var matcher = SHAPE_TOKEN.matcher(portable);
        List<String> tokens = new ArrayList<>();
        while (matcher.find()) {
            String token = matcher.group();
            String normalized = token.startsWith("'") ? token : lower(token);
            tokens.add("octet_length".equals(normalized) ? "length" : normalized);
        }
        return booleanShape(numericBooleans(tokens));
    }

    private static List<String> booleanShape(List<String> tokens) {
        while (!tokens.isEmpty() && "(".equals(tokens.getFirst())) {
            int depth = 0;
            int closing = -1;
            for (int index = 0; index < tokens.size(); index++) {
                if ("(".equals(tokens.get(index))) {
                    depth++;
                } else if (")".equals(tokens.get(index)) && --depth == 0) {
                    closing = index;
                    break;
                }
            }
            if (closing != tokens.size() - 1) {
                break;
            }
            tokens = tokens.subList(1, closing);
        }
        for (String operator : List.of("or", "and")) {
            int depth = 0;
            int start = 0;
            List<List<String>> operands = new ArrayList<>();
            for (int index = 0; index < tokens.size(); index++) {
                String token = tokens.get(index);
                if ("(".equals(token)) {
                    depth++;
                } else if (")".equals(token)) {
                    depth--;
                } else if (depth == 0 && operator.equals(token)) {
                    operands.add(booleanShape(tokens.subList(start, index)));
                    start = index + 1;
                }
            }
            if (!operands.isEmpty()) {
                operands.add(booleanShape(tokens.subList(start, tokens.size())));
                List<String> result = new ArrayList<>(List.of("(", operator));
                for (List<String> operand : operands) {
                    if (operand.size() > 3
                            && "(".equals(operand.getFirst())
                            && operator.equals(operand.get(1))) {
                        result.addAll(operand.subList(2, operand.size() - 1));
                    } else {
                        result.addAll(operand);
                        result.add(",");
                    }
                }
                result.add(")");
                return result;
            }
        }
        return tokens.stream().filter(token -> !List.of("(", ")").contains(token)).toList();
    }

    private static String portableExpression(String expression) {
        var tokens = PORTABLE_LITERAL.matcher(expression.replace("\\'", "'"));
        return tokens.replaceAll(
                token -> {
                    if (token.group(1) != null || token.group(2) != null) {
                        return "x'"
                                + lower(token.group(1) == null ? token.group(2) : token.group(1))
                                + "'";
                    }
                    return token.group().startsWith("_") ? "" : token.group();
                });
    }

    private static List<String> expressionTokens(String expression) {
        String portable = portableExpression(expression);
        portable = portable.replaceAll("(?i)CAST\\(([-+]?[0-9]+) AS (?:BIGINT|INTEGER)\\)", "$1");
        var tokens = EXPRESSION_TOKEN.matcher(portable);
        List<String> result = new ArrayList<>();
        while (tokens.find()) {
            String token = tokens.group();
            String normalized = token.startsWith("'") ? token : lower(token);
            result.add(
                    switch (normalized) {
                        case "false" -> "0";
                        case "true" -> "1";
                        default -> normalized;
                    });
        }
        return result;
    }

    // MariaDB stores a bare FALSE/TRUE in a generation expression or check
    // clause as 0/1, while MySQL keeps the keyword, so boolean literals
    // compare numerically.
    private static List<String> numericBooleans(List<String> tokens) {
        return tokens.stream().map(token -> switch (token) {
            case "false" -> "0";
            case "true" -> "1";
            default -> token;
        }).toList();
    }

    private static String storedName(Connection connection, String name) throws SQLException {
        return connection.getMetaData().storesUpperCaseIdentifiers()
                ? name.toUpperCase(Locale.ROOT)
                : name;
    }

    private static String lower(String value) {
        return value.toLowerCase(Locale.ROOT);
    }
}
