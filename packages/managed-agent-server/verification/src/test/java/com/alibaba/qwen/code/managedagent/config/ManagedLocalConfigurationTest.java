package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.druid.pool.DruidDataSource;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.mysql.cj.conf.ConnectionUrl;
import com.mysql.cj.conf.HostInfo;
import org.apache.commons.codec.digest.DigestUtils;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.autoconfigure.AutoConfigurations;
import org.springframework.boot.autoconfigure.flyway.FlywayAutoConfiguration;
import org.springframework.boot.autoconfigure.jdbc.DataSourceAutoConfiguration;
import org.springframework.boot.autoconfigure.jdbc.DataSourceProperties;
import org.springframework.boot.autoconfigure.web.ServerProperties;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.test.context.ConfigDataApplicationContextInitializer;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.Import;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.mock.env.MockEnvironment;

import java.net.InetAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.sql.Connection;
import java.sql.DriverManager;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.TimeUnit;
import java.util.stream.Collectors;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.junit.jupiter.api.Assertions.fail;

@EnabledOnOs({OS.LINUX, OS.MAC})
class ManagedLocalConfigurationTest {
    @TempDir
    Path temporary;

    @Test
    void bindsTheLocalProfileAndInitializesItsFileDatabase() throws Exception {
        Path directory = temporary.toRealPath();
        String workspaceId = DigestUtils.sha256Hex(directory.resolve("legacy").toString()).substring(0, 16);
        new ApplicationContextRunner()
                .withInitializer(new ConfigDataApplicationContextInitializer())
                .withConfiguration(AutoConfigurations.of(DataSourceAutoConfiguration.class, FlywayAutoConfiguration.class))
                .withUserConfiguration(ProfileConfiguration.class)
                .withPropertyValues("spring.profiles.active=managed-local",
                        "QWEN_MANAGED_AGENT_LOCAL_DATA_DIRECTORY=" + directory,
                        "QWEN_MANAGED_AGENT_WORKSPACE_ID=" + workspaceId)
                .run(context -> {
                    assertThat(context).hasNotFailed().hasSingleBean(DruidDataSource.class);
                    assertThat(context.getBean(DruidDataSource.class).getUrl())
                            .isEqualTo(ManagedLocalConfiguration.jdbcUrl(directory));
                    assertThat(context.getBean(DruidDataSource.class).getUsername())
                            .isEqualTo(ManagedLocalConfiguration.H2_USERNAME);
                    assertThat(context.getBean(DruidDataSource.class).getPassword()).isEmpty();
                    assertThat(ManagedSchema.schemaVersion(context.getBean(DruidDataSource.class))).isEqualTo(7);
                    var managed = context.getBean(ManagedAgentProperties.class);
                    assertThat(managed.getRuntimeBroker().getWorkspaceId()).isEqualTo(workspaceId);
                    assertThat(managed.getSessionStore().getWorkspaceId()).isEqualTo(workspaceId);
                    assertThat(managed.getHarness().getApprovalMode()).isEqualTo("default");
                    assertThat(context.getEnvironment().getProperty("spring.h2.console.enabled")).isEqualTo("false");
                    assertThat(context.getEnvironment().getProperty("management.endpoint.health.probes.enabled"))
                            .isEqualTo("true");
                    assertThat(context.getEnvironment()
                            .getProperty("management.endpoint.health.group.readiness.show-details"))
                            .isEqualTo("always");
                });
    }

