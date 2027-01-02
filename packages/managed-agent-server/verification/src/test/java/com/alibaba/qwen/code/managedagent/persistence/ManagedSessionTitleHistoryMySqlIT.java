package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.adapters.workspace.LocalWorktreeFiles;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionTitleHistory;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionSearchResult;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;

import javax.sql.DataSource;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * Exercises the title-history INSERT, check constraint, Unicode search predicate,
 * read path, and retirement DELETE against real MySQL.
 */
class ManagedSessionTitleHistoryMySqlIT {
    private static final ObjectMapper JSON = new ObjectMapper();

    private IsolatedManagedSchemaMySqlTestDatabase database;
    private JdbcTemplate jdbc;
    private String tenant;

    @BeforeEach
    void initialize() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        DataSource source = database.source();
        Flyway.configure().dataSource(source).locations(ManagedSchema.FLYWAY_LOCATION).load().migrate();
        ManagedSchema.validate(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        tenant = UUID.randomUUID().toString();
    }

    @AfterEach
    void closeDatabase() {
        if (database != null) {
            database.close();
        }
    }

    @Test
    void recordsReadsSearchesAndRetiresTitleHistoryOnRealMySql() {
        String sessionId = "session-title-history-" + UUID.randomUUID();
        jdbc.update(
                "INSERT INTO ma_session (tenant_id, session_id, agent_id, opening_prompt, status,"
                        + " approval_mode, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 'qwen-code', ?, 'ACTIVE', 'yolo', 1, 1)",
                tenant, sessionId, "初回プロンプト");
        assertThat(jdbc.queryForObject(
                "SELECT opening_prompt FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, tenant, sessionId)).isEqualTo("初回プロンプト");

        AgentSessionTitleHistory.recordAndApplyRename(
                jdbc, tenant, sessionId, "İstanbul 历史标题", "manual", null, 1000L);
        AgentSessionTitleHistory.recordAndApplyRename(
                jdbc, tenant, sessionId, "Current visible title", "manual", null, 2000L);

        SessionTitleHistory history = AgentSessionTitleHistory.read(jdbc, tenant, sessionId).orElseThrow();
        assertThat(history.current().displayName()).isEqualTo("Current visible title");
        assertThat(history.current().source()).isEqualTo("manual");
        assertThat(history.history()).hasSize(2);
        assertThat(history.history().get(0).displayName()).isEqualTo("İstanbul 历史标题");
        assertThat(history.history().get(0).source()).isEqualTo("manual");
        assertThat(history.history().get(1).displayName()).isEqualTo("初回プロンプト");
        assertThat(history.history().get(1).source()).isEqualTo("prompt");
        assertThat(history.history().get(1).updatedAt()).isEqualTo(Instant.ofEpochMilli(1L));

        SessionSearchResult result = new AgentSessionContentSearch(
                new AgentStoreRows(new SdkHarnessRules(), jdbc, JSON),
                new LocalWorktreeFiles(), jdbc, JSON,
                Clock.fixed(Instant.ofEpochMilli(10_000L), ZoneOffset.UTC))
                .searchSessions(tenant, "alice", "历史标题", "all", null, 20);
        assertThat(result.hits()).hasSize(1);
        assertThat(result.hits().get(0).session().sessionId()).isEqualTo(sessionId);
        assertThat(result.hits().get(0).match().field()).isEqualTo("title_history");
        assertThat(result.hits().get(0).match().snippet()).contains("İstanbul 历史标题");

        jdbc.update("UPDATE ma_session SET retired_at = 1 WHERE tenant_id = ? AND session_id = ?",
                tenant, sessionId);
        boolean deleted = true;
        for (int round = 0; round < 100 && deleted; round++) {
            deleted = Boolean.TRUE.equals(
                    ManagedSessionRetirementStore.deleteOwnerBatch(jdbc, tenant, sessionId, 128));
        }
        assertThat(deleted).isFalse();
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_session_title_history WHERE tenant_id = ? AND session_id = ?",
                Long.class, tenant, sessionId)).isZero();
    }
}
