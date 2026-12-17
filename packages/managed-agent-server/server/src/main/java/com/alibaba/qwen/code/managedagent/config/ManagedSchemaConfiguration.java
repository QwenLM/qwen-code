package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;
import org.flywaydb.core.Flyway;
import org.flywaydb.core.api.MigrationInfo;
import org.flywaydb.core.api.MigrationInfoService;
import org.flywaydb.core.api.MigrationState;
import org.flywaydb.core.api.output.ValidateResult;
import org.springframework.boot.autoconfigure.flyway.FlywayMigrationStrategy;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;

import javax.sql.DataSource;

import java.sql.Connection;
import java.sql.SQLException;
import java.util.List;
import java.util.Set;
import java.util.stream.Collectors;

@Configuration
public class ManagedSchemaConfiguration {
    @Bean
    JdbcTemplate managedJdbcTemplate(DataSource source) {
        return new ManagedSchemaJdbcTemplate(source);
    }

    @Bean
    public FlywayMigrationStrategy freshManagedSchema(DataSource source) {
        return freshManagedSchema(source, ManagedSchema.migrations());
    }

    FlywayMigrationStrategy freshManagedSchema(
            DataSource source, List<ManagedSchema.MigrationScript> scripts) {
        return migrationStrategy(source, scripts, ManagedSchema.canonicalTargetTables(scripts));
    }

    public FlywayMigrationStrategy migrationStrategy(
            DataSource source,
            List<ManagedSchema.MigrationScript> scripts,
            Set<String> expectedTables) {
        String latestVersion = ManagedSchema.latestVersion(scripts);
        Set<String> knownVersions =
                scripts.stream()
                        .map(ManagedSchema.MigrationScript::normalizedVersion)
                        .collect(Collectors.toSet());
        return flyway -> {
            boolean populated;
            boolean history;
            try (Connection connection = source.getConnection()) {
                ManagedSchema.requireApplicationCatalog(connection);
                populated = false;
                try (var tables =
                        connection
                                .getMetaData()
                                .getTables(
                                        connection.getCatalog(),
                                        connection.getSchema(),
                                        null,
                                        new String[] {"TABLE", "VIEW"})) {
                    history = false;
                    while (tables.next()) {
                        if ("flyway_schema_history"
                                .equalsIgnoreCase(tables.getString("TABLE_NAME"))) {
                            if ("VIEW".equalsIgnoreCase(tables.getString("TABLE_TYPE"))) {
                                throw new SQLException("Managed schema history cannot be a view");
                            }
                            history = true;
                        } else {
                            populated = true;
                        }
                    }
                }
            } catch (SQLException error) {
                throw new IllegalStateException("Managed schema admission failed", error);
            }
            if (!populated && history) {
                throw new IllegalStateException(
                        "A history-only catalog is not a fresh Managed database");
            }
            // Broker may have initialized the same canonical schema first without Flyway history.
            if (populated && !history) {
                ManagedSchema.validate(source, scripts, expectedTables);
                Flyway.configure()
                        .configuration(flyway.getConfiguration())
                        .baselineVersion(latestVersion)
                        .load()
                        .baseline();
            } else if (populated) {
                validatePreMigrationCatalog(source, expectedTables, knownVersions, latestVersion);
                MigrationInfoService info = flyway.info();
                if (info != null) {
                    String maxApplied = requireSupportedAppliedVersions(info.applied(), knownVersions, latestVersion);
                    MigrationInfo[] pending = info.pending();
                    if (pending != null && pending.length > 0) {
                        ValidateResult validation =
                                Flyway.configure()
                                        .configuration(flyway.getConfiguration())
                                        .ignoreMigrationPatterns("*:pending")
                                        .load()
                                        .validateWithResult();
                        if (!validation.validationSuccessful) {
                            throw new IllegalStateException(
                                    "Flyway migration validation failed before incremental upgrade: "
                                            + validation.getAllErrorMessages());
                        }
                        if (maxApplied != null) {
                            List<ManagedSchema.MigrationScript> appliedPrefix =
                                    scripts.stream()
                                            .filter(
                                                    script ->
                                                            ManagedSchema.compareVersionStrings(
                                                                            script.normalizedVersion(),
                                                                            maxApplied)
                                                                    <= 0)
                                            .toList();
                            if (!appliedPrefix.isEmpty()) {
                                ManagedSchema.validate(
                                        source,
                                        appliedPrefix,
                                        ManagedSchema.targetTables(appliedPrefix));
                            }
                        }
                    }
                }
            }
            flyway.migrate();
            ManagedSchema.validate(source, scripts, expectedTables);
            if (expectedTables.contains("ma_storage")
                    && ManagedSchema.compareVersionStrings(latestVersion, "3") >= 0) {
                backfillExternalStorageAliasPathHashes(source);
            }
        };
    }

