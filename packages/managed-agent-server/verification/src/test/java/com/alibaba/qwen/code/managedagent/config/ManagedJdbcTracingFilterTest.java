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

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;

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
            statement.execute("CREATE TABLE ma_item (id BIGINT PRIMARY KEY, state VARCHAR(16))");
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
                .withPropertyValues(
                        "qwen.managed-agent.telemetry.enabled=true",
                        "qwen.managed-agent.telemetry.otlp-endpoint=",
                        "qwen.managed-agent.telemetry.sampling-ratio=1.0")
                .run(context -> {
                    DruidDataSource pool = context.getBean("managedAgentDataSource", DruidDataSource.class);
                    assertTrue(pool.getProxyFilters().stream().anyMatch(ManagedJdbcTracingFilter.class::isInstance));
                    JdbcTemplate jdbc = new JdbcTemplate(pool);
                    jdbc.execute("CREATE TABLE ma_wired (id BIGINT PRIMARY KEY)");
                    ManagedTracer tracer = context.getBean(ManagedTracer.class);
                    try (ManagedTracer.SpanScope ignored = tracer.spanBuilder("request").start()) {
                        jdbc.queryForList("SELECT id FROM ma_wired");
                    }
                    context.getBean(SdkTracerProvider.class).forceFlush().join(5, TimeUnit.SECONDS);
                    assertTrue(exporter.getFinishedSpanItems().stream()
                            .anyMatch(span -> "SELECT ma_wired".equals(span.getName())));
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

    @Configuration(proxyBeanMethods = false)
    @EnableConfigurationProperties(ManagedAgentProperties.class)
    static class PropertiesConfiguration {
    }
}
