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
        String applied = ManagedSchema.latestAppliedVersion(connection);
        if (applied == null || !applied.matches("[0-9]+") || !latest.matches("[0-9]+")) {
            return false;
        }
        int order = ManagedSchema.compareVersionStrings(applied, latest);
        if (order > 0 && !ManagedSchema.newerMigrationsCompatible(connection, latest)) {
            err.println("Database schema version " + applied + " is newer than or unsupported by this server"
                    + " distribution (latest supported: " + latest + ")");
            err.println("QWEN_SCHEMA_BLOCKED:newer:" + applied + ":" + latest);
            return true;
        }
        if (order <= 0) {
            var validation = Flyway.configure()
                    .dataSource(new SingleConnectionDataSource(connection, true))
                    .locations(ManagedSchema.FLYWAY_LOCATION)
                    .loggers()
                    .load()
                    .validateWithResult();
            for (var migration : validation.invalidMigrations) {
                if (migration.errorDetails.errorCode == CoreErrorCode.CHECKSUM_MISMATCH
                        && migration.version != null && migration.version.matches("[0-9]+")) {
                    err.println("Migration checksum mismatch for migration version " + migration.version);
                    err.println("QWEN_SCHEMA_BLOCKED:checksum:" + applied + ":" + latest);
                    return true;
                }
            }
        }
        return false;
    }
}
