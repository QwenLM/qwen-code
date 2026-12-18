package com.alibaba.qwen.code.runtimebroker.managedschema;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaDdlParser.CheckSpec;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaDdlParser.ColumnSpec;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaDdlParser.IndexFields;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaDdlParser.IndexSpec;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaDdlParser.TableSpec;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaDdlParser.Token;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaDdlParser.TokenKind;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaDdlParser.UniqueKeySpec;

import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Objects;

/** Folds incremental {@code ALTER TABLE} and {@code DROP INDEX} DDL into {@link ManagedSchemaDdlParser.ParsedDdl}. */
final class ManagedSchemaDdlAlterFolder {
    private ManagedSchemaDdlAlterFolder() {}

    static void applyDropIndex(
            String stmt, Map<String, TableSpec> tables, List<IndexSpec> indexes)
            throws SQLException {
        List<Token> tokens = ManagedSchemaDdlParser.scanTokens(stmt, 8);
        int idx = 2;
        boolean ifExists = false;
        if (idx + 1 < tokens.size()
                && ManagedSchemaDdlParser.eq(tokens.get(idx), "IF")
                && ManagedSchemaDdlParser.eq(tokens.get(idx + 1), "EXISTS")) {
            ifExists = true;
            idx += 2;
        }
        if (idx >= tokens.size() || tokens.get(idx).kind() != TokenKind.WORD) {
            throw new SQLException("Malformed DROP INDEX statement: " + stmt);
        }
        String indexName = ManagedSchemaDdlParser.lower(ManagedSchemaDdlParser.unquote(tokens.get(idx).text()));
        String tableName = null;
        if (idx + 2 < tokens.size() && ManagedSchemaDdlParser.eq(tokens.get(idx + 1), "ON")) {
            tableName = ManagedSchemaDdlParser.lower(ManagedSchemaDdlParser.unquote(tokens.get(idx + 2).text()));
        }
        removeIndex(indexName, tableName, ifExists, tables, indexes);
    }

