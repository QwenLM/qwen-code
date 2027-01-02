package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import org.flywaydb.core.Flyway;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;

import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.verifyNoMoreInteractions;
import static org.mockito.Mockito.when;

class ManagedSchemaConfigurationTest {
    @Test
    void initializesFreshCatalogAndRestartsWithoutChangingHistoryOrRows() throws Exception {
        var source = source();
        var flyway = Flyway.configure().dataSource(source)
                .locations(ManagedSchema.FLYWAY_LOCATION).load();
        var strategy = new ManagedSchemaConfiguration().freshManagedSchema(source);
        strategy.migrate(flyway);
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create,"
                + " gmt_modified) VALUES (?, ?, 'qwen-code', 'ACTIVE', 1, 1)", "Tenant ", "Session");
        var session = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION.columns() + " FROM ma_session");
        var history = jdbc.queryForList("SELECT * FROM \"flyway_schema_history\" ORDER BY \"installed_rank\"");

        strategy.migrate(flyway);
        ManagedSchema.initialize(source);

        assertThat(ManagedSchema.schemaVersion(source)).isEqualTo(33);
        assertScanIndexes(source);
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION.columns() + " FROM ma_session"))
                .isEqualTo(session)
                .containsEntry("model_id", null)
                .containsEntry("model_revision", 0L)
                .containsEntry("reasoning_effort", null)
                .containsEntry("is_model_config_reasoning", 0)
                .containsEntry("is_ask_user_question_enabled", true)
                .containsEntry("selected_approval_mode", null)
                .containsEntry("approval_revision", 0L)
                .containsEntry("harness_instance_id", null)
                .containsEntry("harness_owner_boot_id", null)
                .containsEntry("harness_placement_epoch", 0L)
                .containsEntry("harness_placement_state", "UNASSIGNED");
        assertThat(jdbc.queryForList("SELECT * FROM \"flyway_schema_history\" ORDER BY \"installed_rank\""))
                .isEqualTo(history);
        assertThat(jdbc.queryForList("SELECT \"version\" FROM \"flyway_schema_history\""
                + " WHERE \"version\" IS NOT NULL ORDER BY \"installed_rank\"", String.class)).containsExactly("1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15", "16", "17", "18", "19", "20", "21", "22", "23", "25", "26", "27", "28", "29", "30", "31", "33");
    }

    @Test
    void baselinesTheBrokerInitializedCatalogAtTheLatestVersion() throws Exception {
        var source = source();
        ManagedSchema.initialize(source);
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create,"
                + " gmt_modified) VALUES ('tenant', 'session', 'qwen-code', 'ACTIVE', 1, 1)");
        var flyway = Flyway.configure().dataSource(source)
                .locations(ManagedSchema.FLYWAY_LOCATION).load();
        var strategy = new ManagedSchemaConfiguration().freshManagedSchema(source);
        strategy.migrate(flyway);
        strategy.migrate(flyway);
        assertThat(jdbc.queryForList("SELECT \"version\" FROM \"flyway_schema_history\""
                + " WHERE \"type\" = 'BASELINE'", String.class)).containsExactly("33");
        assertThat(ManagedSchema.schemaVersion(source)).isEqualTo(33);
        assertScanIndexes(source);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session", Integer.class)).isEqualTo(1);
    }

    @Test
    void refusesToBaselineAHistoryFreeBrokerCatalogWithoutV4Defaults() {
        var source = source();
        ManagedSchema.initialize(source);
        new ManagedSchemaJdbcTemplate(source).execute(
                "ALTER TABLE ma_output_capture ALTER COLUMN gmt_create DROP DEFAULT");
        var flyway = mock(Flyway.class);

        assertThatThrownBy(() -> new ManagedSchemaConfiguration().freshManagedSchema(source).migrate(flyway))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Apply V4 to ma_output_capture");
        verifyNoInteractions(flyway);
    }

    @Test
    void refusesAPartialCatalogBeforeInvokingFlyway() {
        var source = source();
        ManagedSchema.initialize(source);
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        jdbc.execute("ALTER TABLE ma_session DROP CONSTRAINT ck_ma_public_child_agents");
        jdbc.execute("ALTER TABLE ma_session DROP COLUMN public_child_agents_version");
        var flyway = mock(Flyway.class);
        assertThatThrownBy(() -> new ManagedSchemaConfiguration().freshManagedSchema(source).migrate(flyway))
                .isInstanceOf(IllegalStateException.class).hasMessage("Managed schema validation failed");
        verifyNoInteractions(flyway);
        assertThatThrownBy(() -> jdbc.queryForObject("SELECT public_child_agents_version FROM ma_session", Integer.class))
                .isInstanceOf(org.springframework.dao.DataAccessException.class);
    }

    private static void assertScanIndexes(DataSource source) throws SQLException {
        assertThat(indexColumns(source, "ma_session", "idx_ma_session_list"))
                .containsExactly("tenant_id", "gmt_create", "session_id");
        assertThat(indexColumns(source, "ma_schedule", "idx_ma_schedule_scan_due"))
                .containsExactly("state", "is_enabled", "next_fire_at", "schedule_id", "tenant_id", "lease_until");
        assertThat(indexColumns(source, "ma_schedule", "idx_ma_schedule_scan_init"))
                .containsExactly("state", "is_enabled", "next_fire_at", "gmt_modified", "schedule_id", "tenant_id");
        assertThat(indexColumns(source, "ma_schedule_occurrence", "idx_ma_occurrence_backlog"))
                .containsExactly("outcome", "tenant_id", "gmt_create", "next_retry_at");
        assertThat(indexColumns(source, "ma_schedule", "idx_ma_schedule_scan_shard"))
                .containsExactly("state", "is_enabled", "shard_id", "next_fire_at", "schedule_id", "tenant_id", "lease_until");
        assertThat(indexColumns(source, "ma_schedule_occurrence", "idx_ma_occurrence_shard_ready"))
                .containsExactly("outcome", "shard_id", "next_retry_at", "tenant_id", "schedule_id");
        assertThat(indexColumns(source, "ma_schedule_occurrence", "idx_ma_occurrence_shard_backlog"))
                .containsExactly("outcome", "shard_id", "tenant_id", "gmt_create", "next_retry_at");
        assertThat(indexColumns(source, "ma_automation_scheduler", "idx_ma_automation_scheduler_expiry"))
                .containsExactly("lease_until");
        assertThat(indexColumns(source, "ma_session_head", "idx_ma_head_wake_state"))
                .containsExactly("head_kind", "is_wake_scan_pending", "compacted_through_revision",
                        "is_wake_pending", "state", "wake_retry_at", "tenant_id", "harness_session_id");
        assertThat(indexColumns(source, "ma_session_head", "idx_ma_head_wake_active_lease"))
                .containsExactly("head_kind", "is_wake_scan_pending", "compacted_through_revision",
                        "is_wake_pending", "state", "writer_lease_until", "wake_retry_at", "tenant_id",
                        "harness_session_id");
        assertThat(indexColumns(source, "ma_session_head", "idx_ma_head_wake_writer"))
                .containsExactly("head_kind", "is_wake_scan_pending", "compacted_through_revision",
                        "is_wake_pending", "state", "writer_id", "writer_boot_epoch", "wake_retry_at",
                        "tenant_id", "harness_session_id");
    }

    private static List<String> indexColumns(DataSource source, String table, String index) throws SQLException {
        try (var connection = source.getConnection();
                var rows =
                        connection
                                .getMetaData()
                                .getIndexInfo(null, null, table, false, false)) {
            var columns = new ArrayList<String>();
            while (rows.next()) {
                if (index.equalsIgnoreCase(rows.getString("INDEX_NAME"))) {
                    columns.add(rows.getString("COLUMN_NAME").toLowerCase(java.util.Locale.ROOT));
                }
            }
            return columns;
        }
    }

    private static JdbcDataSource source() {
        var source = new JdbcDataSource();
        source.setURL(
                "jdbc:h2:mem:managed-schema-config-"
                        + UUID.randomUUID()
                        + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        return source;
    }

    @Test
    void rejectsSystemAndMissingCatalogsBeforeReadingTablesOrInvokingFlyway() throws Exception {
        for (String product : new String[] {"MySQL", "MariaDB"}) {
            for (String catalog :
                    new String[] {
                        "mysql", "SYS", "information_schema", "performance_schema", null, ""
                    }) {
                DataSource source = mock(DataSource.class);
                Connection connection = mock(Connection.class);
                DatabaseMetaData metadata = mock(DatabaseMetaData.class);
                Flyway flyway = mock(Flyway.class);
                when(source.getConnection()).thenReturn(connection);
                when(connection.getMetaData()).thenReturn(metadata);
                when(metadata.getDatabaseProductName()).thenReturn(product);
                when(connection.getCatalog()).thenReturn(catalog);

                assertThatThrownBy(
                                () ->
                                        new ManagedSchemaConfiguration()
                                                .freshManagedSchema(source)
                                                .migrate(flyway))
                        .isInstanceOf(IllegalStateException.class)
                        .hasMessage("Managed schema admission failed")
                        .hasRootCauseMessage(
                                "Managed schema requires a dedicated application catalog;"
                                        + " system or missing catalog refused before DDL: "
                                        + catalog);

                verify(source).getConnection();
                verify(connection).getMetaData();
                verify(connection).getCatalog();
                verify(connection).close();
                verify(metadata).getDatabaseProductName();
                verifyNoMoreInteractions(source, connection, metadata);
                verifyNoInteractions(flyway);
            }
        }
    }

    @Test
    void upgradingFromV2BackfillsExistingExternalAliasPathHashes() throws Exception {
        var source = source();
        var v1v2 = ManagedSchema.migrations().stream()
                .filter(script -> ManagedSchema.compareVersionStrings(script.normalizedVersion(), "2") <= 0)
                .toList();
        var flywayV2 = Flyway.configure().dataSource(source)
                .locations(ManagedSchema.FLYWAY_LOCATION).target("2").load();
        new ManagedSchemaConfiguration().freshManagedSchema(source, v1v2).migrate(flywayV2);
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        String registrationJson = "{\"identity\":{\"providerId\":\"provider\",\"physicalKey\":\"vol-1\","
                + "\"registrationRevision\":1},\"alias\":{\"tenantWorkspaceId\":\"ws-1\","
                + "\"aliasPath\":\"/aliases/legacy-v2\",\"mountRoot\":\"/worker/workspace\"}}";
        jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, physical_id, storage_kind,"
                + " registration_state, registration_revision, registration_json, gmt_create, gmt_modified)"
                + " VALUES ('tenant', 'ws-1', ?, 'EXTERNAL', 'REGISTERED', 1, ?, 1, 1)",
                com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys.identity("provider:vol-1"),
                registrationJson);

        var flywayLatest = Flyway.configure().dataSource(source)
                .locations(ManagedSchema.FLYWAY_LOCATION).load();
        new ManagedSchemaConfiguration().freshManagedSchema(source).migrate(flywayLatest);

        assertThat(ManagedSchema.schemaVersion(source)).isEqualTo(33);
        String expected = com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys.key(
                "external-storage-alias-path/1", "/aliases/legacy-v2");
        assertThat(jdbc.queryForObject(
                "SELECT alias_path_hash FROM ma_storage WHERE tenant_id = 'tenant' AND storage_id = 'ws-1'",
                String.class)).isEqualTo(expected);
    }
}
