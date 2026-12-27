package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.druid.DbType;
import com.alibaba.druid.filter.FilterChain;
import com.alibaba.druid.filter.FilterEventAdapter;
import com.alibaba.druid.pool.DruidDataSource;
import com.alibaba.druid.pool.DruidPooledConnection;
import com.alibaba.druid.proxy.jdbc.ConnectionProxy;
import com.alibaba.druid.proxy.jdbc.DataSourceProxy;
import com.alibaba.druid.proxy.jdbc.ResultSetProxy;
import com.alibaba.druid.proxy.jdbc.StatementProxy;
import com.alibaba.druid.sql.SQLUtils;
import com.alibaba.druid.sql.ast.SQLStatement;
import com.alibaba.druid.sql.ast.statement.SQLAlterTableStatement;
import com.alibaba.druid.sql.ast.statement.SQLCallStatement;
import com.alibaba.druid.sql.ast.statement.SQLCreateTableStatement;
import com.alibaba.druid.sql.ast.statement.SQLDeleteStatement;
import com.alibaba.druid.sql.ast.statement.SQLDropTableStatement;
import com.alibaba.druid.sql.ast.statement.SQLExprTableSource;
import com.alibaba.druid.sql.ast.statement.SQLInsertInto;
import com.alibaba.druid.sql.ast.statement.SQLJoinTableSource;
import com.alibaba.druid.sql.ast.statement.SQLMergeStatement;
import com.alibaba.druid.sql.ast.statement.SQLReplaceStatement;
import com.alibaba.druid.sql.ast.statement.SQLSelect;
import com.alibaba.druid.sql.ast.statement.SQLSelectQuery;
import com.alibaba.druid.sql.ast.statement.SQLSelectQueryBlock;
import com.alibaba.druid.sql.ast.statement.SQLSelectStatement;
import com.alibaba.druid.sql.ast.statement.SQLSetStatement;
import com.alibaba.druid.sql.ast.statement.SQLShowStatement;
import com.alibaba.druid.sql.ast.statement.SQLSubqueryTableSource;
import com.alibaba.druid.sql.ast.statement.SQLTableSource;
import com.alibaba.druid.sql.ast.statement.SQLTruncateStatement;
import com.alibaba.druid.sql.ast.statement.SQLUnionQuery;
import com.alibaba.druid.sql.ast.statement.SQLUnionQueryTableSource;
import com.alibaba.druid.sql.ast.statement.SQLUpdateStatement;
import com.alibaba.druid.sql.ast.statement.SQLWithSubqueryClause;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer.SpanHandle;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer.SpanKind;
import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.BeansException;
import org.springframework.beans.factory.ObjectProvider;

import java.sql.SQLException;
import java.sql.Savepoint;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.Set;

/**
 * Records the Managed Agent pool's connection waits, statements and commits as client spans, so a slow request's
 * trace shows which SQL, pool wait or commit took its time. Spans start only under an active span: background
 * ticks and other untraced work add nothing. Statement spans carry the operation and first table, never the SQL
 * text or its parameters.
 */
final class ManagedJdbcTracingFilter extends FilterEventAdapter {
    private static final String SPAN = ManagedJdbcTracingFilter.class.getName();

    private final ObjectProvider<ManagedTracer> tracers;
    private volatile ManagedTracer tracer;
    private volatile DataSourceProxy dataSource;

    ManagedJdbcTracingFilter(ObjectProvider<ManagedTracer> tracers) {
        this.tracers = tracers;
    }

    @Override
    public void init(DataSourceProxy dataSource) {
        this.dataSource = dataSource;
    }

    @Override
    public DruidPooledConnection dataSource_getConnection(FilterChain chain, DruidDataSource dataSource,
            long maxWaitMillis) throws SQLException {
        return traced("jdbc.connection.acquire", null,
                () -> super.dataSource_getConnection(chain, dataSource, maxWaitMillis));
    }

    @Override
    public void connection_commit(FilterChain chain, ConnectionProxy connection) throws SQLException {
        traced("COMMIT", "COMMIT", () -> {
            super.connection_commit(chain, connection);
            return null;
        });
    }

    @Override
    public void connection_rollback(FilterChain chain, ConnectionProxy connection) throws SQLException {
        traced("ROLLBACK", "ROLLBACK", () -> {
            super.connection_rollback(chain, connection);
            return null;
        });
    }

    @Override
    public void connection_rollback(FilterChain chain, ConnectionProxy connection, Savepoint savepoint)
            throws SQLException {
        traced("ROLLBACK", "ROLLBACK", () -> {
            super.connection_rollback(chain, connection, savepoint);
            return null;
        });
    }

    @Override
    protected void statementExecuteBefore(StatementProxy statement, String sql) {
        startStatement(statement, sql);
    }

    @Override
    protected void statementExecuteAfter(StatementProxy statement, String sql, boolean result) {
        endStatement(statement, null);
    }

    @Override
    protected void statementExecuteQueryBefore(StatementProxy statement, String sql) {
        startStatement(statement, sql);
    }

