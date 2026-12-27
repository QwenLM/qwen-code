package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.druid.pool.DruidDataSource;
import com.alibaba.druid.proxy.jdbc.StatementProxy;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.sdk.testing.exporter.InMemorySpanExporter;
import io.opentelemetry.sdk.trace.SdkTracerProvider;
import io.opentelemetry.sdk.trace.data.SpanData;
import io.opentelemetry.sdk.trace.export.SpanExporter;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.support.StaticListableBeanFactory;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DelegatingDataSource;

import javax.sql.DataSource;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class ManagedJdbcTracingFilterTest {
    private final SpanRecorder recorder = new SpanRecorder();
    private final ManagedJdbcTracingFilter filter = new ManagedJdbcTracingFilter(
            new StaticListableBeanFactory(Map.of("tracer", recorder.tracer)).getBeanProvider(ManagedTracer.class));
    private DruidDataSource source;

    @BeforeEach
    void open() throws SQLException {
        source = new DruidDataSource();
        source.setUrl("jdbc:h2:mem:jdbc-tracing-" + UUID.randomUUID() + ";DB_CLOSE_DELAY=-1");
        source.getProxyFilters().add(filter);
        source.init();
        try (Connection connection = source.getConnection(); Statement statement = connection.createStatement()) {
            statement.execute("CREATE TABLE ma_item (id BIGINT PRIMARY KEY, state VARCHAR(16),"
                    + " display_name VARCHAR(32), created_at TIMESTAMP)");
            statement.execute("CREATE TABLE ma_turn (id BIGINT PRIMARY KEY)");
        }
    }

    @AfterEach
    void close() {
        source.close();
    }

    @Test
    void recordsPoolWaitStatementsAndCommitsUnderTheActiveSpan() throws SQLException {
        String parent;
        try (ManagedTracer.SpanScope request = recorder.tracer.spanBuilder("request").start()) {
            parent = request.traceContext().orElseThrow().spanId();
            try (Connection connection = source.getConnection()) {
                connection.setAutoCommit(false);
                try (PreparedStatement insert = connection.prepareStatement(
                        "INSERT INTO ma_item (id, state) VALUES (?, 'PENDING')")) {
                    insert.setLong(1, 1);
                    insert.executeUpdate();
                }
                connection.commit();
                try (PreparedStatement update = connection.prepareStatement(
                        "UPDATE ma_item SET state = ? WHERE id = ?")) {
                    update.setString(1, "secret-value");
                    update.setLong(2, 1);
                    update.executeUpdate();
                }
                connection.rollback();
                // A connection returned in manual-commit mode would add the pool's own ROLLBACK.
                connection.setAutoCommit(true);
                try (PreparedStatement select = connection.prepareStatement(
                        "SELECT i.state FROM ma_item i WHERE i.id = ?")) {
                    select.setLong(1, 1);
                    select.executeQuery().close();
                }
            }
        }

        String[] names = {"jdbc.connection.acquire", "INSERT ma_item", "COMMIT", "UPDATE ma_item", "ROLLBACK",
            "SELECT ma_item"};
        for (String name : names) {
            assertEquals(1, recorder.spans(name).size(), name);
            SpanData span = recorder.spans(name).getFirst();
            assertEquals(parent, span.getParentSpanId(), name);
            assertEquals(SpanKind.CLIENT, span.getKind(), name);
        }
        SpanData update = recorder.spans("UPDATE ma_item").getFirst();
        assertEquals("h2", SpanRecorder.attribute(update, "db.system.name"));
        assertEquals("UPDATE", SpanRecorder.attribute(update, "db.operation.name"));
        assertEquals("ma_item", SpanRecorder.attribute(update, "db.collection.name"));
        assertEquals(3, update.getAttributes().size(), "neither SQL text nor parameters are recorded");
    }

    @Test
    void recordsAFailedStatementAsAnError() throws SQLException {
        try (ManagedTracer.SpanScope ignored = recorder.tracer.spanBuilder("request").start();
                Connection connection = source.getConnection();
                Statement statement = connection.createStatement()) {
            assertThrows(SQLException.class, () -> statement.executeQuery("SELECT missing FROM ma_item"));
        }

        assertEquals(StatusCode.ERROR, recorder.spans("SELECT ma_item").getFirst().getStatus().getStatusCode());
    }

    @Test
    void skipsFunctionFromClausesWhenExtractingTableNames() throws SQLException {
        try (ManagedTracer.SpanScope ignored = recorder.tracer.spanBuilder("request").start();
                Connection connection = source.getConnection();
                Statement statement = connection.createStatement()) {
            statement.executeQuery("SELECT EXTRACT(MICROSECOND FROM CURRENT_TIMESTAMP(6))").close();
            statement.executeQuery(
                    "SELECT EXTRACT(MICROSECOND FROM CURRENT_TIMESTAMP(6)) AS us FROM ma_item").close();
        }

        assertEquals(1, recorder.spans("SELECT").size());
        assertNull(SpanRecorder.attribute(recorder.spans("SELECT").getFirst(), "db.collection.name"));
        assertEquals(1, recorder.spans("SELECT ma_item").size());
        assertEquals("ma_item",
                SpanRecorder.attribute(recorder.spans("SELECT ma_item").getFirst(), "db.collection.name"));
        assertTrue(recorder.spans("SELECT CURRENT_TIMESTAMP").isEmpty());
    }

    @Test
    void parsesOrdinarySqlShapesAndFailsClosedOnUnparseableSql() throws SQLException {
        try (ManagedTracer.SpanScope ignored = recorder.tracer.spanBuilder("request").start();
                Connection connection = source.getConnection();
                Statement statement = connection.createStatement()) {
            statement.executeQuery("SELECT EXTRACT(YEAR FROM created_at) FROM ma_item").close();
            statement.executeQuery("SELECT TRIM(BOTH ' ' FROM display_name) FROM ma_item").close();
            statement.executeQuery("SELECT SUBSTRING(display_name FROM 1 FOR 3) FROM ma_item").close();
            statement.executeQuery("WITH recent AS (SELECT id FROM ma_turn) SELECT id FROM recent").close();
            statement.executeQuery("WITH recent AS (SELECT id FROM ma_turn) SELECT id FROM ma_item").close();
            statement.executeQuery("/* leading comment */ SELECT id FROM ma_item").close();
            statement.executeQuery("SELECT id FROM PUBLIC.ma_item").close();
            statement.executeQuery("SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE 1 = 0").close();

            StatementProxy proxy = statementProxy();
            filter.statementExecuteQueryBefore(proxy, "SELECT id FROM `db`.`ma_item`");
            filter.statementExecuteQueryAfter(proxy, "SELECT id FROM `db`.`ma_item`", null);

            filter.statementExecuteUpdateBefore(proxy, "INSERT IGNORE INTO ma_item (id, state) VALUES (?, ?)");
            filter.statementExecuteUpdateAfter(proxy, "INSERT IGNORE INTO ma_item (id, state) VALUES (?, ?)", 1);

            filter.statementExecuteBefore(proxy, "NOT VALID SQL (((");
            filter.statementExecuteAfter(proxy, "NOT VALID SQL (((", false);

            filter.statementExecuteBefore(proxy, "INSERT INTO ma_item (id) VALUES (1); UPDATE ma_turn SET id = 2");
            filter.statementExecuteAfter(proxy, "INSERT INTO ma_item (id) VALUES (1); UPDATE ma_turn SET id = 2",
                    false);
        }

        assertEquals(7, recorder.spans("SELECT ma_item").size());
        for (SpanData span : recorder.spans("SELECT ma_item")) {
            assertEquals("SELECT", SpanRecorder.attribute(span, "db.operation.name"));
            assertEquals("ma_item", SpanRecorder.attribute(span, "db.collection.name"));
            assertEquals(3, span.getAttributes().size());
        }
        assertEquals(1, recorder.spans("SELECT ma_turn").size());
        SpanData cteSpan = recorder.spans("SELECT ma_turn").getFirst();
        assertEquals("SELECT", SpanRecorder.attribute(cteSpan, "db.operation.name"));
        assertEquals("ma_turn", SpanRecorder.attribute(cteSpan, "db.collection.name"));
        assertEquals(1, recorder.spans("SELECT TABLES").size());
        assertEquals(1, recorder.spans("INSERT ma_item").size());
        assertEquals("INSERT", SpanRecorder.attribute(recorder.spans("INSERT ma_item").getFirst(), "db.operation.name"));
        assertEquals("ma_item",
                SpanRecorder.attribute(recorder.spans("INSERT ma_item").getFirst(), "db.collection.name"));
        assertEquals(2, recorder.spans("jdbc.statement").size());
        for (SpanData fallback : recorder.spans("jdbc.statement")) {
            assertEquals("h2", SpanRecorder.attribute(fallback, "db.system.name"));
            assertNull(SpanRecorder.attribute(fallback, "db.operation.name"));
            assertNull(SpanRecorder.attribute(fallback, "db.collection.name"));
            assertEquals(1, fallback.getAttributes().size());
        }
        assertTrue(recorder.spans("SELECT created_at").isEmpty());
        assertTrue(recorder.spans("SELECT display_name").isEmpty());
        assertTrue(recorder.spans("SELECT 1").isEmpty());
        assertTrue(recorder.spans("WITH ma_turn").isEmpty());
        assertTrue(recorder.spans("SELECT PUBLIC").isEmpty());
        assertTrue(recorder.spans("SELECT INFORMATION_SCHEMA").isEmpty());
        assertTrue(recorder.spans("SELECT db").isEmpty());
    }

    @Test
    void addsNoSpansWithoutAnActiveSpan() throws SQLException {
        try (Connection connection = source.getConnection(); Statement statement = connection.createStatement()) {
            statement.executeQuery("SELECT id FROM ma_item").close();
        }

        assertTrue(recorder.spans("SELECT ma_item").isEmpty());
        assertTrue(recorder.spans("jdbc.connection.acquire").isEmpty());
    }

    @Test
    void readsBatchSqlOnlyForATracedBatch() throws SQLException {
        StatementProxy untraced = mock(StatementProxy.class);
        filter.statementExecuteBatchBefore(untraced);
        verify(untraced, never()).getBatchSql();

        try (ManagedTracer.SpanScope ignored = recorder.tracer.spanBuilder("request").start();
                Connection connection = source.getConnection();
                PreparedStatement insert = connection.prepareStatement(
                        "INSERT INTO ma_item (id, state) VALUES (?, 'PENDING')")) {
            insert.setLong(1, 1);
            insert.addBatch();
            insert.setLong(1, 2);
            insert.addBatch();
            insert.executeBatch();
        }

        assertEquals(1, recorder.spans("INSERT ma_item").size());
    }

    @Test
    void telemetryConfigurationInstallsFilterOnManagedAgentDataSourceOnlyWhenEnabled() {
        InMemorySpanExporter exporter = InMemorySpanExporter.create();
        new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class, ManagedTelemetryConfiguration.class)
                .withBean("testSpanExporter", SpanExporter.class, () -> exporter)
                .withBean("managedAgentDataSource", DruidDataSource.class, () -> {
                    DruidDataSource pool = new DruidDataSource();
                    pool.setUrl("jdbc:h2:mem:jdbc-wiring-on-" + UUID.randomUUID() + ";DB_CLOSE_DELAY=-1");
                    return pool;
                }, def -> def.setDestroyMethodName("close"))
                .withBean("otherDataSource", DruidDataSource.class, () -> {
                    DruidDataSource pool = new DruidDataSource();
                    pool.setUrl("jdbc:h2:mem:jdbc-wiring-other-" + UUID.randomUUID() + ";DB_CLOSE_DELAY=-1");
                    return pool;
                }, def -> def.setDestroyMethodName("close"))
                .withPropertyValues(
                        "qwen.managed-agent.telemetry.enabled=true",
                        "qwen.managed-agent.telemetry.otlp-endpoint=",
                        "qwen.managed-agent.telemetry.sampling-ratio=1.0")
                .run(context -> {
                    DruidDataSource pool = context.getBean("managedAgentDataSource", DruidDataSource.class);
                    DruidDataSource other = context.getBean("otherDataSource", DruidDataSource.class);
                    assertTrue(pool.getProxyFilters().stream().anyMatch(ManagedJdbcTracingFilter.class::isInstance));
                    assertFalse(other.getProxyFilters().stream().anyMatch(ManagedJdbcTracingFilter.class::isInstance));
                    JdbcTemplate jdbc = new JdbcTemplate(pool);
                    jdbc.execute("CREATE TABLE ma_wired (id BIGINT PRIMARY KEY)");
                    ManagedTracer tracer = context.getBean(ManagedTracer.class);
                    try (ManagedTracer.SpanScope ignored = tracer.spanBuilder("request").start()) {
                        jdbc.queryForList("SELECT id FROM ma_wired");
                    }
                    context.getBean(SdkTracerProvider.class).forceFlush().join(5, TimeUnit.SECONDS);
                    assertTrue(exporter.getFinishedSpanItems().stream()
                            .anyMatch(span -> "SELECT ma_wired".equals(span.getName())
                                    && "h2".equals(SpanRecorder.attribute(span, "db.system.name"))));
                });

        new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class, ManagedTelemetryConfiguration.class)
                .withBean("managedAgentDataSource", DruidDataSource.class, () -> {
                    DruidDataSource pool = new DruidDataSource();
                    pool.setUrl("jdbc:h2:mem:jdbc-wiring-off-" + UUID.randomUUID() + ";DB_CLOSE_DELAY=-1");
                    return pool;
                }, def -> def.setDestroyMethodName("close"))
                .run(context -> {
                    DruidDataSource pool = context.getBean("managedAgentDataSource", DruidDataSource.class);
                    assertFalse(pool.getProxyFilters().stream().anyMatch(ManagedJdbcTracingFilter.class::isInstance));
                });
    }

    @Test
    void telemetryConfigurationUnwrapsWrappedDataSourceAndInitializesPreInitedPool() {
        InMemorySpanExporter wrappedExporter = InMemorySpanExporter.create();
        DruidDataSource wrappedPool = new DruidDataSource();
        wrappedPool.setUrl("jdbc:h2:mem:jdbc-wiring-wrapped-" + UUID.randomUUID() + ";DB_CLOSE_DELAY=-1");
        try {
            new ApplicationContextRunner()
                    .withUserConfiguration(PropertiesConfiguration.class, ManagedTelemetryConfiguration.class)
                    .withBean("testSpanExporter", SpanExporter.class, () -> wrappedExporter)
                    .withBean("managedAgentDataSource", DataSource.class, () -> new DelegatingDataSource(wrappedPool))
                    .withPropertyValues(
                            "qwen.managed-agent.telemetry.enabled=true",
                            "qwen.managed-agent.telemetry.otlp-endpoint=",
                            "qwen.managed-agent.telemetry.sampling-ratio=1.0")
                    .run(context -> {
                        assertTrue(wrappedPool.getProxyFilters().stream()
                                .anyMatch(ManagedJdbcTracingFilter.class::isInstance));
                        JdbcTemplate jdbc = new JdbcTemplate(
                                context.getBean("managedAgentDataSource", DataSource.class));
                        jdbc.execute("CREATE TABLE ma_wrapped (id BIGINT PRIMARY KEY)");
                        ManagedTracer tracer = context.getBean(ManagedTracer.class);
                        try (ManagedTracer.SpanScope ignored = tracer.spanBuilder("request").start()) {
                            jdbc.queryForList("SELECT id FROM ma_wrapped");
                        }
                        context.getBean(SdkTracerProvider.class).forceFlush().join(5, TimeUnit.SECONDS);
                        assertTrue(wrappedExporter.getFinishedSpanItems().stream()
                                .anyMatch(span -> "SELECT ma_wrapped".equals(span.getName())
                                        && "h2".equals(SpanRecorder.attribute(span, "db.system.name"))));
                    });
        } finally {
            wrappedPool.close();
        }

        InMemorySpanExporter initedExporter = InMemorySpanExporter.create();
        new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class, ManagedTelemetryConfiguration.class)
                .withBean("testSpanExporter", SpanExporter.class, () -> initedExporter)
                .withBean("managedAgentDataSource", DruidDataSource.class, () -> {
                    DruidDataSource pool = new DruidDataSource();
                    pool.setUrl("jdbc:h2:mem:jdbc-wiring-inited-" + UUID.randomUUID() + ";DB_CLOSE_DELAY=-1");
                    try {
                        pool.init();
                    } catch (SQLException failure) {
                        throw new IllegalStateException(failure);
                    }
                    return pool;
                }, def -> def.setDestroyMethodName("close"))
                .withPropertyValues(
                        "qwen.managed-agent.telemetry.enabled=true",
                        "qwen.managed-agent.telemetry.otlp-endpoint=",
                        "qwen.managed-agent.telemetry.sampling-ratio=1.0")
                .run(context -> {
                    DruidDataSource pool = context.getBean("managedAgentDataSource", DruidDataSource.class);
                    assertTrue(pool.isInited());
                    assertTrue(pool.getProxyFilters().stream().anyMatch(ManagedJdbcTracingFilter.class::isInstance));
                    JdbcTemplate jdbc = new JdbcTemplate(pool);
                    jdbc.execute("CREATE TABLE ma_inited (id BIGINT PRIMARY KEY)");
                    ManagedTracer tracer = context.getBean(ManagedTracer.class);
                    try (ManagedTracer.SpanScope ignored = tracer.spanBuilder("request").start()) {
                        jdbc.queryForList("SELECT id FROM ma_inited");
                    }
                    context.getBean(SdkTracerProvider.class).forceFlush().join(5, TimeUnit.SECONDS);
                    assertTrue(initedExporter.getFinishedSpanItems().stream()
                            .anyMatch(span -> "SELECT ma_inited".equals(span.getName())
                                    && "h2".equals(SpanRecorder.attribute(span, "db.system.name"))));
                });
    }

    private static StatementProxy statementProxy() {
        Map<String, Object> attributes = new HashMap<>();
        StatementProxy proxy = mock(StatementProxy.class);
        when(proxy.getAttributes()).thenReturn(attributes);
        when(proxy.getAttributesSize()).thenAnswer(invocation -> attributes.size());
        doAnswer(invocation -> {
            attributes.put(invocation.getArgument(0), invocation.getArgument(1));
            return null;
        }).when(proxy).putAttribute(anyString(), any());
        return proxy;
    }

    @Configuration(proxyBeanMethods = false)
    @EnableConfigurationProperties(ManagedAgentProperties.class)
    static class PropertiesConfiguration {
    }
}