    @Test
    void bindsApprovalModeFromEnvironmentWithinHostedShellLimits() throws Exception {
        Path directory = temporary.toRealPath();
        String workspaceId = DigestUtils.sha256Hex(directory.resolve("legacy").toString()).substring(0, 16);
        ApplicationContextRunner base = new ApplicationContextRunner()
                .withInitializer(new ConfigDataApplicationContextInitializer())
                .withConfiguration(AutoConfigurations.of(DataSourceAutoConfiguration.class, FlywayAutoConfiguration.class))
                .withUserConfiguration(ProfileConfiguration.class)
                .withPropertyValues("spring.profiles.active=managed-local",
                        "QWEN_MANAGED_AGENT_LOCAL_DATA_DIRECTORY=" + directory,
                        "QWEN_MANAGED_AGENT_WORKSPACE_ID=" + workspaceId);
        base.withPropertyValues("QWEN_MANAGED_AGENT_APPROVAL_MODE=auto-edit")
                .run(context -> {
                    assertThat(context).hasNotFailed();
                    var managed = context.getBean(ManagedAgentProperties.class);
                    assertThat(managed.getHarness().getApprovalMode()).isEqualTo("auto-edit");
                    managed.validateWorkspaceFiles();
                });
        base.withPropertyValues("QWEN_MANAGED_AGENT_APPROVAL_MODE=yolo")
                .run(context -> {
                    assertThat(context).hasFailed();
                    assertThat(context.getStartupFailure())
                            .hasRootCauseInstanceOf(IllegalStateException.class)
                            .hasRootCauseMessage("Hosted Workspace Shell requires Workspace files"
                                    + " and default or auto-edit approval mode");
                });
        base.withPropertyValues(
                "QWEN_MANAGED_AGENT_RUNTIME_BROKER_SSH_ENABLED=true",
                "QWEN_MANAGED_AGENT_RUNTIME_BROKER_SSH_DYNAMIC_NODES_ENABLED=true")
                .run(context -> {
                    assertThat(context).hasNotFailed();
                    var managed = context.getBean(ManagedAgentProperties.class);
                    assertThat(managed.getRuntimeBroker().getSsh().isEnabled()).isTrue();
                    assertThat(managed.getRuntimeBroker().getSsh().isDynamicNodesEnabled()).isTrue();
                    assertThat(managed.getRuntimeBroker().getSsh().getNodes()).isEmpty();
                    managed.validateWorkspaceFiles();
                });
        base.withPropertyValues("QWEN_MANAGED_AGENT_RUNTIME_BROKER_SSH_ENABLED=true")
                .run(context -> assertThat(context).hasFailed());
    }

    @Test
    void preservesCommittedStateAndRollsBackAnUncommittedTransactionAcrossReopen() throws Exception {
        Path directory = temporary.toRealPath();
        try (var source = source(directory)) {
            migrate(source);
            try (Connection connection = source.getConnection()) {
                insert(connection, "committed");
                connection.setAutoCommit(false);
                insert(connection, "uncommitted");
            }
        }
        try (var source = source(directory)) {
            migrate(source);
            assertSessions(source, "committed");
            ManagedSchema.validate(source);
        }
        for (String name : new String[] {"database", "runtime", "workspaces", "legacy"}) {
            assertThat(Files.getPosixFilePermissions(directory.resolve(name)))
                    .isEqualTo(PosixFilePermissions.fromString("rwx------"));
        }
    }

    @Test
    @Timeout(60)
    void locksOutAnotherJvmAndRecoversCommittedStateAfterTheOwnerIsKilled() throws Exception {
        Path directory = temporary.toRealPath();
        Path log = directory.resolve("database-process.log");
        Process child = new ProcessBuilder(Path.of(System.getProperty("java.home"), "bin", "java").toString(),
                "-cp", System.getProperty("java.class.path"), DatabaseProcess.class.getName(), directory.toString())
                .redirectErrorStream(true).redirectOutput(log.toFile()).start();
        try {
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(30);
            while (!Files.readString(log).contains("LOCAL_DATABASE_READY")) {
                if (!child.isAlive() || System.nanoTime() >= deadline) {
                    fail("Database process did not become ready: " + Files.readString(log));
                }
                Thread.sleep(50);
            }
            assertThatThrownBy(() -> {
                try (var ignored = DriverManager.getConnection(ManagedLocalConfiguration.jdbcUrl(directory), "qwen", "")) {
                    fail("A second process opened the private database");
                }
            }).hasMessageContaining("Database may be already in use");
            child.destroyForcibly();
            assertThat(child.waitFor(10, TimeUnit.SECONDS)).isTrue();
            try (var source = source(directory)) {
                migrate(source);
                assertSessions(source, "committed");
                ManagedSchema.validate(source);
            }
        } finally {
            child.destroyForcibly();
            child.waitFor(10, TimeUnit.SECONDS);
        }
    }