    static void applyAlterTable(
            String stmt, Map<String, TableSpec> tables, List<IndexSpec> indexes)
            throws SQLException {
        List<Token> head = ManagedSchemaDdlParser.scanTokens(stmt, 3);
        if (head.size() < 3) {
            throw new SQLException("Malformed ALTER TABLE statement: " + stmt);
        }
        String tableName = ManagedSchemaDdlParser.lower(ManagedSchemaDdlParser.unquote(head.get(2).text()));
        TableSpec existing = tables.get(tableName);
        if (existing == null) {
            throw new SQLException("ALTER TABLE targets unknown table: " + tableName);
        }
        List<ColumnSpec> columns = new ArrayList<>(existing.columns());
        List<String> primaryKey = new ArrayList<>(existing.primaryKey());
        List<UniqueKeySpec> uniqueKeys = new ArrayList<>(existing.uniqueKeys());
        List<IndexSpec> inlineIndexes = new ArrayList<>(existing.inlineIndexes());
        List<CheckSpec> checks = new ArrayList<>(existing.checks());

        String clauseList = stmt.substring(head.get(2).end()).trim();
        for (String rawClause : ManagedSchemaDdlParser.splitTopLevel(clauseList, ',')) {
            String clause = ManagedSchemaDdlParser.stripCommentsPreserveHints(rawClause).trim();
            if (clause.isEmpty()) {
                continue;
            }
            List<Token> tokens = ManagedSchemaDdlParser.scanTokens(clause, Integer.MAX_VALUE);
            if (tokens.size() < 2) {
                throw new SQLException("Malformed ALTER TABLE clause on " + tableName + ": " + clause);
            }
            String action = ManagedSchemaDdlParser.upper(tokens.get(0).text());
            if ("ADD".equals(action)) {
                applyAlterAdd(tableName, clause, tokens, columns, primaryKey, uniqueKeys, indexes, checks);
            } else if ("MODIFY".equals(action)) {
                int defIdx = ManagedSchemaDdlParser.eq(tokens.get(1), "COLUMN") ? 2 : 1;
                if (defIdx >= tokens.size()) {
                    throw new SQLException("Malformed MODIFY COLUMN clause on " + tableName + ": " + clause);
                }
                String def = clause.substring(tokens.get(defIdx).start()).trim();
                ColumnSpec updated =
                        ManagedSchemaDdlParser.parseColumn(
                                tableName, def, ManagedSchemaDdlParser.scanTokens(def, Integer.MAX_VALUE));
                replaceColumn(tableName, updated.name(), updated, columns);
                if (updated.inlinePrimaryKey() && primaryKey.isEmpty()) {
                    primaryKey.add(updated.name());
                }
            } else if ("CHANGE".equals(action)) {
                int oldIdx = ManagedSchemaDdlParser.eq(tokens.get(1), "COLUMN") ? 2 : 1;
                if (oldIdx + 2 >= tokens.size()) {
                    throw new SQLException("Malformed CHANGE COLUMN clause on " + tableName + ": " + clause);
                }
                String oldName =
                        ManagedSchemaDdlParser.lower(ManagedSchemaDdlParser.unquote(tokens.get(oldIdx).text()));
                String def = clause.substring(tokens.get(oldIdx + 1).start()).trim();
                ColumnSpec updated =
                        ManagedSchemaDdlParser.parseColumn(
                                tableName, def, ManagedSchemaDdlParser.scanTokens(def, Integer.MAX_VALUE));
                if (!oldName.equals(updated.name())
                        && columns.stream().anyMatch(col -> col.name().equals(updated.name()))) {
                    throw new SQLException(
                            "ALTER TABLE renames column to duplicate name: "
                                    + tableName
                                    + "."
                                    + updated.name());
                }
                replaceColumn(tableName, oldName, updated, columns);
                if (!oldName.equals(updated.name())) {
                    renameColumnReferences(
                            tableName,
                            oldName,
                            updated.name(),
                            columns,
                            primaryKey,
                            uniqueKeys,
                            inlineIndexes,
                            indexes,
                            checks);
                }
            } else if ("DROP".equals(action)) {
                applyAlterDrop(
                        tableName, clause, tokens, columns, primaryKey, uniqueKeys, inlineIndexes, indexes, checks);
            } else {
                throw new SQLException("Unsupported ALTER TABLE action on " + tableName + ": " + clause);
            }
        }
        tables.put(
                tableName,
                new TableSpec(tableName, columns, primaryKey, uniqueKeys, inlineIndexes, checks));
    }

