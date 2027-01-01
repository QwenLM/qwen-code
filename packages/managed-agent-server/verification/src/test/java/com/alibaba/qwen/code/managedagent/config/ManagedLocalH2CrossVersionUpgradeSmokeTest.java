package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.flywaydb.core.Flyway;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * Cross-version file-backed H2 upgrade smoke test over the entire shipped Flyway
 * migration chain ({@code V1..VN}).
 */
class ManagedLocalH2CrossVersionUpgradeSmokeTest {
    @Test
    void upgradesFromEveryHistoricalSchemaVersionToLatestWithoutDataLoss(@TempDir Path tempDir)
            throws Exception {
        List<ManagedSchema.MigrationScript> allMigrations = ManagedSchema.migrations();
        assertThat(allMigrations).hasSizeGreaterThanOrEqualTo(2);
        int latestMajor = allMigrations.getLast().majorVersion();
        List<String> expectedVersions =
                allMigrations.stream().map(ManagedSchema.MigrationScript::normalizedVersion).toList();

        for (int index = 0; index < allMigrations.size() - 1; index++) {
            ManagedSchema.MigrationScript startScript = allMigrations.get(index);
            String startVersion = startScript.normalizedVersion();
            Path dataDir = prepareLocalDataDir(tempDir.resolve("from-v" + startVersion));
            DataSource initialSource = fileH2DataSource(dataDir);

            Flyway.configure()
                    .dataSource(initialSource)
                    .locations(ManagedSchema.FLYWAY_LOCATION)
                    .target(startVersion)
                    .load()
                    .migrate();
            seedHistoricalRows(initialSource, startVersion);

            DataSource upgradedSource = fileH2DataSource(dataDir);
            Flyway upgradeFlyway =
                    Flyway.configure()
                            .dataSource(upgradedSource)
                            .locations(ManagedSchema.FLYWAY_LOCATION)
                            .load();
            new ManagedSchemaConfiguration().freshManagedSchema(upgradedSource).migrate(upgradeFlyway);

            assertThat(ManagedSchema.schemaVersion(upgradedSource)).isEqualTo(latestMajor);
            JdbcTemplate jdbc = new JdbcTemplate(upgradedSource);
            assertThat(appliedVersions(jdbc)).isEqualTo(expectedVersions);
            assertHistoricalRowsIntact(jdbc, startVersion);

            // Restarting on the latest schema must be strictly idempotent.
            var historyBeforeRestart =
                    jdbc.queryForList(
                            "SELECT installed_rank, version, type, success FROM flyway_schema_history"
                                    + " ORDER BY installed_rank");
            new ManagedSchemaConfiguration().freshManagedSchema(upgradedSource).migrate(upgradeFlyway);
            assertThat(
                            jdbc.queryForList(
                                    "SELECT installed_rank, version, type, success"
                                            + " FROM flyway_schema_history"
                                            + " ORDER BY installed_rank"))
                    .isEqualTo(historyBeforeRestart);
        }
    }

