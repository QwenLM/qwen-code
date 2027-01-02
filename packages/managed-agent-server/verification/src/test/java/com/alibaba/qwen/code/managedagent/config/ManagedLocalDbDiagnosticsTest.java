package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.druid.pool.DruidDataSource;
import com.alibaba.druid.pool.DruidPooledConnection;
import io.micrometer.core.instrument.Clock;
import io.micrometer.core.instrument.binder.MeterBinder;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import io.micrometer.registry.otlp.OtlpConfig;
import io.micrometer.registry.otlp.OtlpMeterRegistry;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.autoconfigure.AutoConfigurations;
import org.springframework.boot.autoconfigure.flyway.FlywayAutoConfiguration;
import org.springframework.boot.autoconfigure.jdbc.DataSourceAutoConfiguration;
import org.springframework.boot.autoconfigure.jdbc.DataSourceProperties;
import org.springframework.boot.autoconfigure.web.ServerProperties;
import org.springframework.boot.test.context.ConfigDataApplicationContextInitializer;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.mock.env.MockEnvironment;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.lang.ref.Reference;
import java.net.InetAddress;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.SQLException;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

@EnabledOnOs({OS.LINUX, OS.MAC})
class ManagedLocalDbDiagnosticsTest {
    @TempDir
    Path directory;

    private ApplicationContextRunner local() {
        return new ApplicationContextRunner()
                .withInitializer(new ConfigDataApplicationContextInitializer())
                .withConfiguration(AutoConfigurations.of(DataSourceAutoConfiguration.class, FlywayAutoConfiguration.class))
                .withUserConfiguration(ManagedLocalConfigurationTest.ProfileConfiguration.class,
                        ManagedTelemetryConfiguration.DruidMetrics.class)
                .withPropertyValues("spring.profiles.active=managed-local",
                        "QWEN_MANAGED_AGENT_LOCAL_DATA_DIRECTORY=" + canonicalDirectory(),
                        "QWEN_MANAGED_AGENT_WORKSPACE_ID=test-db");
    }

    private Path canonicalDirectory() {
        try {
            return directory.toRealPath();
        } catch (IOException error) {
            throw new UncheckedIOException(error);
        }
    }

    @Test
    void defaultPoolHasNoFilters() {
        local().run(context -> assertThat(context.getBean(DruidDataSource.class).getProxyFilters()).isEmpty());
    }

    @Test
    void mysqlPoolGetsNoDiagnosticsFilter() throws Exception {
        Path root = canonicalDirectory();
        var source = new DataSourceProperties();
        source.setUrl("jdbc:mysql://127.0.0.1:3306/qwen_managed_agent");
        source.setUsername("qwen_user");
        source.setPassword("");
        var server = new ServerProperties();
        server.setAddress(InetAddress.getByName("127.0.0.1"));
        var properties = new ManagedAgentProperties();
        properties.getAuth().setMode("signed");
        properties.getSessionStore().setBaseUrl("http://127.0.0.1:8080");
        var broker = properties.getRuntimeBroker();
        broker.setVerifiedWorkspaceRecoveryEnabled(true);
        broker.setStateDirectory(root.resolve("runtime").toString());
        broker.setWorkspaceCwd(root.resolve("legacy").toString());
        broker.setWorkspaceCreationRoot(root.resolve("workspaces").toString());
        properties.getTelemetry().setMetricsExportEnabled(true);
        try (var dataSource = new ManagedLocalConfiguration().managedLocalDataSource(source, server, properties,
                new MockEnvironment().withProperty(
                        "QWEN_MANAGED_AGENT_LOCAL_DATA_DIRECTORY", root.toString()))) {
            assertThat(dataSource.getProxyFilters()).noneMatch(ManagedLocalDbDiagnostics.class::isInstance);
        }
    }

    @Test
    void fileBytesGaugeReportsNaNWhenMissingOrSymlinked() throws IOException {
        Path missing = directory.resolve("missing.mv.db");
        Path existing = directory.resolve("existing.mv.db");
        Files.writeString(existing, "x");
        Path missingLink = directory.resolve("missing.mv.db.link");
        Path existingLink = directory.resolve("existing.mv.db.link");
        Files.createSymbolicLink(missingLink, missing);
        Files.createSymbolicLink(existingLink, existing);
        assertThat(fileBytes(missing)).isNaN();
        assertThat(fileBytes(missingLink)).isNaN();
        assertThat(fileBytes(existing)).isEqualTo(1.0);
        assertThat(fileBytes(existingLink)).isNaN();
    }