    private static void applyAlterAdd(
            String tableName,
            String clause,
            List<Token> tokens,
            List<ColumnSpec> columns,
            List<String> primaryKey,
            List<UniqueKeySpec> uniqueKeys,
            List<IndexSpec> indexes,
            List<CheckSpec> checks) throws SQLException {
        String target = ManagedSchemaDdlParser.upper(tokens.get(1).text());
        if ("CONSTRAINT".equals(target)) {
            String sub = clause.substring(tokens.get(1).start()).trim();
            ManagedSchemaDdlParser.parseConstraintClause(
                    tableName,
                    sub,
                    ManagedSchemaDdlParser.scanTokens(sub, Integer.MAX_VALUE),
                    primaryKey,
                    uniqueKeys,
                    checks);
        } else if ("PRIMARY".equals(target)) {
            ManagedSchemaDdlParser.requireToken(tokens, 2, "KEY", clause);
            if (!primaryKey.isEmpty()) {
                throw new SQLException("ALTER TABLE adds duplicate primary key on " + tableName);
            }
            primaryKey.addAll(
                    ManagedSchemaDdlParser.parseIndexFields(
                                    ManagedSchemaDdlParser.findParenGroupAfter(clause, tokens.get(2).end()).content())
                            .columns());
        } else if ("CHECK".equals(target)) {
            throw new SQLException(
                    "ALTER TABLE ADD CHECK must declare an explicit CONSTRAINT name on "
                            + tableName
                            + ": "
                            + clause);
        } else if ("INDEX".equals(target) || "KEY".equals(target)) {
            if (tokens.size() < 3 || tokens.get(2).kind() != TokenKind.WORD) {
                throw new SQLException("Malformed ALTER TABLE ADD INDEX on " + tableName + ": " + clause);
            }
            String indexName =
                    ManagedSchemaDdlParser.lower(ManagedSchemaDdlParser.unquote(tokens.get(2).text()));
            IndexFields fields =
                    ManagedSchemaDdlParser.parseIndexFields(
                            ManagedSchemaDdlParser.findParenGroupAfter(clause, tokens.get(2).end()).content());
            indexes.add(new IndexSpec(indexName, tableName, false, fields.columns(), fields.prefixes()));
        } else if ("UNIQUE".equals(target)) {
            // H2 generates constraint-owned index names for ADD UNIQUE KEY, so fold by columns
            // while retaining the optional constraint name for DROP CONSTRAINT / DROP INDEX.
            int idx = 2;
            if (idx < tokens.size()
                    && (ManagedSchemaDdlParser.eq(tokens.get(idx), "INDEX")
                            || ManagedSchemaDdlParser.eq(tokens.get(idx), "KEY"))) {
                idx++;
            }
            String uniqueName = null;
            if (idx < tokens.size() && tokens.get(idx).kind() == TokenKind.WORD) {
                uniqueName =
                        ManagedSchemaDdlParser.lower(ManagedSchemaDdlParser.unquote(tokens.get(idx).text()));
                idx++;
            }
            IndexFields fields =
                    ManagedSchemaDdlParser.parseIndexFields(
                            ManagedSchemaDdlParser.findParenGroupAfter(clause, tokens.get(idx - 1).end())
                                    .content());
            uniqueKeys.add(new UniqueKeySpec(uniqueName, fields.columns(), fields.descending()));
        } else {
            int defIdx = "COLUMN".equals(target) ? 2 : 1;
            boolean ifNotExists = false;
            if (defIdx + 2 < tokens.size()
                    && ManagedSchemaDdlParser.eq(tokens.get(defIdx), "IF")
                    && ManagedSchemaDdlParser.eq(tokens.get(defIdx + 1), "NOT")
                    && ManagedSchemaDdlParser.eq(tokens.get(defIdx + 2), "EXISTS")) {
                ifNotExists = true;
                defIdx += 3;
            }
            if (defIdx >= tokens.size()) {
                throw new SQLException("Malformed ADD COLUMN clause on " + tableName + ": " + clause);
            }
            String def = clause.substring(tokens.get(defIdx).start()).trim();
            ColumnSpec added =
                    ManagedSchemaDdlParser.parseColumn(
                            tableName, def, ManagedSchemaDdlParser.scanTokens(def, Integer.MAX_VALUE));
            for (ColumnSpec existing : columns) {
                if (existing.name().equals(added.name())) {
                    if (ifNotExists) {
                        return;
                    }
                    throw new SQLException(
                            "ALTER TABLE adds duplicate column: " + tableName + "." + added.name());
                }
            }
            columns.add(added);
            if (added.inlinePrimaryKey() && primaryKey.isEmpty()) {
                primaryKey.add(added.name());
            }
        }
    }