    @Override
    protected void statementExecuteQueryAfter(StatementProxy statement, String sql, ResultSetProxy resultSet) {
        endStatement(statement, null);
    }

    @Override
    protected void statementExecuteUpdateBefore(StatementProxy statement, String sql) {
        startStatement(statement, sql);
    }

    @Override
    protected void statementExecuteUpdateAfter(StatementProxy statement, String sql, int updateCount) {
        endStatement(statement, null);
    }

    @Override
    protected void statementExecuteBatchBefore(StatementProxy statement) {
        // Druid joins the whole batch into a new string, so an untraced batch must not ask for it.
        ManagedTracer active = activeTracer();
        if (active != null) {
            startStatement(active, statement, statement.getBatchSql());
        }
    }

    @Override
    protected void statementExecuteBatchAfter(StatementProxy statement, int[] result) {
        endStatement(statement, null);
    }

    @Override
    protected void statement_executeErrorAfter(StatementProxy statement, String sql, Throwable error) {
        endStatement(statement, error);
    }

    private void startStatement(StatementProxy statement, String sql) {
        ManagedTracer active = activeTracer();
        if (active == null) {
            return;
        }
        startStatement(active, statement, sql);
    }

    private void startStatement(ManagedTracer active, StatementProxy statement, String sql) {
        StatementInfo info = parseStatement(sql);
        String name = info.operation() == null ? "jdbc.statement"
                : info.table() == null ? info.operation() : info.operation() + " " + info.table();
        endStatement(statement, null);
        statement.putAttribute(SPAN, start(active, name, info.operation(), info.table()));
    }

    private StatementInfo parseStatement(String sql) {
        if (StringUtils.isBlank(sql)) {
            return StatementInfo.UNKNOWN;
        }
        List<SQLStatement> statements;
        try {
            statements = SQLUtils.parseStatements(sql, parserDbType());
        } catch (RuntimeException ignored) {
            // Fail closed on unparseable or unsupported dialect SQL; tracing must never disrupt JDBC execution.
            return StatementInfo.UNKNOWN;
        }
        if (statements == null || statements.isEmpty()) {
            return StatementInfo.UNKNOWN;
        }
        StatementInfo first = extract(statements.getFirst());
        if (first.operation() == null) {
            return StatementInfo.UNKNOWN;
        }
        String table = first.table();
        for (int i = 1; i < statements.size(); i++) {
            StatementInfo next = extract(statements.get(i));
            if (!first.operation().equals(next.operation())) {
                return StatementInfo.UNKNOWN;
            }
            if (!Objects.equals(table, next.table())) {
                table = null;
            }
        }
        return new StatementInfo(first.operation(), table);
    }

    private DbType parserDbType() {
        String raw = dataSource == null ? null : dataSource.getDbType();
        DbType dbType = raw == null ? null : DbType.of(raw.toLowerCase(Locale.ROOT));
        // Managed-local and H2 tests run H2 in MySQL mode, while Druid's h2 parser lacks MySQL clauses
        // such as INSERT IGNORE, ON DUPLICATE KEY UPDATE, USE INDEX, and FOR UPDATE SKIP LOCKED.
        return dbType == null || dbType == DbType.h2 || dbType == DbType.other ? DbType.mysql : dbType;
    }

    private static StatementInfo extract(SQLStatement statement) {
        if (statement instanceof SQLSelectStatement select) {
            return new StatementInfo("SELECT", selectTable(select.getSelect(), null, null));
        }
        if (statement instanceof SQLInsertInto insert) {
            return new StatementInfo("INSERT", tableSourceName(insert.getTableSource(), null, null));
        }
        if (statement instanceof SQLUpdateStatement update) {
            return new StatementInfo("UPDATE", tableSourceName(update.getTableSource(), null, null));
        }
        if (statement instanceof SQLDeleteStatement delete) {
            SQLTableSource target = delete.getFrom() != null ? delete.getFrom() : delete.getTableSource();
            return new StatementInfo("DELETE", tableSourceName(target, null, null));
        }
        if (statement instanceof SQLReplaceStatement replace) {
            return new StatementInfo("REPLACE", tableSourceName(replace.getTableSource(), null, null));
        }
        if (statement instanceof SQLMergeStatement merge) {
            return new StatementInfo("MERGE", tableSourceName(merge.getInto(), null, null));
        }
        if (statement instanceof SQLCreateTableStatement create) {
            return new StatementInfo("CREATE", tableSourceName(create.getTableSource(), null, null));
        }
        if (statement instanceof SQLAlterTableStatement alter) {
            return new StatementInfo("ALTER", tableSourceName(alter.getTableSource(), null, null));
        }
        if (statement instanceof SQLDropTableStatement drop) {
            return new StatementInfo("DROP", firstTableSource(drop.getTableSources()));
        }
        if (statement instanceof SQLTruncateStatement truncate) {
            return new StatementInfo("TRUNCATE", firstTableSource(truncate.getTableSources()));
        }
        if (statement instanceof SQLCallStatement) {
            return new StatementInfo("CALL", null);
        }
        if (statement instanceof SQLSetStatement) {
            return new StatementInfo("SET", null);
        }
        if (statement instanceof SQLShowStatement) {
            return new StatementInfo("SHOW", null);
        }
        return StatementInfo.UNKNOWN;
    }

