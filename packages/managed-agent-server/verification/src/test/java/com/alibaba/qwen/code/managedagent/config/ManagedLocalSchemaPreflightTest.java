package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.flywaydb.core.Flyway;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.ByteArrayOutputStream;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.util.HashMap;
import java.util.Map;
import java.util.Properties;
import java.util.UUID;

import static com.alibaba.qwen.code.managedagent.config.ManagedSchemaCompatibleMigrationTest.COMPATIBLE_NEXT;
import static com.alibaba.qwen.code.managedagent.config.ManagedSchemaCompatibleMigrationTest.FOLLOWING_VERSION;
import static com.alibaba.qwen.code.managedagent.config.ManagedSchemaCompatibleMigrationTest.NEXT_SQL;
import static com.alibaba.qwen.code.managedagent.config.ManagedSchemaCompatibleMigrationTest.NEXT_VERSION;
import static com.alibaba.qwen.code.managedagent.config.ManagedSchemaCompatibleMigrationTest.applyNewerWithFlywayOnly;
import static com.alibaba.qwen.code.managedagent.config.ManagedSchemaCompatibleMigrationTest.history;
import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mockStatic;

class ManagedLocalSchemaPreflightTest {
    private static final String LATEST = ManagedSchema.latestVersion();
    private final JdbcDataSource source = new JdbcDataSource();
    private final ByteArrayOutputStream output = new ByteArrayOutputStream();
    private final PrintStream err = new PrintStream(output, true, StandardCharsets.UTF_8);