    @Test
    void refusesAForeignFileDatabaseWithoutChangingItsData() throws Exception {
        Path directory = temporary.toRealPath();
        try (var source = source(directory)) {
            var jdbc = new JdbcTemplate(source);
            jdbc.execute("CREATE TABLE foreign_data (payload VARCHAR(32))");
            jdbc.update("INSERT INTO foreign_data VALUES ('preserve-me')");
            assertThatThrownBy(() -> migrate(source)).isInstanceOf(IllegalStateException.class);
            assertThat(jdbc.queryForObject("SELECT payload FROM foreign_data", String.class)).isEqualTo("preserve-me");
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = 'public'",
                    Integer.class)).isEqualTo(1);
        }
    }

    @Test
    void refusesAChangedDatabaseUrlAndExposedListenersBeforeDatabaseCreation() throws Exception {
        Path directory = temporary.toRealPath();
        var source = properties(directory);
        source.setUrl(source.getUrl() + ";AUTO_SERVER=TRUE");
        assertThatThrownBy(() -> configure(directory, source, server(), managed(directory)))
                .hasMessageContaining("private file H2");
        var server = server();
        server.setAddress(InetAddress.getByName("0.0.0.0"));
        assertThatThrownBy(() -> configure(directory, properties(directory), server, managed(directory)))
                .hasMessageContaining("loopback");
        assertThat(Files.exists(directory.resolve("database"))).isFalse();
    }

    @Test
    void refusesPublicPermissionsAndSymlinkedPrivateState() throws Exception {
        Path directory = temporary.toRealPath();
        Files.setPosixFilePermissions(directory, PosixFilePermissions.fromString("rwxr-xr-x"));
        assertThatThrownBy(() -> source(directory)).hasMessageContaining("owner-only");
        Files.setPosixFilePermissions(directory, PosixFilePermissions.fromString("rwx------"));
        Files.createSymbolicLink(directory.resolve("database"), directory.resolve("other"));
        assertThatThrownBy(() -> source(directory)).isInstanceOf(Exception.class);
    }

    @Test
    void localProfileRefusesAMySqlUrlWithoutAnExplicitUsername() throws Exception {
        Path directory = temporary.toRealPath();
        String workspaceId = DigestUtils.sha256Hex(directory.resolve("legacy").toString()).substring(0, 16);
        new ApplicationContextRunner()
                .withInitializer(new ConfigDataApplicationContextInitializer())
                .withConfiguration(AutoConfigurations.of(DataSourceAutoConfiguration.class, FlywayAutoConfiguration.class))
                .withUserConfiguration(ProfileConfiguration.class)
                .withPropertyValues("spring.profiles.active=managed-local",
                        "QWEN_MANAGED_AGENT_LOCAL_DATA_DIRECTORY=" + directory,
                        "QWEN_MANAGED_AGENT_WORKSPACE_ID=" + workspaceId,
                        "spring.datasource.url=jdbc:mysql://127.0.0.1:3306/qwen_managed_agent")
                .run(context -> {
                    assertThat(context).hasFailed();
                    assertThat(context.getStartupFailure())
                            .hasRootCauseInstanceOf(IllegalStateException.class)
                            .hasRootCauseMessage("Managed local MySQL database requires a non-blank username");
                });
        assertThat(Files.exists(directory.resolve("database"))).isFalse();
    }

    @Test
    void refusesUnresolvedSpringPlaceholdersBeforeBindingTheMySqlUrl() throws Exception {
        Path directory = temporary.toRealPath();
        String workspaceId = DigestUtils.sha256Hex(directory.resolve("legacy").toString()).substring(0, 16);
        new ApplicationContextRunner()
                .withInitializer(new ConfigDataApplicationContextInitializer())
                .withConfiguration(AutoConfigurations.of(DataSourceAutoConfiguration.class, FlywayAutoConfiguration.class))
                .withUserConfiguration(ProfileConfiguration.class)
                .withPropertyValues("spring.profiles.active=managed-local",
                        "QWEN_MANAGED_AGENT_LOCAL_DATA_DIRECTORY=" + directory,
                        "QWEN_MANAGED_AGENT_WORKSPACE_ID=" + workspaceId,
                        "spring.datasource.username=qwen_user",
                        "spring.datasource.password=secret",
                        "spring.datasource.url=jdbc:mysql://127.0.0.1:3306/${DB_CATALOG}",
                        "DB_CATALOG=alpha")
                .run(context -> {
                    assertThat(context).hasFailed();
                    assertThat(context.getStartupFailure())
                            .hasRootCauseInstanceOf(IllegalStateException.class)
                            .hasRootCauseMessage(
                                    "Managed local MySQL URL cannot contain unresolved Spring placeholders");
                });
        assertThat(Files.exists(directory.resolve("database"))).isFalse();
    }

    @Test
    void refusesEveryDeniedConnectorParameterSharedWithTheLauncher() throws Exception {
        Path directory = temporary.toRealPath();
        Set<String> shared;
        try (var stream = ManagedLocalConfigurationTest.class
                .getResourceAsStream("/managed-local/mysql-disallowed-query-params.txt")) {
            assertThat(stream).isNotNull();
            byte[] fixtureBytes = stream.readAllBytes();
            // Pin the fixture bytes so deleting a key from the fixture and both
            // validator copies together cannot silently shrink the denylist.
            assertThat(DigestUtils.sha256Hex(fixtureBytes))
                    .isEqualTo("dd480101b856fc6590ba8af26d8d40fe6d7248b9fb1a52c2d0edea068196e7c6");
            shared = new String(fixtureBytes, StandardCharsets.UTF_8).lines()
                    .map(String::trim).filter(line -> !line.isEmpty())
                    .collect(Collectors.toSet());
        }
        assertThat(ManagedLocalConfiguration.DISALLOWED_MYSQL_QUERY_PARAMS).isEqualTo(shared);
        for (String parameter : shared) {
            for (String spelling : new String[] {parameter, parameter.toUpperCase(Locale.ROOT)}) {
                var dsProps = new DataSourceProperties();
                dsProps.setUrl("jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?useSSL=false&" + spelling + "=x");
                dsProps.setUsername("qwen_user");
                assertThatThrownBy(() -> configure(directory, dsProps, server(), managed(directory)))
                        .as("denied parameter: %s", spelling)
                        .isInstanceOf(IllegalStateException.class)
                        .hasMessageContaining("disallows query parameter");
            }
        }
    }

    @Test
    void acceptedMySqlUrlsResolveToTheSameTargetConnectorJOpens() throws Exception {
        Path directory = temporary.toRealPath();
        String[][] cases = {
                {"jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?useSSL=false", "127.0.0.1", "3306", "qwen_managed_agent"},
                {"jdbc:mysql://db.example.internal:3306/qwen_managed_agent", "db.example.internal", "3306", "qwen_managed_agent"},
                {"jdbc:mysql://127.0.0.1:3306/qwen%2Bagent", "127.0.0.1", "3306", "qwen+agent"},
                {"jdbc:mysql://[::1]:3306/qwen_local", "[::1]", "3306", "qwen_local"},
                {"jdbc:mysql://a.example.internal:3306,b.example.internal:3307/qwen_multi", "a.example.internal", "3306", "qwen_multi"}
        };
        for (String[] testCase : cases) {
            var dsProps = new DataSourceProperties();
            dsProps.setUrl(testCase[0]);
            dsProps.setUsername("qwen_user");
            dsProps.setPassword("");
            try (DruidDataSource mysql = configure(directory, dsProps, server(), managed(directory))) {
                ConnectionUrl parsed = ConnectionUrl.getConnectionUrlInstance(
                        mysql.getUrl(), mysql.getConnectProperties());
                HostInfo host = parsed.getMainHost();
                assertThat(host.getHost()).as("host for %s", testCase[0]).isEqualTo(testCase[1]);
                assertThat(host.getPort()).as("port for %s", testCase[0])
                        .isEqualTo(Integer.parseInt(testCase[2]));
                assertThat(host.getDatabase()).as("catalog for %s", testCase[0]).isEqualTo(testCase[3]);
            }
        }
    }

    @Test
    void configuresValidatedMySqlPoolWithDefaultsAndSkipsLocalH2Directory() throws Exception {
        Path directory = temporary.toRealPath();
        for (String url : new String[] {
                "jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?useSSL=false",
                "jdbc:mysql://db.example.internal:3306/qwen_managed_agent",
                "jdbc:mysql+srv://mysql.example.internal/qwen_managed_agent"
        }) {
            var dsProps = new DataSourceProperties();
            dsProps.setUrl(url);
            dsProps.setUsername("qwen_user");
            dsProps.setPassword("");
            try (DruidDataSource mysql = configure(directory, dsProps, server(), managed(directory))) {
                assertThat(mysql.getDriverClassName()).isEqualTo(ManagedLocalConfiguration.MYSQL_DRIVER);
                assertThat(mysql.getUrl()).isEqualTo(url);
                assertThat(mysql.getUsername()).isEqualTo("qwen_user");
                assertThat(mysql.getPassword()).isEmpty();
                assertThat(mysql.isTestWhileIdle()).isTrue();
                assertThat(mysql.getValidationQueryTimeout()).isEqualTo(3);
                assertThat(mysql.getConnectionInitSqls()).containsExactly(
                        "SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'STRICT_TRANS_TABLES')",
                        "SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED");
                assertThat(mysql.getConnectTimeout()).isEqualTo(5_000);
                assertThat(mysql.getSocketTimeout()).isEqualTo(30_000);
                assertThat(mysql.getConnectProperties().getProperty("cachePrepStmts")).isEqualTo("true");
                assertThat(mysql.getConnectProperties().getProperty("prepStmtCacheSize")).isEqualTo("512");
                assertThat(mysql.getConnectProperties().getProperty("prepStmtCacheSqlLimit")).isEqualTo("8192");
            }
        }
        assertThat(Files.exists(directory.resolve("database"))).isFalse();
        for (String name : new String[] {"runtime", "workspaces", "legacy"}) {
            assertThat(Files.getPosixFilePermissions(directory.resolve(name)))
                    .isEqualTo(PosixFilePermissions.fromString("rwx------"));
        }
    }

    @Test
    void refusesUnsafeOrMalformedMySqlConfigurationsFailClosed() throws Exception {
        Path directory = temporary.toRealPath();
        for (String badUrl : new String[] {
                "jdbc:postgresql://127.0.0.1:5432/qwen_managed_agent",
                "jdbc:mysql://user:secret@127.0.0.1:3306/qwen_managed_agent",
                "jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?password=secret",
                "jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?%70assword=secret",
                "jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?user=root",
                "jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?autoDeserialize=true",
                "jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?%61utoDeserialize=true",
                "jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?queryInterceptors=com.example.Evil",
                "jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?allowLoadLocalInfile=true",
                "jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?socketFactory=com.example.Evil",
                "jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?propertiesTransform=com.example.Evil",
                "jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?loadBalanceExceptionChecker=com.example.Evil",
                "jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?dbname=other",
                "jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?%64bname=other",
                "jdbc:mysql://127.0.0.1/qwen_managed_agent?port=3307",
                "jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?dnsSrv=true",
                "jdbc:mysql://127.0.0.1:3306/${DB_CATALOG}",
                "jdbc:mysql://127.0.0.1:3306/alpha+beta",
                "jdbc:mysql://127.0.0.1:3306/qwen%2Fother",
                "jdbc:mysql://127.0.0.1:3306/qwen%00null",
                "jdbc:mysql://127.0.0.1:3306/qwen%0Anewline",
                "jdbc:mysql://address=(host=127.0.0.1)(autoDeserialize=true)/qwen_managed_agent",
                "jdbc:mysql://127.0.0.1:3306",
                "jdbc:mysql://127.0.0.1:3306/",
                "jdbc:mysql://127.0.0.1:3306/mysql",
                "jdbc:mysql://127.0.0.1:3306/information_schema",
                "jdbc:mysql://127.0.0.1:3306/performance_schema",
                "jdbc:mysql://127.0.0.1:3306/sys",
                "jdbc:mysql://127.0.0.1:0/qwen_managed_agent",
                "jdbc:mysql://127.0.0.1:70000/qwen_managed_agent",
                "jdbc:mysql+srv://mysql.example.internal:3306/qwen_managed_agent",
                "jdbc:mysql://127.0.0.1:3306/qwen_managed_agent#fragment",
                "jdbc:mysql://127.0.0.1:3306/qwen managed",
                "jdbc:mysql://127.0.0.1:3306/qwen%FFbad",
                "jdbc:mysql://127.0.0.1:3306/qwen%C0%AFslash",
                "jdbc:mysql://127.0.0.1:3306/qwen%ED%A0%80surrogate",
                "jdbc:mysql://127.0.0.1:3306/qwen%C3%28",
                "jdbc:mysql://127.0.0.1:3306/qwen%E2%82",
                "jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?%FF=x",
                "jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?%ED%A0%80=x",
                "jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?%C0%AF=x"
        }) {
            var dsProps = new DataSourceProperties();
            dsProps.setUrl(badUrl);
            dsProps.setUsername("qwen_user");
            dsProps.setPassword("secret");
            assertThatThrownBy(() -> configure(directory, dsProps, server(), managed(directory)))
                    .as("bad URL: %s", badUrl)
                    .isInstanceOf(IllegalStateException.class);
        }

        var blankUser = new DataSourceProperties();
        blankUser.setUrl("jdbc:mysql://127.0.0.1:3306/qwen_managed_agent");
        blankUser.setUsername("   ");
        blankUser.setPassword("secret");
        assertThatThrownBy(() -> configure(directory, blankUser, server(), managed(directory)))
                .hasMessageContaining("non-blank username");

        var wrongDriverForMySql = new DataSourceProperties();
        wrongDriverForMySql.setUrl("jdbc:mysql://127.0.0.1:3306/qwen_managed_agent");
        wrongDriverForMySql.setDriverClassName(ManagedLocalConfiguration.H2_DRIVER);
        wrongDriverForMySql.setUsername("qwen_user");
        assertThatThrownBy(() -> configure(directory, wrongDriverForMySql, server(), managed(directory)))
                .hasMessageContaining(ManagedLocalConfiguration.MYSQL_DRIVER);

        var wrongDriverForH2 = properties(directory);
        wrongDriverForH2.setDriverClassName(ManagedLocalConfiguration.MYSQL_DRIVER);
        assertThatThrownBy(() -> configure(directory, wrongDriverForH2, server(), managed(directory)))
                .hasMessageContaining(ManagedLocalConfiguration.H2_DRIVER);

        var validMySql = new DataSourceProperties();
        validMySql.setUrl("jdbc:mysql://127.0.0.1:3306/qwen_managed_agent");
        validMySql.setUsername("qwen_user");
        var exposedServer = server();
        exposedServer.setAddress(InetAddress.getByName("0.0.0.0"));
        assertThatThrownBy(() -> configure(directory, validMySql, exposedServer, managed(directory)))
                .hasMessageContaining("loopback");
    }

    @Test
    void refusesCloudEventTransportObjectStorageAndResourceGc() throws Exception {
        Path directory = temporary.toRealPath();
        var withEventTransport = managed(directory);
        withEventTransport.getEventTransport().setEnabled(true);
        assertThatThrownBy(() -> configure(directory, properties(directory), server(), withEventTransport))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("RocketMQ event transport");

        var withObjectStorage = managed(directory);
        withObjectStorage.getObjectStorage().setEnabled(true);
        assertThatThrownBy(() -> configure(directory, properties(directory), server(), withObjectStorage))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("OSS object storage");

        var withResourceGc = managed(directory);
        withResourceGc.getSessionResourceGc().setEnabled(true);
        assertThatThrownBy(() -> configure(directory, properties(directory), server(), withResourceGc))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("session resource GC");

        assertThat(Files.exists(directory.resolve("database"))).isFalse();
    }

    private static DruidDataSource source(Path directory) throws Exception {
        return configure(directory, properties(directory), server(), managed(directory));
    }

    private static DruidDataSource configure(Path directory, DataSourceProperties source,
            ServerProperties server, ManagedAgentProperties managed) throws Exception {
        return new ManagedLocalConfiguration().managedLocalDataSource(source, server, managed,
                new MockEnvironment().withProperty("QWEN_MANAGED_AGENT_LOCAL_DATA_DIRECTORY", directory.toString()));
    }

    private static DataSourceProperties properties(Path directory) {
        var source = new DataSourceProperties();
        source.setUrl(ManagedLocalConfiguration.jdbcUrl(directory));
        source.setUsername("qwen");
        source.setPassword("");
        return source;
    }

    private static ServerProperties server() throws Exception {
        var server = new ServerProperties();
        server.setAddress(InetAddress.getByName("127.0.0.1"));
        return server;
    }

    private static ManagedAgentProperties managed(Path directory) {
        var properties = new ManagedAgentProperties();
        properties.getAuth().setMode("signed");
        properties.getSessionStore().setBaseUrl("http://127.0.0.1:8080");
        var broker = properties.getRuntimeBroker();
        broker.setVerifiedWorkspaceRecoveryEnabled(true);
        broker.setStateDirectory(directory.resolve("runtime").toString());
        broker.setWorkspaceCwd(directory.resolve("legacy").toString());
        broker.setWorkspaceCreationRoot(directory.resolve("workspaces").toString());
        return properties;
    }

    private static void migrate(DruidDataSource source) {
        new ManagedSchemaConfiguration().freshManagedSchema(source).migrate(
                Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION).load());
    }

    private static void insert(Connection connection, String session) throws Exception {
        try (var statement = connection.prepareStatement("INSERT INTO ma_session"
                + " (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified)"
                + " VALUES ('local', ?, 'qwen-code', 'ACTIVE', 1, 1)")) {
            statement.setString(1, session);
            statement.executeUpdate();
        }
    }

    private static void assertSessions(DruidDataSource source, String session) {
        assertThat(new JdbcTemplate(source).queryForList("SELECT session_id FROM ma_session", String.class))
                .containsExactly(session);
    }

    @TestConfiguration(proxyBeanMethods = false)
    @EnableConfigurationProperties({ServerProperties.class, ManagedAgentProperties.class})
    @Import({ManagedLocalConfiguration.class, ManagedSchemaConfiguration.class})
    static class ProfileConfiguration {
    }

    public static final class DatabaseProcess {
        private DatabaseProcess() {
        }

        public static void main(String[] args) throws Exception {
            try (var source = source(Path.of(args[0]))) {
                migrate(source);
                try (var connection = source.getConnection()) {
                    insert(connection, "committed");
                    connection.setAutoCommit(false);
                    insert(connection, "uncommitted");
                    System.out.println("LOCAL_DATABASE_READY");
                    System.out.flush();
                    Thread.currentThread().join();
                }
            }
        }
    }
}