    private static double fileBytes(Path path) {
        var diagnostics = new ManagedLocalDbDiagnostics(path);
        var registry = new SimpleMeterRegistry();
        try {
            diagnostics.bindTo(registry);
            return registry.get("managed.local.db.file.bytes").gauge().value();
        } finally {
            Reference.reachabilityFence(diagnostics);
            registry.close();
        }
    }

    @Test
    void recordsFileH2WithoutTracingOrSqlLabels() {
        local().withPropertyValues("QWEN_MANAGED_AGENT_TELEMETRY_METRICS_EXPORT_ENABLED=true").run(context -> {
            var pool = context.getBean(DruidDataSource.class);
            OtlpConfig config = key -> "otlp.enabled".equals(key) ? "false" : null;
            var registry = new OtlpMeterRegistry(config, Clock.SYSTEM);
            try {
                context.getBean("managedDruidDataSourceMeterBinder", MeterBinder.class).bindTo(registry);
                var acquire = registry.get("managed.local.db.acquire").timer();
                var execute = registry.get("managed.local.db.execute").timer();
                var commit = registry.get("managed.local.db.commit").timer();
                var file = registry.get("managed.local.db.file.bytes").gauge();
                var held = new DruidPooledConnection[pool.getMaxActive()];
                try {
                    for (int i = 0; i < held.length; i++) {
                        held[i] = pool.getConnection();
                    }
                    double before = acquire.totalTime(TimeUnit.MILLISECONDS);
                    assertThatThrownBy(() -> pool.getConnection(25)).isInstanceOf(SQLException.class);
                    assertThat(acquire.count()).isEqualTo(held.length + 1);
                    assertThat(acquire.totalTime(TimeUnit.MILLISECONDS) - before).isGreaterThanOrEqualTo(15);
                } finally {
                    for (var heldConnection : held) {
                        if (heldConnection != null) {
                            heldConnection.close();
                        }
                    }
                }
                try (var connection = pool.getConnection(); var statement = connection.createStatement()) {
                    statement.execute("CREATE TABLE private_sample (id INT PRIMARY KEY)");
                    connection.setAutoCommit(false);
                    try (var insert = connection.prepareStatement("INSERT INTO private_sample VALUES (?)")) {
                        insert.setInt(1, 123456);
                        insert.executeUpdate();
                        connection.commit();
                        assertThatThrownBy(insert::executeUpdate).isInstanceOf(SQLException.class);
                        connection.rollback();
                        insert.setInt(1, 2);
                        insert.addBatch();
                        insert.setInt(1, 3);
                        insert.addBatch();
                        insert.executeBatch();
                        connection.rollback();
                    }
                    try (var rows = statement.executeQuery("SELECT COUNT(*) FROM private_sample")) {
                        assertThat(rows.next()).isTrue();
                        assertThat(rows.getInt(1)).isOne();
                    }
                    assertThat(execute.count()).isEqualTo(5);
                    assertThat(execute.totalTime(TimeUnit.NANOSECONDS)).isPositive();
                    assertThat(commit.count()).isOne();
                    assertThat(commit.totalTime(TimeUnit.NANOSECONDS)).isPositive();
                    assertThat(execute.takeSnapshot().percentileValues()).isEmpty();
                    assertThat(acquire.takeSnapshot().percentileValues()).isEmpty();
                    assertThat(commit.takeSnapshot().percentileValues()).singleElement().satisfies(value -> {
                        assertThat(value.percentile()).isEqualTo(0.95);
                        assertThat(value.value()).isPositive();
                    });
                    assertThat(file.value()).isPositive()
                            .isEqualTo((double) Files.size(canonicalDirectory().resolve("database/managed.mv.db")));
                    assertThat(registry.getMeters().stream().map(meter -> meter.getId())
                            .filter(id -> id.getName().startsWith("managed.local.db.")))
                            .hasSize(4).allSatisfy(id -> {
                                assertThat(id.getTags()).isEmpty();
                                assertThat(id.getDescription()).isNotBlank();
                            });
                }
            } finally {
                registry.close();
            }
        });
    }
}
