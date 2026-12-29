package com.alibaba.qwen.code.runtimebroker.managedschema;

import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;

/** Schema-wide metadata snapshot loaded once per catalog validation instead of per table. */
final class ManagedSchemaCatalogSnapshot {
    private static final String NATIVE_COLUMNS_SQL =
            "SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, COLLATION_NAME, GENERATION_EXPRESSION"
                    + " FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ?";
    private static final String GENERATED_COLUMNS_SQL =
            "SELECT TABLE_NAME, COLUMN_NAME, GENERATION_EXPRESSION"
                    + " FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ?";
    private static final String NATIVE_STATISTICS_SQL =
            "SELECT TABLE_NAME, INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME, SUB_PART"
                    + " FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = ?"
                    + " ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX";
    private static final String H2_PRIMARY_KEYS_SQL =
            "SELECT k.TABLE_NAME, k.ORDINAL_POSITION, k.COLUMN_NAME"
                    + " FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS t"
                    + " JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE k"
                    + " ON k.CONSTRAINT_SCHEMA = t.CONSTRAINT_SCHEMA"
                    + " AND k.TABLE_NAME = t.TABLE_NAME"
                    + " AND k.CONSTRAINT_NAME = t.CONSTRAINT_NAME"
                    + " WHERE t.TABLE_SCHEMA = ? AND t.CONSTRAINT_TYPE = 'PRIMARY KEY'"
                    + " ORDER BY k.TABLE_NAME, k.ORDINAL_POSITION";
    private static final String H2_INDEX_COLUMNS_SQL =
            "SELECT TABLE_NAME, INDEX_NAME, ORDINAL_POSITION, COLUMN_NAME, IS_UNIQUE"
                    + " FROM INFORMATION_SCHEMA.INDEX_COLUMNS WHERE TABLE_SCHEMA = ?"
                    + " ORDER BY TABLE_NAME, INDEX_NAME, ORDINAL_POSITION";
    private static final String CHECKS_SQL_ENFORCED =
            "SELECT t.TABLE_NAME, t.CONSTRAINT_NAME, c.CHECK_CLAUSE, t.ENFORCED"
                    + " FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS t"
                    + " LEFT JOIN INFORMATION_SCHEMA.CHECK_CONSTRAINTS c"
                    + " ON c.CONSTRAINT_SCHEMA = t.CONSTRAINT_SCHEMA"
                    + " AND c.CONSTRAINT_NAME = t.CONSTRAINT_NAME"
                    + " WHERE t.TABLE_SCHEMA = ? AND t.CONSTRAINT_TYPE = 'CHECK'";
    private static final String CHECKS_SQL_MARIADB =
            "SELECT t.TABLE_NAME, t.CONSTRAINT_NAME, c.CHECK_CLAUSE, 'YES'"
                    + " FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS t"
                    + " LEFT JOIN INFORMATION_SCHEMA.CHECK_CONSTRAINTS c"
                    + " ON c.CONSTRAINT_SCHEMA = t.CONSTRAINT_SCHEMA"
                    + " AND c.CONSTRAINT_NAME = t.CONSTRAINT_NAME"
                    + " WHERE t.TABLE_SCHEMA = ? AND t.CONSTRAINT_TYPE = 'CHECK'";
    private static final String FOREIGN_KEYS_SQL =
            "SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS"
                    + " WHERE TABLE_SCHEMA = ? AND CONSTRAINT_TYPE = 'FOREIGN KEY'";

    record ColumnMeta(
            int size, int dataType, String typeName, boolean notNull, boolean autoIncrement, boolean hasDefault) {}

    record TableKeys(
            List<String> primaryKey,
            Map<String, List<String>> indexes,
            Set<String> uniqueIndexes,
            Map<String, Map<Integer, Integer>> indexPrefixes) {
        static final TableKeys EMPTY = new TableKeys(List.of(), Map.of(), Set.of(), Map.of());
    }

    private final boolean nativeDatabase;
    private final String product;
    private final Map<String, Map<String, ColumnMeta>> columns;
    private final Map<String, Map<String, Boolean>> unsignedColumns;
    private final Map<String, Map<String, String>> columnCollations;
    private final Map<String, Map<String, String>> generatedExpressions;
    private final Map<String, TableKeys> keys;
    private final Map<String, Map<String, String>> checks;
    private final Set<String> foreignKeyTables;