    private static void backfillExternalStorageAliasPathHashes(DataSource source) {
        JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(source);
        long lastId = 0L;
        final int batchSize = 200;
        while (true) {
            List<java.util.Map<String, Object>> rows = jdbc.queryForList(
                    "SELECT id, tenant_id, storage_id, registration_json FROM ma_storage"
                            + " WHERE id > ? AND storage_kind = 'EXTERNAL' AND alias_path_hash IS NULL"
                            + " ORDER BY id ASC LIMIT ?",
                    lastId, batchSize);
            if (rows.isEmpty()) {
                return;
            }
            for (java.util.Map<String, Object> row : rows) {
                lastId = ((Number) row.get("id")).longValue();
                Object tenantId = row.get("tenant_id");
                Object storageId = row.get("storage_id");
                String encoded = (String) row.get("registration_json");
                if (encoded == null) {
                    throw new IllegalStateException("Cannot backfill alias_path_hash for EXTERNAL storage without"
                            + " registration_json: tenant=" + tenantId + " storage=" + storageId);
                }
                ExternalStorageRegistry.RegisteredExternalStorage registration;
                try {
                    registration = ExternalStorageRegistry.decodeRegistration(encoded);
                } catch (RuntimeException unreadable) {
                    throw new IllegalStateException("Cannot backfill alias_path_hash for malformed EXTERNAL storage"
                            + " registration_json: tenant=" + tenantId + " storage=" + storageId, unreadable);
                }
                String aliasPathHash = ManagedSchemaKeys.key("external-storage-alias-path/1", registration.aliasPath());
                jdbc.update(
                        "UPDATE ma_storage SET alias_path_hash = ?"
                                + " WHERE id = ? AND alias_path_hash IS NULL",
                        aliasPathHash, lastId);
            }
            if (rows.size() < batchSize) {
                return;
            }
        }
    }

    private static void validatePreMigrationCatalog(
            DataSource source,
            Set<String> allowedTables,
            Set<String> knownVersions,
            String latestVersion) {
        try (Connection connection = source.getConnection()) {
            ManagedSchema.validatePreMigrationCatalog(
                    connection, allowedTables, knownVersions, latestVersion);
        } catch (SQLException error) {
            throw new IllegalStateException("Managed schema validation failed", error);
        }
    }

    private static String requireSupportedAppliedVersions(
            MigrationInfo[] applied, Set<String> knownVersions, String latestVersion) {
        if (applied == null) {
            return null;
        }
        String maxApplied = null;
        for (MigrationInfo item : applied) {
            if (item.getVersion() == null) {
                continue;
            }
            String version = ManagedSchema.normalizeVersion(item.getVersion().getVersion());
            if (item.getState() == MigrationState.FUTURE_SUCCESS
                    || item.getState() == MigrationState.MISSING_SUCCESS
                    || !knownVersions.contains(version)) {
                throw new IllegalStateException(
                        "Database schema version "
                                + version
                                + " is newer than or unsupported by this server distribution"
                                + " (latest supported: "
                                + latestVersion
                                + ")");
            }
            if (maxApplied == null || ManagedSchema.compareVersionStrings(version, maxApplied) > 0) {
                maxApplied = version;
            }
        }
        return maxApplied;
    }
}