    private static void applyAlterDrop(
            String tableName,
            String clause,
            List<Token> tokens,
            List<ColumnSpec> columns,
            List<String> primaryKey,
            List<UniqueKeySpec> uniqueKeys,
            List<IndexSpec> inlineIndexes,
            List<IndexSpec> indexes,
            List<CheckSpec> checks) throws SQLException {
        String target = ManagedSchemaDdlParser.upper(tokens.get(1).text());
        if ("CONSTRAINT".equals(target) || "CHECK".equals(target)) {
            int nameIdx = 2;
            boolean ifExists = false;
            if (nameIdx + 1 < tokens.size()
                    && ManagedSchemaDdlParser.eq(tokens.get(nameIdx), "IF")
                    && ManagedSchemaDdlParser.eq(tokens.get(nameIdx + 1), "EXISTS")) {
                ifExists = true;
                nameIdx += 2;
            }
            if (nameIdx >= tokens.size()) {
                throw new SQLException("Malformed DROP CONSTRAINT clause on " + tableName + ": " + clause);
            }
            String name = ManagedSchemaDdlParser.lower(ManagedSchemaDdlParser.unquote(tokens.get(nameIdx).text()));
            boolean removed = checks.removeIf(check -> check.name().equals(name));
            if ("CONSTRAINT".equals(target)) {
                removed |= uniqueKeys.removeIf(unique -> Objects.equals(unique.name(), name));
            }
            if (!removed && !ifExists) {
                throw new SQLException("ALTER TABLE drops unknown constraint: " + tableName + "." + name);
            }
        } else if ("INDEX".equals(target) || "KEY".equals(target)) {
            int nameIdx = 2;
            boolean ifExists = false;
            if (nameIdx + 1 < tokens.size()
                    && ManagedSchemaDdlParser.eq(tokens.get(nameIdx), "IF")
                    && ManagedSchemaDdlParser.eq(tokens.get(nameIdx + 1), "EXISTS")) {
                ifExists = true;
                nameIdx += 2;
            }
            if (nameIdx >= tokens.size()) {
                throw new SQLException("Malformed DROP INDEX clause on " + tableName + ": " + clause);
            }
            String name = ManagedSchemaDdlParser.lower(ManagedSchemaDdlParser.unquote(tokens.get(nameIdx).text()));
            boolean removed =
                    indexes.removeIf(index -> index.table().equals(tableName) && index.name().equals(name));
            removed |= inlineIndexes.removeIf(index -> index.name().equals(name));
            removed |= uniqueKeys.removeIf(unique -> Objects.equals(unique.name(), name));
            if (!removed && !ifExists) {
                throw new SQLException("ALTER TABLE drops unknown index: " + tableName + "." + name);
            }
        } else if ("PRIMARY".equals(target)) {
            ManagedSchemaDdlParser.requireToken(tokens, 2, "KEY", clause);
            if (primaryKey.isEmpty()) {
                throw new SQLException("ALTER TABLE drops absent primary key on " + tableName);
            }
            primaryKey.clear();
        } else {
            int nameIdx = "COLUMN".equals(target) ? 2 : 1;
            boolean ifExists = false;
            if (nameIdx + 1 < tokens.size()
                    && ManagedSchemaDdlParser.eq(tokens.get(nameIdx), "IF")
                    && ManagedSchemaDdlParser.eq(tokens.get(nameIdx + 1), "EXISTS")) {
                ifExists = true;
                nameIdx += 2;
            }
            if (nameIdx >= tokens.size()) {
                throw new SQLException("Malformed DROP COLUMN clause on " + tableName + ": " + clause);
            }
            String colName =
                    ManagedSchemaDdlParser.lower(ManagedSchemaDdlParser.unquote(tokens.get(nameIdx).text()));
            boolean removed = columns.removeIf(column -> column.name().equals(colName));
            if (!removed) {
                if (ifExists) {
                    return;
                }
                throw new SQLException("ALTER TABLE drops unknown column: " + tableName + "." + colName);
            }
            removeColumnReferences(
                    tableName, colName, primaryKey, uniqueKeys, inlineIndexes, indexes, checks);
        }
    }

    private static void replaceColumn(
            String tableName, String existingName, ColumnSpec updated, List<ColumnSpec> columns)
            throws SQLException {
        for (int i = 0; i < columns.size(); i++) {
            if (columns.get(i).name().equals(existingName)) {
                columns.set(i, updated);
                return;
            }
        }
        throw new SQLException("ALTER TABLE modifies unknown column: " + tableName + "." + existingName);
    }

