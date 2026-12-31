package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.druid.filter.FilterChain;
import com.alibaba.druid.filter.FilterEventAdapter;
import com.alibaba.druid.pool.DruidDataSource;
import com.alibaba.druid.pool.DruidPooledConnection;
import com.alibaba.druid.proxy.jdbc.ConnectionProxy;
import com.alibaba.druid.proxy.jdbc.ResultSetProxy;
import com.alibaba.druid.proxy.jdbc.StatementProxy;
import io.micrometer.core.instrument.Gauge;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Timer;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.BasicFileAttributes;
import java.sql.SQLException;
import java.util.concurrent.TimeUnit;

final class ManagedLocalDbDiagnostics extends FilterEventAdapter {
    private final Path file;
    private volatile Timer execute;
    private volatile Timer acquire;
    private volatile Timer commit;

    ManagedLocalDbDiagnostics(Path file) {
        this.file = file;
    }

    void bindTo(MeterRegistry registry) {
        execute = Timer.builder("managed.local.db.execute")
                .description("Local H2 JDBC execute/query/update/batch duration;"
                        + " one per batch, excluding result consumption")
                .register(registry);
        acquire = Timer.builder("managed.local.db.acquire")
                .description("Local H2 pool checkout duration including wait, validation"
                        + " and connection creation")
                .register(registry);
        commit = Timer.builder("managed.local.db.commit")
                .description("Local H2 explicit commit duration excluding rollbacks;"
                        + " p95 is a process-local sliding percentile")
                .publishPercentiles(0.95)
                .register(registry);
        Gauge.builder("managed.local.db.file.bytes", file, ManagedLocalDbDiagnostics::fileSize)
                .description("Local H2 MVStore main file size; NaN when missing,"
                        + " symlinked or unreadable")
                .register(registry);
    }

    private static double fileSize(Path path) {
        try {
            var attributes = Files.readAttributes(path, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
            return attributes.isRegularFile() ? attributes.size() : Double.NaN;
        } catch (IOException | SecurityException ignored) {
            return Double.NaN;
        }
    }

    private static void record(Timer timer, long start) {
        // The pool can serve migrations before Spring binds the meters.
        if (timer != null) {
            try {
                timer.record(System.nanoTime() - start, TimeUnit.NANOSECONDS);
            } catch (RuntimeException ignored) {
                // A failed observation must not turn a completed commit into a retry.
            }
        }
    }

    @Override
    public DruidPooledConnection dataSource_getConnection(FilterChain chain, DruidDataSource source,
            long maxWaitMillis) throws SQLException {
        long start = System.nanoTime();
        try {
            return super.dataSource_getConnection(chain, source, maxWaitMillis);
        } finally {
            record(acquire, start);
        }
    }

    @Override
    public void connection_commit(FilterChain chain, ConnectionProxy connection) throws SQLException {
        long start = System.nanoTime();
        try {
            super.connection_commit(chain, connection);
        } finally {
            record(commit, start);
        }
    }

    @Override
    protected void statementExecuteBefore(StatementProxy statement, String sql) {
        statement.setLastExecuteStartNano(System.nanoTime());
    }

    @Override
    protected void statementExecuteQueryBefore(StatementProxy statement, String sql) {
        statement.setLastExecuteStartNano(System.nanoTime());
    }

    @Override
    protected void statementExecuteUpdateBefore(StatementProxy statement, String sql) {
        statement.setLastExecuteStartNano(System.nanoTime());
    }

    @Override
    protected void statementExecuteBatchBefore(StatementProxy statement) {
        statement.setLastExecuteStartNano(System.nanoTime());
    }

    @Override
    protected void statementExecuteAfter(StatementProxy statement, String sql, boolean result) {
        record(execute, statement.getLastExecuteStartNano());
    }

    @Override
    protected void statementExecuteQueryAfter(StatementProxy statement, String sql, ResultSetProxy result) {
        record(execute, statement.getLastExecuteStartNano());
    }

    @Override
    protected void statementExecuteUpdateAfter(StatementProxy statement, String sql, int count) {
        record(execute, statement.getLastExecuteStartNano());
    }

    @Override
    protected void statementExecuteBatchAfter(StatementProxy statement, int[] result) {
        record(execute, statement.getLastExecuteStartNano());
    }

    @Override
    protected void statement_executeErrorAfter(StatementProxy statement, String sql, Throwable error) {
        record(execute, statement.getLastExecuteStartNano());
    }
}