    ManagedLocalSchemaPreflightTest() {
        source.setURL("jdbc:h2:mem:" + UUID.randomUUID() + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
    }

    @Test
    void leavesFreshAndUpgradableCatalogsUntouched() throws Exception {
        assertThat(inspect()).isFalse();
        assertThat(new JdbcTemplate(source).queryForObject(
                "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'public'", Integer.class)).isZero();
        Flyway.configure().locations(ManagedSchema.FLYWAY_LOCATION).dataSource(source).target("1").load().migrate();
        var before = history(source);
        assertThat(inspect()).isFalse();
        assertThat(history(source)).isEqualTo(before);
        assertThat(output.size()).isZero();
    }

    @Test
    void blocksChecksumMismatchBeforeApplyingPendingMigrations() throws Exception {
        Flyway.configure().locations(ManagedSchema.FLYWAY_LOCATION).dataSource(source).target("1").load().migrate();
        new JdbcTemplate(source).update("UPDATE flyway_schema_history SET checksum = 42 WHERE version = '1'");
        var before = history(source);
        assertThat(inspect()).isTrue();
        assertThat(history(source)).isEqualTo(before);
        assertThat(output.toString(StandardCharsets.UTF_8).lines()).containsExactly(
                "Migration checksum mismatch for migration version 1",
                "QWEN_SCHEMA_BLOCKED:checksum:1:" + LATEST);
    }

    @Test
    void detectsOnlyFlywayChecksumMismatchAtCurrentVersion() throws Exception {
        Flyway.configure().locations(ManagedSchema.FLYWAY_LOCATION).dataSource(source).load().migrate();
        assertThat(inspect()).isFalse();
        var jdbc = new JdbcTemplate(source);
        jdbc.update("UPDATE flyway_schema_history SET description = 'private' WHERE version = '1'");
        assertThat(inspect()).isFalse();
        jdbc.update("UPDATE flyway_schema_history SET checksum = 42 WHERE version = '1'");
        var before = history(source);
        assertThat(inspect()).isTrue();
        assertThat(history(source)).isEqualTo(before);
        assertThat(output.toString(StandardCharsets.UTF_8).lines()).containsExactly(
                "Migration checksum mismatch for migration version 1",
                "QWEN_SCHEMA_BLOCKED:checksum:" + LATEST + ":" + LATEST);
    }

    @Test
    void checksShippedChecksumsEvenWithCompatibleFutureHistory(@TempDir Path temp) throws Exception {
        applyNewerWithFlywayOnly(source, temp, Map.of(COMPATIBLE_NEXT, NEXT_SQL));
        assertThat(inspect()).isFalse();
        new JdbcTemplate(source).update("UPDATE flyway_schema_history SET checksum = 42 WHERE version = '1'");
        var before = history(source);
        assertThat(inspect()).isTrue();
        assertThat(history(source)).isEqualTo(before);
        assertThat(output.toString(StandardCharsets.UTF_8).lines()).containsExactly(
                "Migration checksum mismatch for migration version 1",
                "QWEN_SCHEMA_BLOCKED:checksum:" + NEXT_VERSION + ":" + LATEST);
    }

    @Test
    void blocksTheOnlyFutureMigrationWhenItFailed(@TempDir Path temp) throws Exception {
        applyNewerWithFlywayOnly(source, temp, Map.of(COMPATIBLE_NEXT, NEXT_SQL));
        new JdbcTemplate(source).update("UPDATE flyway_schema_history SET success = FALSE WHERE version = ?",
                String.valueOf(NEXT_VERSION));
        assertNewerBlocked(String.valueOf(NEXT_VERSION));
    }

    @Test
    void reportsNormalizedSegmentedFutureVersion(@TempDir Path temp) throws Exception {
        applyNewerWithFlywayOnly(source, temp, Map.of("V" + LATEST + "_1__add_turn_note.sql", NEXT_SQL));
        assertNewerBlocked(LATEST + ".1");
    }

    @Test
    void permitsOnlyFullyCompatibleFutureHistory(@TempDir Path temp) throws Exception {
        applyNewerWithFlywayOnly(source, temp, Map.of(COMPATIBLE_NEXT, NEXT_SQL,
                "V" + FOLLOWING_VERSION + "__compat_another.sql", "SELECT 1;"));
        assertThat(inspect()).isFalse();
        new JdbcTemplate(source).update("UPDATE flyway_schema_history SET description = 'private' WHERE version = ?",
                String.valueOf(FOLLOWING_VERSION));
        assertNewerBlocked(String.valueOf(FOLLOWING_VERSION));
    }

    private void assertNewerBlocked(String version) throws SQLException {
        var before = history(source);
        assertThat(inspect()).isTrue();
        assertThat(history(source)).isEqualTo(before);
        assertThat(output.toString(StandardCharsets.UTF_8).lines()).containsExactly(
                "Database schema version " + version + " is newer than or unsupported by this server"
                        + " distribution (latest supported: " + LATEST + ")",
                "QWEN_SCHEMA_BLOCKED:newer:" + version + ":" + LATEST);
    }

    @Test
    void onlyProbesOptedInLocalMysqlAndDefersConnectionErrorsSilently() throws Exception {
        var env = new HashMap<String, String>();
        String url = "jdbc:mysql://db/test?createDatabaseIfNotExist=true";
        env.put("SPRING_DATASOURCE_URL", url);
        env.put("SPRING_DATASOURCE_USERNAME", "user");
        env.put("SPRING_DATASOURCE_PASSWORD", "private");
        env.put("SPRING_PROFILES_ACTIVE", "managed-local");
        var properties = new Properties();
        properties.setProperty("user", "user");
        properties.setProperty("password", "private");
        properties.setProperty("createDatabaseIfNotExist", "false");
        properties.setProperty("connectTimeout", "5000");
        properties.setProperty("socketTimeout", "5000");
        var connectionFailure = new SQLException("private");
        try (var driver = mockStatic(DriverManager.class)) {
            assertThat(ManagedLocalSchemaPreflight.blocked(env, err)).isFalse();
            env.put("QWEN_MANAGED_LOCAL_SCHEMA_PREFLIGHT", "1");
            env.put("SPRING_PROFILES_ACTIVE", "other");
            assertThat(ManagedLocalSchemaPreflight.blocked(env, err)).isFalse();
            env.put("SPRING_PROFILES_ACTIVE", "managed-local");
            env.put("SPRING_DATASOURCE_URL", source.getURL());
            assertThat(ManagedLocalSchemaPreflight.blocked(env, err)).isFalse();
            driver.verifyNoInteractions();
            env.put("SPRING_DATASOURCE_URL", url);
            driver.when(() -> DriverManager.getConnection(url, properties)).thenThrow(connectionFailure);
            assertThat(ManagedLocalSchemaPreflight.blocked(env, err)).isFalse();
            driver.verify(() -> DriverManager.getConnection(url, properties));
            assertThat(output.size()).isZero();
        }
    }

    private boolean inspect() throws SQLException {
        try (var connection = source.getConnection()) {
            connection.setReadOnly(true);
            return ManagedLocalSchemaPreflight.inspect(connection, err);
        }
    }
}