    private ManagedSchemaCatalogSnapshot(
            boolean nativeDatabase,
            String product,
            Map<String, Map<String, ColumnMeta>> columns,
            Map<String, Map<String, Boolean>> unsignedColumns,
            Map<String, Map<String, String>> columnCollations,
            Map<String, Map<String, String>> generatedExpressions,
            Map<String, TableKeys> keys,
            Map<String, Map<String, String>> checks,
            Set<String> foreignKeyTables) {
        this.nativeDatabase = nativeDatabase;
        this.product = product;
        this.columns = columns;
        this.unsignedColumns = unsignedColumns;
        this.columnCollations = columnCollations;
        this.generatedExpressions = generatedExpressions;
        this.keys = keys;
        this.checks = checks;
        this.foreignKeyTables = foreignKeyTables;
    }

    static ManagedSchemaCatalogSnapshot load(
            Connection connection,
            Set<String> expectedTables,
            String schema,
            String product,
            boolean mariaDb)
            throws SQLException {
        boolean nativeDatabase = "MySQL".equals(product) || mariaDb;
        boolean mysql = "MySQL".equals(product) && !mariaDb;
        Map<String, Map<String, ColumnMeta>> columns = loadColumns(connection, expectedTables, mysql);
        Map<String, Map<String, Boolean>> unsignedColumns = new HashMap<>();
        Map<String, Map<String, String>> columnCollations = new HashMap<>();
        Map<String, Map<String, String>> generatedExpressions = new HashMap<>();
        loadInformationSchemaColumns(
                connection, expectedTables, schema, nativeDatabase,
                unsignedColumns, columnCollations, generatedExpressions);
        Map<String, TableKeys> keys = nativeDatabase
                ? loadNativeKeys(connection, expectedTables, schema)
                : loadH2Keys(connection, expectedTables, schema);
        Map<String, Map<String, String>> checks = loadChecks(connection, expectedTables, schema, mariaDb);
        Set<String> foreignKeyTables = loadForeignKeyTables(connection, expectedTables, schema);
        return new ManagedSchemaCatalogSnapshot(
                nativeDatabase, product, columns, unsignedColumns, columnCollations,
                generatedExpressions, keys, checks, foreignKeyTables);
    }

    boolean nativeDatabase() {
        return nativeDatabase;
    }

    String product() {
        return product;
    }

    Map<String, ColumnMeta> columns(String table) {
        return columns.getOrDefault(table, Map.of());
    }

    Map<String, Boolean> unsignedColumns(String table) {
        return unsignedColumns.getOrDefault(table, Map.of());
    }

    Map<String, String> columnCollations(String table) {
        return columnCollations.getOrDefault(table, Map.of());
    }

    Map<String, String> generatedExpressions(String table) {
        return generatedExpressions.getOrDefault(table, Map.of());
    }

    TableKeys keys(String table) {
        return keys.getOrDefault(table, TableKeys.EMPTY);
    }

    Map<String, String> checks(String table) {
        return checks.getOrDefault(table, Map.of());
    }

    boolean hasForeignKeys(String table) {
        return foreignKeyTables.contains(table);
    }

    private static Map<String, Map<String, ColumnMeta>> loadColumns(
            Connection connection, Set<String> expectedTables, boolean mysql) throws SQLException {
        Map<String, Map<String, ColumnMeta>> result = new HashMap<>();
        try (var rows = connection.getMetaData().getColumns(
                connection.getCatalog(), connection.getSchema(), "%", "%")) {
            while (rows.next()) {
                String rawTable = rows.getString("TABLE_NAME");
                String rawColumn = rows.getString("COLUMN_NAME");
                if (rawTable == null || rawColumn == null) {
                    continue;
                }
                String table = lower(rawTable);
                if (!expectedTables.contains(table)) {
                    continue;
                }
                String column = lower(rawColumn);
                ColumnMeta meta = new ColumnMeta(
                        rows.getInt("COLUMN_SIZE"),
                        rows.getInt("DATA_TYPE"),
                        rows.getString("TYPE_NAME"),
                        rows.getInt("NULLABLE") == DatabaseMetaData.columnNoNulls,
                        "YES".equals(rows.getString("IS_AUTOINCREMENT")),
                        hasUsableDefault(rows.getString("COLUMN_DEF"), mysql));
                result.computeIfAbsent(table, ignored -> new HashMap<>()).put(column, meta);
            }
        }
        return result;
    }

    private static boolean hasUsableDefault(String columnDef, boolean mysql) {
        if (columnDef == null) {
            return false;
        }
        // MySQL stores string defaults unquoted (DEFAULT 'NULL' -> "NULL") and rejects NOT NULL DEFAULT NULL;
        // H2 returns SQL expressions (DEFAULT NULL -> "NULL", DEFAULT 'NULL' -> "'NULL'").
        return mysql || !"NULL".equalsIgnoreCase(columnDef.trim());
    }