    private static void removeColumnReferences(
            String tableName,
            String colName,
            List<String> primaryKey,
            List<UniqueKeySpec> uniqueKeys,
            List<IndexSpec> inlineIndexes,
            List<IndexSpec> indexes,
            List<CheckSpec> checks) throws SQLException {
        primaryKey.removeIf(col -> col.equals(colName));
        for (int i = uniqueKeys.size() - 1; i >= 0; i--) {
            UniqueKeySpec unique = uniqueKeys.get(i);
            List<String> remaining = new ArrayList<>();
            List<Boolean> remainingDescending = new ArrayList<>();
            for (int c = 0; c < unique.columns().size(); c++) {
                if (!unique.columns().get(c).equals(colName)) {
                    remaining.add(unique.columns().get(c));
                    remainingDescending.add(
                            c < unique.descending().size() && unique.descending().get(c));
                }
            }
            if (remaining.isEmpty()) {
                uniqueKeys.remove(i);
            } else if (remaining.size() != unique.columns().size()) {
                uniqueKeys.set(i, new UniqueKeySpec(unique.name(), remaining, remainingDescending));
            }
        }
        removeColumnFromIndexes(null, colName, inlineIndexes);
        removeColumnFromIndexes(tableName, colName, indexes);
        for (int i = checks.size() - 1; i >= 0; i--) {
            if (expressionReferencesColumn(checks.get(i).expression(), colName)) {
                checks.remove(i);
            }
        }
    }

    private static void removeColumnFromIndexes(
            String tableFilter, String colName, List<IndexSpec> targetIndexes) {
        for (int i = targetIndexes.size() - 1; i >= 0; i--) {
            IndexSpec index = targetIndexes.get(i);
            if (tableFilter != null && !index.table().equals(tableFilter)) {
                continue;
            }
            if (!index.columns().contains(colName)) {
                continue;
            }
            List<String> nextCols = new ArrayList<>();
            List<Integer> nextPrefixes = new ArrayList<>();
            for (int c = 0; c < index.columns().size(); c++) {
                if (!index.columns().get(c).equals(colName)) {
                    nextCols.add(index.columns().get(c));
                    nextPrefixes.add(c < index.prefixes().size() ? index.prefixes().get(c) : null);
                }
            }
            if (nextCols.isEmpty()) {
                targetIndexes.remove(i);
            } else {
                targetIndexes.set(
                        i,
                        new IndexSpec(
                                index.name(), index.table(), index.unique(), nextCols, nextPrefixes));
            }
        }
    }

    private static void renameColumnReferences(
            String tableName,
            String oldName,
            String newName,
            List<ColumnSpec> columns,
            List<String> primaryKey,
            List<UniqueKeySpec> uniqueKeys,
            List<IndexSpec> inlineIndexes,
            List<IndexSpec> indexes,
            List<CheckSpec> checks) throws SQLException {
        for (int i = 0; i < primaryKey.size(); i++) {
            if (primaryKey.get(i).equals(oldName)) {
                primaryKey.set(i, newName);
            }
        }
        for (int i = 0; i < uniqueKeys.size(); i++) {
            UniqueKeySpec unique = uniqueKeys.get(i);
            if (unique.columns().contains(oldName)) {
                List<String> renamed =
                        unique.columns().stream()
                                .map(col -> col.equals(oldName) ? newName : col)
                                .toList();
                uniqueKeys.set(i, new UniqueKeySpec(unique.name(), renamed, unique.descending()));
            }
        }
        renameColumnInIndexes(null, oldName, newName, inlineIndexes);
        renameColumnInIndexes(tableName, oldName, newName, indexes);
        for (int i = 0; i < checks.size(); i++) {
            CheckSpec check = checks.get(i);
            String rewritten = renameColumnInExpression(check.expression(), oldName, newName);
            if (!rewritten.equals(check.expression())) {
                checks.set(i, new CheckSpec(check.name(), rewritten));
            }
        }
        for (int i = 0; i < columns.size(); i++) {
            ColumnSpec col = columns.get(i);
            if (col.generatedExpression() != null) {
                String rewritten =
                        renameColumnInExpression(col.generatedExpression(), oldName, newName);
                if (!rewritten.equals(col.generatedExpression())) {
                    columns.set(
                            i,
                            new ColumnSpec(
                                    col.name(),
                                    col.type(),
                                    col.length(),
                                    col.unsigned(),
                                    col.autoIncrement(),
                                    col.notNull(),
                                    col.inlinePrimaryKey(),
                                    col.collation(),
                                    rewritten));
                }
            }
        }
    }