    private static String firstTableSource(List<SQLExprTableSource> sources) {
        if (sources == null || sources.isEmpty()) {
            return null;
        }
        return tableSourceName(sources.getFirst(), null, null);
    }

    private static String selectTable(SQLSelect select, SQLWithSubqueryClause outerWith, Set<String> seenCtes) {
        if (select == null) {
            return null;
        }
        SQLWithSubqueryClause with = select.getWithSubQuery() != null ? select.getWithSubQuery() : outerWith;
        return queryTable(select.getQuery(), with, seenCtes);
    }

    private static String queryTable(SQLSelectQuery query, SQLWithSubqueryClause with, Set<String> seenCtes) {
        if (query instanceof SQLSelectQueryBlock block) {
            return tableSourceName(block.getFrom(), with, seenCtes);
        }
        if (query instanceof SQLUnionQuery union) {
            String left = queryTable(union.getLeft(), with, seenCtes);
            return left != null ? left : queryTable(union.getRight(), with, seenCtes);
        }
        return null;
    }

    private static String tableSourceName(SQLTableSource source, SQLWithSubqueryClause with, Set<String> seenCtes) {
        if (source instanceof SQLExprTableSource expr) {
            String name = StringUtils.trimToNull(expr.getTableName(true));
            if (name == null) {
                return null;
            }
            if (expr.getSchema() == null && with != null) {
                SQLWithSubqueryClause.Entry cte = findCte(with, name);
                if (cte != null) {
                    Set<String> visited = seenCtes != null ? seenCtes : new HashSet<>();
                    if (visited.add(name.toLowerCase(Locale.ROOT))) {
                        return selectTable(cte.getSubQuery(), with, visited);
                    }
                    return null;
                }
            }
            return name;
        }
        if (source instanceof SQLJoinTableSource join) {
            String left = tableSourceName(join.getLeft(), with, seenCtes);
            return left != null ? left : tableSourceName(join.getRight(), with, seenCtes);
        }
        if (source instanceof SQLSubqueryTableSource subquery) {
            return selectTable(subquery.getSelect(), with, seenCtes);
        }
        if (source instanceof SQLUnionQueryTableSource union) {
            return queryTable(union.getUnion(), with, seenCtes);
        }
        return null;
    }

    private static SQLWithSubqueryClause.Entry findCte(SQLWithSubqueryClause with, String name) {
        for (SQLWithSubqueryClause.Entry entry : with.getEntries()) {
            String rawAlias = entry.getAlias();
            String alias = rawAlias == null ? null : StringUtils.trimToNull(SQLUtils.normalize(rawAlias));
            if (alias != null && alias.equalsIgnoreCase(name)) {
                return entry;
            }
        }
        return null;
    }

    private record StatementInfo(String operation, String table) {
        static final StatementInfo UNKNOWN = new StatementInfo(null, null);
    }

    private static void endStatement(StatementProxy statement, Throwable error) {
        if (statement.getAttributesSize() == 0) {
            return;
        }
        if (statement.getAttributes().remove(SPAN) instanceof SpanHandle span) {
            if (error != null) {
                span.recordSafeError(error);
            }
            span.end();
        }
    }

    private interface JdbcCall<T> {
        T call() throws SQLException;
    }

    private <T> T traced(String name, String operation, JdbcCall<T> call) throws SQLException {
        ManagedTracer active = activeTracer();
        if (active == null) {
            return call.call();
        }
        SpanHandle span = start(active, name, operation, null);
        try {
            return call.call();
        } catch (SQLException | RuntimeException | Error failure) {
            span.recordSafeError(failure);
            throw failure;
        } finally {
            span.end();
        }
    }

    private ManagedTracer activeTracer() {
        ManagedTracer current = tracer;
        if (current == null) {
            try {
                current = tracers.getIfAvailable(() -> ManagedTracer.NOOP);
            } catch (BeansException notYetCreatable) {
                // A host whose tracer is still being created cannot trace this statement, which must still run.
                return null;
            }
            tracer = current;
        }
        return current.isEnabled() && current.currentContext().isPresent() ? current : null;
    }

    private SpanHandle start(ManagedTracer current, String name, String operation, String table) {
        ManagedTracer.SpanBuilder builder = current.spanBuilder(name).kind(SpanKind.CLIENT);
        // The pool resolves its database type only after initializing its filters.
        String dbSystem = dataSource == null ? null : dataSource.getDbType();
        if (dbSystem != null) {
            builder = builder.attribute("db.system.name", dbSystem);
        }
        if (operation != null) {
            builder = builder.attribute("db.operation.name", operation);
        }
        if (table != null) {
            builder = builder.attribute("db.collection.name", table);
        }
        return builder.startDetached();
    }
}