    @Test
    void supportsStepByStepSequentialUpgradeAndRefusesDowngradeToOlderChain(@TempDir Path tempDir)
            throws Exception {
        List<ManagedSchema.MigrationScript> allMigrations = ManagedSchema.migrations();
        assertThat(allMigrations).hasSizeGreaterThanOrEqualTo(2);

        Path dataDir = prepareLocalDataDir(tempDir.resolve("sequential"));
        DataSource source = fileH2DataSource(dataDir);

        for (int index = 0; index < allMigrations.size(); index++) {
            List<ManagedSchema.MigrationScript> prefix = allMigrations.subList(0, index + 1);
            String version = allMigrations.get(index).normalizedVersion();
            Path stepDir = writePrefixMigrations(tempDir.resolve("step-v" + version), prefix);
            Flyway stepFlyway =
                    Flyway.configure()
                            .dataSource(source)
                            .locations("filesystem:" + stepDir.toAbsolutePath())
                            .load();
            new ManagedSchemaConfiguration().freshManagedSchema(source, prefix).migrate(stepFlyway);
            if (index == 0) {
                seedHistoricalRows(source, version);
            }
            assertThat(
                            ManagedSchema.schemaVersion(
                                    source, prefix, ManagedSchema.canonicalTargetTables(prefix)))
                    .isEqualTo(allMigrations.get(index).majorVersion());
        }

        JdbcTemplate jdbc = new JdbcTemplate(source);
        assertHistoricalRowsIntact(jdbc, allMigrations.getFirst().normalizedVersion());

        int lastIncompatibleIndex = lastIncompatibleMigrationIndex(allMigrations);
        if (lastIncompatibleIndex < allMigrations.size() - 1) {
            // Trailing V<n>__compat_* migrations allow an older distribution before the tail to
            // start without migrating or altering schema history.
            List<ManagedSchema.MigrationScript> compatibleOlderPrefix =
                    allMigrations.subList(0, lastIncompatibleIndex + 1);
            var historyBeforeCompatibleDowngrade = schemaHistory(jdbc);
            Path compatibleDir =
                    writePrefixMigrations(
                            tempDir.resolve("compatible-older-prefix"), compatibleOlderPrefix);
            Flyway compatibleFlyway =
                    Flyway.configure()
                            .dataSource(source)
                            .locations("filesystem:" + compatibleDir.toAbsolutePath())
                            .load();
            new ManagedSchemaConfiguration()
                    .freshManagedSchema(source, compatibleOlderPrefix)
                    .migrate(compatibleFlyway);
            assertThat(schemaHistory(jdbc)).isEqualTo(historyBeforeCompatibleDowngrade);
            assertHistoricalRowsIntact(jdbc, allMigrations.getFirst().normalizedVersion());
        }

        // Booting an older distribution behind an unmarked migration must fail closed.
        assertThat(lastIncompatibleIndex).isPositive();
        List<ManagedSchema.MigrationScript> olderPrefix =
                allMigrations.subList(0, lastIncompatibleIndex);
        Path olderDir = writePrefixMigrations(tempDir.resolve("older-prefix"), olderPrefix);
        Flyway olderFlyway =
                Flyway.configure()
                        .dataSource(source)
                        .locations("filesystem:" + olderDir.toAbsolutePath())
                        .load();
        String refusedVersion = allMigrations.get(lastIncompatibleIndex).normalizedVersion();
        assertThatThrownBy(
                        () ->
                                new ManagedSchemaConfiguration()
                                        .freshManagedSchema(source, olderPrefix)
                                        .migrate(olderFlyway))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining(
                        "Database schema version "
                                + refusedVersion
                                + " is newer than or unsupported");
    }

    private static int lastIncompatibleMigrationIndex(
            List<ManagedSchema.MigrationScript> migrations) {
        for (int index = migrations.size() - 1; index >= 0; index--) {
            if (!isCompatibleMigration(migrations.get(index))) {
                return index;
            }
        }
        throw new IllegalStateException("Expected at least one non-compatible baseline migration");
    }

    private static boolean isCompatibleMigration(ManagedSchema.MigrationScript script) {
        String fileName = script.fileName();
        int separator = fileName.indexOf("__");
        if (separator < 0) {
            return false;
        }
        int dot = fileName.lastIndexOf('.');
        String rawDescription =
                dot > separator + 2
                        ? fileName.substring(separator + 2, dot)
                        : fileName.substring(separator + 2);
        return rawDescription.replace('_', ' ').trim().startsWith("compat ");
    }

    private static List<Map<String, Object>> schemaHistory(JdbcTemplate jdbc) {
        return jdbc.queryForList(
                "SELECT installed_rank, version, type, success FROM flyway_schema_history"
                        + " ORDER BY installed_rank");
    }

    private static Path prepareLocalDataDir(Path dataDir) throws Exception {
        Files.createDirectories(dataDir.resolve("database"));
        return dataDir;
    }

    private static DataSource fileH2DataSource(Path dataDir) {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL(ManagedLocalConfiguration.jdbcUrl(dataDir));
        source.setUser("sa");
        source.setPassword("");
        return source;
    }

    private static Path writePrefixMigrations(
            Path dir, List<ManagedSchema.MigrationScript> scripts) throws Exception {
        Files.createDirectories(dir);
        for (ManagedSchema.MigrationScript script : scripts) {
            Files.writeString(dir.resolve(script.fileName()), script.sql(), StandardCharsets.UTF_8);
        }
        return dir;
    }