    private static void renameColumnInIndexes(
            String tableFilter, String oldName, String newName, List<IndexSpec> targetIndexes) {
        for (int i = 0; i < targetIndexes.size(); i++) {
            IndexSpec index = targetIndexes.get(i);
            if (tableFilter != null && !index.table().equals(tableFilter)) {
                continue;
            }
            if (!index.columns().contains(oldName)) {
                continue;
            }
            List<String> renamed =
                    index.columns().stream()
                            .map(col -> col.equals(oldName) ? newName : col)
                            .toList();
            targetIndexes.set(
                    i,
                    new IndexSpec(
                            index.name(), index.table(), index.unique(), renamed, index.prefixes()));
        }
    }

    private static boolean expressionReferencesColumn(String expression, String colName)
            throws SQLException {
        List<Token> tokens = ManagedSchemaDdlParser.scanTokens(expression, Integer.MAX_VALUE);
        for (int i = 0; i < tokens.size(); i++) {
            Token token = tokens.get(i);
            if (isFunctionName(tokens, i)) {
                continue;
            }
            if (token.kind() == TokenKind.WORD
                    && ManagedSchemaDdlParser.lower(ManagedSchemaDdlParser.unquote(token.text()))
                            .equals(colName)) {
                return true;
            }
        }
        return false;
    }

    private static String renameColumnInExpression(
            String expression, String oldName, String newName) throws SQLException {
        List<Token> tokens = ManagedSchemaDdlParser.scanTokens(expression, Integer.MAX_VALUE);
        StringBuilder out = new StringBuilder(expression.length());
        int cursor = 0;
        for (int i = 0; i < tokens.size(); i++) {
            Token token = tokens.get(i);
            if (isFunctionName(tokens, i)) {
                continue;
            }
            if (token.kind() == TokenKind.WORD
                    && ManagedSchemaDdlParser.lower(ManagedSchemaDdlParser.unquote(token.text()))
                            .equals(oldName)) {
                out.append(expression, cursor, token.start());
                if (token.text().startsWith("`") && token.text().endsWith("`")) {
                    out.append('`').append(newName).append('`');
                } else {
                    out.append(newName);
                }
                cursor = token.end();
            }
        }
        if (cursor == 0) {
            return expression;
        }
        out.append(expression, cursor, expression.length());
        return out.toString();
    }

    private static boolean isFunctionName(List<Token> tokens, int index) {
        return index + 1 < tokens.size()
                && tokens.get(index + 1).kind() == TokenKind.SYMBOL
                && "(".equals(tokens.get(index + 1).text());
    }

    private static void removeIndex(
            String indexName,
            String tableName,
            boolean ifExists,
            Map<String, TableSpec> tables,
            List<IndexSpec> indexes) throws SQLException {
        boolean removed =
                indexes.removeIf(
                        index ->
                                index.name().equals(indexName)
                                        && (tableName == null || index.table().equals(tableName)));
        for (Map.Entry<String, TableSpec> entry : tables.entrySet()) {
            if (tableName != null && !entry.getKey().equals(tableName)) {
                continue;
            }
            TableSpec spec = entry.getValue();
            List<IndexSpec> remainingInline = new ArrayList<>(spec.inlineIndexes());
            boolean inlineRemoved = remainingInline.removeIf(index -> index.name().equals(indexName));
            List<UniqueKeySpec> remainingUnique = new ArrayList<>(spec.uniqueKeys());
            boolean uniqueRemoved =
                    remainingUnique.removeIf(unique -> Objects.equals(unique.name(), indexName));
            if (inlineRemoved || uniqueRemoved) {
                removed = true;
                entry.setValue(
                        new TableSpec(
                                spec.name(),
                                spec.columns(),
                                spec.primaryKey(),
                                remainingUnique,
                                remainingInline,
                                spec.checks()));
            }
        }
        if (!removed && !ifExists) {
            throw new SQLException("DROP INDEX targets unknown index: " + indexName);
        }
    }
}