    private static void loadInformationSchemaColumns(
            Connection connection,
            Set<String> expectedTables,
            String schema,
            boolean nativeDatabase,
            Map<String, Map<String, Boolean>> unsignedColumns,
            Map<String, Map<String, String>> columnCollations,
            Map<String, Map<String, String>> generatedExpressions)
            throws SQLException {
        String sql = nativeDatabase ? NATIVE_COLUMNS_SQL : GENERATED_COLUMNS_SQL;
        try (var statement = connection.prepareStatement(sql)) {
            statement.setString(1, schema);
            try (var rows = statement.executeQuery()) {
                while (rows.next()) {
                    String rawTable = rows.getString(1);
                    String rawColumn = rows.getString(2);
                    if (rawTable == null || rawColumn == null) {
                        continue;
                    }
                    String table = lower(rawTable);
                    if (!expectedTables.contains(table)) {
                        continue;
                    }
                    String column = lower(rawColumn);
                    if (nativeDatabase) {
                        String columnType = rows.getString(3);
                        unsignedColumns.computeIfAbsent(table, ignored -> new HashMap<>())
                                .put(column, columnType != null && lower(columnType).contains("unsigned"));
                        String collation = rows.getString(4);
                        if (collation != null) {
                            columnCollations.computeIfAbsent(table, ignored -> new HashMap<>())
                                    .put(column, collation);
                        }
                        String generated = rows.getString(5);
                        if (generated != null) {
                            generatedExpressions.computeIfAbsent(table, ignored -> new HashMap<>())
                                    .put(column, generated);
                        }
                    } else {
                        String generated = rows.getString(3);
                        if (generated != null) {
                            generatedExpressions.computeIfAbsent(table, ignored -> new HashMap<>())
                                    .put(column, generated);
                        }
                    }
                }
            }
        }
    }

    private static Map<String, TableKeys> loadNativeKeys(
            Connection connection, Set<String> expectedTables, String schema) throws SQLException {
        Map<String, Map<Integer, String>> primaryKeys = new HashMap<>();
        Map<String, Map<String, Map<Integer, String>>> indexes = new HashMap<>();
        Map<String, Set<String>> uniqueIndexes = new HashMap<>();
        Map<String, Map<String, Map<Integer, Integer>>> indexPrefixes = new HashMap<>();
        try (var statement = connection.prepareStatement(NATIVE_STATISTICS_SQL)) {
            statement.setString(1, schema);
            try (var rows = statement.executeQuery()) {
                while (rows.next()) {
                    String rawTable = rows.getString(1);
                    String rawIndex = rows.getString(2);
                    String rawColumn = rows.getString(5);
                    if (rawTable == null || rawIndex == null || rawColumn == null) {
                        continue;
                    }
                    String table = lower(rawTable);
                    if (!expectedTables.contains(table)) {
                        continue;
                    }
                    String index = lower(rawIndex);
                    String column = lower(rawColumn);
                    int seq = rows.getInt(4);
                    if ("primary".equals(index)) {
                        primaryKeys.computeIfAbsent(table, ignored -> new TreeMap<>()).put(seq, column);
                    }
                    indexes.computeIfAbsent(table, ignored -> new HashMap<>())
                            .computeIfAbsent(index, ignored -> new TreeMap<>())
                            .put(seq, column);
                    if (rows.getInt(3) == 0) {
                        uniqueIndexes.computeIfAbsent(table, ignored -> new HashSet<>()).add(index);
                    }
                    indexPrefixes.computeIfAbsent(table, ignored -> new HashMap<>())
                            .computeIfAbsent(index, ignored -> new TreeMap<>())
                            .put(seq, rows.getObject(6, Integer.class));
                }
            }
        }
        return freezeKeys(expectedTables, primaryKeys, indexes, uniqueIndexes, indexPrefixes);
    }

