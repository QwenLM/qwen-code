package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.druid.filter.FilterChain;
import com.alibaba.druid.filter.FilterEventAdapter;
import com.alibaba.druid.pool.DruidDataSource;
import com.alibaba.druid.pool.DruidPooledConnection;
import com.alibaba.druid.proxy.jdbc.ConnectionProxy;
import com.alibaba.druid.proxy.jdbc.DataSourceProxy;
import com.alibaba.druid.proxy.jdbc.ResultSetProxy;
import com.alibaba.druid.proxy.jdbc.StatementProxy;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer.SpanHandle;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer.SpanKind;
import org.springframework.beans.BeansException;
import org.springframework.beans.factory.ObjectProvider;

import java.sql.SQLException;
import java.sql.Savepoint;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Records the Managed Agent pool's connection waits, statements and commits as client spans, so a slow request's
 * trace shows which SQL, pool wait or commit took its time. Spans start only under an active span: background
 * ticks and other untraced work add nothing. Statement spans carry the operation and first table, never the SQL
 * text or its parameters.
 */
final class ManagedJdbcTracingFilter extends FilterEventAdapter {
    private static final String SPAN = ManagedJdbcTracingFilter.class.getName();
    private static final Pattern OPERATION = Pattern.compile("^\\s*([A-Za-z]{1,16})\\b");
    // Match INTO/UPDATE targets directly; reject FROM followed by '(' so EXTRACT(... FROM CURRENT_TIMESTAMP(6)) is skipped.
    private static final Pattern TABLE = Pattern.compile(
            "\\b(?:INTO|UPDATE)\\s+`?([A-Za-z0-9_]{1,64}+)`?|\\bFROM\\s+`?([A-Za-z0-9_]{1,64}+)`?(?!\\s*\\()",
            Pattern.CASE_INSENSITIVE);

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
        if (activeTracer() != null) {
            startStatement(statement, statement.getBatchSql());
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
        String operation = null;
        String table = null;
        if (sql != null) {
            Matcher matched = OPERATION.matcher(sql);
            if (matched.find()) {
                operation = matched.group(1).toUpperCase(Locale.ROOT);
            }
            matched = TABLE.matcher(sql);
            if (matched.find()) {
                table = matched.group(1) != null ? matched.group(1) : matched.group(2);
            }
        }
        String name = operation == null ? "jdbc.statement" : table == null ? operation : operation + " " + table;
        endStatement(statement, null);
        statement.putAttribute(SPAN, start(active, name, operation, table));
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