    private static List<String> appliedVersions(JdbcTemplate jdbc) {
        return jdbc.queryForList(
                "SELECT version FROM flyway_schema_history"
                        + " WHERE success = TRUE AND version IS NOT NULL"
                        + " ORDER BY installed_rank",
                String.class);
    }

    private static void seedHistoricalRows(DataSource source, String versionTag) {
        JdbcTemplate jdbc = new JdbcTemplate(source);
        String wsId = "ws-v" + versionTag;
        String sessId = "sess-v" + versionTag;
        String turnId = "turn-v" + versionTag;
        String msgId = "msg-v" + versionTag;
        jdbc.update(
                "INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                        + " display_name, config_ref, policy_ref, state, is_default)"
                        + " VALUES ('local', ?, 1, ?, ?, 'cfg-1', 'pol-1', 'ACTIVE', TRUE)",
                wsId,
                "storage-" + versionTag,
                "Workspace from v" + versionTag);
        jdbc.update(
                "INSERT INTO ma_session (tenant_id, session_id, agent_id, session_kind,"
                        + " gmt_create, gmt_modified)"
                        + " VALUES ('local', ?, 'qwen-code', 'PUBLIC', 1000, 1000)",
                sessId);
        jdbc.update(
                "INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json,"
                        + " payload_digest, status, gmt_create, gmt_modified)"
                        + " VALUES ('local', ?, ?, 'prompt-1', '[]', 'digest-1',"
                        + " 'COMPLETED', 1000, 1000)",
                sessId,
                turnId);
        jdbc.update(
                "INSERT INTO ma_message (tenant_id, session_id, item_id, turn_id, item_type,"
                        + " item_role, item_status, attributes_json, first_sequence, last_sequence,"
                        + " gmt_create, gmt_modified, revision, parts_json)"
                        + " VALUES ('local', ?, ?, ?, 'MESSAGE', 'USER',"
                        + " 'COMPLETED', '{}', 1, 1, 1000, 1000, 1,"
                        + " '[{\"type\":\"text\",\"text\":\"seed\"}]')",
                sessId,
                msgId,
                turnId);
        jdbc.update(
                "INSERT INTO ma_request_receipt (receipt_key, namespace, tenant_id, scope_kind,"
                        + " scope_ref, scope_id, idempotency_key, idempotency_digest,"
                        + " request_digest, state, gmt_create, gmt_modified)"
                        + " VALUES (?, 'SESSION_COMMAND', 'local', 'ACTOR', ?, 'actor-1',"
                        + " 'idem-1', ?, 'req-digest', 'COMPLETED', 1000, 1000)",
                ManagedSchemaKeys.key("receipt-" + versionTag),
                ManagedIdentityRefs.receiptScopeRef("local", "actor-1"),
                ManagedSchemaKeys.key("idem-" + versionTag));
    }

    private static void assertHistoricalRowsIntact(JdbcTemplate jdbc, String versionTag) {
        assertThat(
                        jdbc.queryForObject(
                                "SELECT display_name FROM ma_workspace WHERE workspace_id = ?",
                                String.class,
                                "ws-v" + versionTag))
                .isEqualTo("Workspace from v" + versionTag);
        assertThat(
                        jdbc.queryForObject(
                                "SELECT agent_id FROM ma_session WHERE session_id = ?",
                                String.class,
                                "sess-v" + versionTag))
                .isEqualTo("qwen-code");
        assertThat(
                        jdbc.queryForObject(
                                "SELECT status FROM ma_turn WHERE turn_id = ?",
                                String.class,
                                "turn-v" + versionTag))
                .isEqualTo("COMPLETED");
        assertThat(
                        jdbc.queryForObject(
                                "SELECT parts_json FROM ma_message WHERE item_id = ?",
                                String.class,
                                "msg-v" + versionTag))
                .isEqualTo("[{\"type\":\"text\",\"text\":\"seed\"}]");
        assertThat(
                        jdbc.queryForObject(
                                "SELECT COUNT(*) FROM ma_request_receipt", Integer.class))
                .isEqualTo(1);
    }
}
