package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.flywaydb.core.Flyway;
import org.flywaydb.core.api.CoreErrorCode;
import org.springframework.jdbc.datasource.SingleConnectionDataSource;

import java.io.PrintStream;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.util.Map;
import java.util.Properties;

public final class ManagedLocalSchemaPreflight {
    private static final String TIMEOUT_MILLIS = "5000";
    private static final String VERSION = "[0-9]+(?:\\.[0-9]+)*";

    private ManagedLocalSchemaPreflight() {}

    public static boolean blocked(Map<String, String> env, PrintStream err) {
        String url = env.getOrDefault("SPRING_DATASOURCE_URL", "");
        if (!"1".equals(env.get("QWEN_MANAGED_LOCAL_SCHEMA_PREFLIGHT"))
                || !"managed-local".equals(env.get("SPRING_PROFILES_ACTIVE"))
                || !(url.startsWith("jdbc:mysql://") || url.startsWith("jdbc:mysql+srv://"))) {
            return false;
        }
        Properties properties = new Properties();
        properties.setProperty("user", env.getOrDefault("SPRING_DATASOURCE_USERNAME", ""));
        properties.setProperty("password", env.getOrDefault("SPRING_DATASOURCE_PASSWORD", ""));
        properties.setProperty("createDatabaseIfNotExist", "false");
        properties.setProperty("connectTimeout", TIMEOUT_MILLIS);
        properties.setProperty("socketTimeout", TIMEOUT_MILLIS);
        try (Connection connection = DriverManager.getConnection(url, properties)) {
            connection.setReadOnly(true);
            return inspect(connection, err);
        } catch (SQLException | RuntimeException ignored) {
            // Missing history, connection and discovery errors belong to the normal startup checks.
            return false;
        }
    }

    static boolean inspect(Connection connection, PrintStream err) throws SQLException {
        String latest = ManagedSchema.latestVersion();
        var history = ManagedSchema.migrationHistory(connection, latest);
        String incompatible = history.incompatibleFutureVersion();
        if (incompatible != null && incompatible.matches(VERSION)) {
            err.println("Database schema version " + incompatible + " is newer than or unsupported by this server"
                    + " distribution (latest supported: " + latest + ")");
            err.println("QWEN_SCHEMA_BLOCKED:newer:" + incompatible + ":" + latest);
            return true;
        }
        String applied = history.latestAppliedVersion();
        if (applied == null || !applied.matches(VERSION)) {
            return false;
        }
        var validation = Flyway.configure()
                .dataSource(new SingleConnectionDataSource(connection, true))
                .locations(ManagedSchema.FLYWAY_LOCATION)
                .loggers()
                .load()
                .validateWithResult();
        for (var migration : validation.invalidMigrations) {
            if (migration.errorDetails.errorCode == CoreErrorCode.CHECKSUM_MISMATCH
                    && migration.version != null && migration.version.matches(VERSION)) {
                err.println("Migration checksum mismatch for migration version " + migration.version);
                err.println("QWEN_SCHEMA_BLOCKED:checksum:" + applied + ":" + latest);
                return true;
            }
        }
        return false;
    }
}