    private static Map<String, TableKeys> loadH2Keys(
            Connection connection, Set<String> expectedTables, String schema) throws SQLException {
        Map<String, Map<Integer, String>> primaryKeys = new HashMap<>();
        try (var statement = connection.prepareStatement(H2_PRIMARY_KEYS_SQL)) {
            statement.setString(1, schema);
            try (var rows = statement.executeQuery()) {
                while (rows.next()) {
                    String rawTable = rows.getString(1);
                    String rawColumn = rows.getString(3);
                    if (rawTable == null || rawColumn == null) {
                        continue;
                    }
                    String table = lower(rawTable);
                    if (!expectedTables.contains(table)) {
                        continue;
                    }
                    primaryKeys.computeIfAbsent(table, ignored -> new TreeMap<>())
                            .put(rows.getInt(2), lower(rawColumn));
                }
            }
        }
        Map<String, Map<String, Map<Integer, String>>> indexes = new HashMap<>();
        Map<String, Set<String>> uniqueIndexes = new HashMap<>();
        try (var statement = connection.prepareStatement(H2_INDEX_COLUMNS_SQL)) {
            statement.setString(1, schema);
            try (var rows = statement.executeQuery()) {
                while (rows.next()) {
                    String rawTable = rows.getString(1);
                    String rawIndex = rows.getString(2);
                    String rawColumn = rows.getString(4);
                    if (rawTable == null || rawIndex == null || rawColumn == null) {
                        continue;
                    }
                    String table = lower(rawTable);
                    if (!expectedTables.contains(table)) {
                        continue;
                    }
                    String index = lower(rawIndex);
                    int ordinal = rows.getInt(3);
                    indexes.computeIfAbsent(table, ignored -> new HashMap<>())
                            .computeIfAbsent(index, ignored -> new TreeMap<>())
                            .put(ordinal, lower(rawColumn));
                    if (rows.getBoolean(5)) {
                        uniqueIndexes.computeIfAbsent(table, ignored -> new HashSet<>()).add(index);
                    }
                }
            }
        }
        return freezeKeys(expectedTables, primaryKeys, indexes, uniqueIndexes, Map.of());
    }

    private static Map<String, TableKeys> freezeKeys(
            Set<String> expectedTables,
            Map<String, Map<Integer, String>> primaryKeys,
            Map<String, Map<String, Map<Integer, String>>> indexes,
            Map<String, Set<String>> uniqueIndexes,
            Map<String, Map<String, Map<Integer, Integer>>> indexPrefixes) {
        Map<String, TableKeys> result = new HashMap<>();
        for (String table : expectedTables) {
            var pkMap = primaryKeys.get(table);
            List<String> pk = pkMap == null ? List.of() : new ArrayList<>(pkMap.values());
            Map<String, List<String>> tableIndexes = new HashMap<>();
            for (var entry : indexes.getOrDefault(table, Map.of()).entrySet()) {
                tableIndexes.put(entry.getKey(), new ArrayList<>(entry.getValue().values()));
            }
            Set<String> tableUniques = uniqueIndexes.getOrDefault(table, Set.of());
            Map<String, Map<Integer, Integer>> tablePrefixes = indexPrefixes.getOrDefault(table, Map.of());
            result.put(table, new TableKeys(pk, tableIndexes, tableUniques, tablePrefixes));
        }
        return result;
    }

    private static Map<String, Map<String, String>> loadChecks(
            Connection connection, Set<String> expectedTables, String schema, boolean mariaDb)
            throws SQLException {
        Map<String, Map<String, String>> result = new HashMap<>();
        String sql = mariaDb ? CHECKS_SQL_MARIADB : CHECKS_SQL_ENFORCED;
        try (var statement = connection.prepareStatement(sql)) {
            statement.setString(1, schema);
            try (var rows = statement.executeQuery()) {
                while (rows.next()) {
                    String rawTable = rows.getString(1);
                    String rawConstraint = rows.getString(2);
                    if (rawTable == null || rawConstraint == null) {
                        continue;
                    }
                    String table = lower(rawTable);
                    if (!expectedTables.contains(table)) {
                        continue;
                    }
                    // A disabled or unreadable CHECK is present and must still fail validation.
                    boolean enforced = "YES".equalsIgnoreCase(rows.getString(4));
                    result.computeIfAbsent(table, ignored -> new HashMap<>())
                            .put(lower(rawConstraint), enforced ? rows.getString(3) : null);
                }
            }
        }
        return result;
    }

    private static Set<String> loadForeignKeyTables(
            Connection connection, Set<String> expectedTables, String schema) throws SQLException {
        Set<String> result = new HashSet<>();
        try (var statement = connection.prepareStatement(FOREIGN_KEYS_SQL)) {
            statement.setString(1, schema);
            try (var rows = statement.executeQuery()) {
                while (rows.next()) {
                    String rawTable = rows.getString(1);
                    if (rawTable == null) {
                        continue;
                    }
                    String table = lower(rawTable);
                    if (expectedTables.contains(table)) {
                        result.add(table);
                    }
                }
            }
        }
        return result;
    }

    private static String lower(String value) {
        return value.toLowerCase(Locale.ROOT);
    }
}
