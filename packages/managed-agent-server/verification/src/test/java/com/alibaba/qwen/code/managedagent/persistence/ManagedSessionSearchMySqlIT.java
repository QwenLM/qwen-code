package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.adapters.workspace.LocalWorktreeFiles;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ItemPartRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionSearchHit;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionSearchResult;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.PreparedStatementCreator;
import org.springframework.jdbc.core.PreparedStatementSetter;
import org.springframework.jdbc.core.ResultSetExtractor;
import org.springframework.jdbc.core.SqlProvider;

import javax.sql.DataSource;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * The search SQL is not portable by inspection: the match-first ORDER BY key,
 * the batched body lookup's wide OR list, and the statement timeout all behave
 * differently on MySQL than on H2, so they are exercised on the real engine.
 */
class ManagedSessionSearchMySqlIT {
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
    void readsBatchedExternalizedBodiesPerSessionAndAppliesTheStatementTimeout() throws Exception {
        String first = session("Twin A", 2_000L);
        String second = session("Twin B", 1_000L);
        externalMessage(first, "item-a", "res-twin", "user", 1L, "Twin body alpha-needle-11.");
        externalMessage(second, "item-b", "res-twin", "assistant", 2L, "Twin body beta-needle-22.");

        List<Integer> timeouts = new ArrayList<>();
        JdbcTemplate observing = new ManagedSchemaJdbcTemplate(
                Objects.requireNonNull(jdbc.getDataSource())) {
            @Override
            public <T> T query(PreparedStatementCreator creator, PreparedStatementSetter setter,
                    ResultSetExtractor<T> extractor) {
                String sql = creator instanceof SqlProvider provider ? provider.getSql() : "";
                if (sql == null || !sql.contains("LOCATE(LOWER(?), LOWER(")) {
                    return super.query(creator, setter, extractor);
                }
                return super.query(creator, statement -> {
                    setter.setValues(statement);
                    timeouts.add(statement.getQueryTimeout());
                }, extractor);
            }
        };

        assertThat(hitIds(search(observing, "alpha-needle-11"))).containsExactly(first);
        assertThat(hitIds(search(jdbc, "beta-needle-22"))).containsExactly(second);
        assertThat(timeouts).containsExactly(5, 5, 5);
    }

    @Test
    void reportsTruncatedWhenCandidateRowsOverflowTheScanCap() throws Exception {
        String matching = session("Overflow match", 2_000L);
        String noise = session("Overflow noise", 1_000L);
        inlineMessage(matching, "m-hit", "user", 1L, "Body carries overflow-needle.");
        for (int i = 0; i < 500; i++) {
            String itemId = "m-noise-" + i;
            jdbc.update("INSERT INTO ma_message (tenant_id, session_id, item_id, turn_id,"
                            + " item_type, item_role, item_status, attributes_json,"
                            + " first_sequence, last_sequence, gmt_create, gmt_modified,"
                            + " revision, parts_json, body_resource_ref)"
                            + " VALUES (?, ?, ?, ?, 'message', 'assistant', 'completed', '{}',"
                            + " ?, ?, ?, ?, 1, '[]', ?)",
                    tenant, noise, itemId, "turn-" + itemId, i + 1, i + 1, i + 1, i + 1,
                    ManagedIdentityRefs.resourceRef(tenant, noise, "res-" + itemId));
        }

        SessionSearchResult result = search(jdbc, "overflow-needle");
        assertThat(hitIds(result)).containsExactly(matching);
        assertThat(result.truncated()).isTrue();
    }

    @Test
    void keepsSurrogatePairsIntactWhenTheSnippetWindowCutsThroughAnEmoji() throws Exception {
        String sessionId = session("Boundary log", 1_000L);
        String text = "a".repeat(10) + "🚀" + "c".repeat(59)
                + "NEEDLE" + "d".repeat(139) + "🛰" + "e".repeat(10);
        inlineMessage(sessionId, "item-boundary", "user", 1L, text);

        SessionSearchResult result = search(jdbc, "needle");
        assertThat(result.hits()).hasSize(1);
        var match = result.hits().get(0).match();
        assertThat(match.matchStart()).isEqualTo(60);
        assertThat(match.matchEnd()).isEqualTo(66);
        assertThat(match.snippet())
                .isEqualTo("\u2026" + "c".repeat(59) + "NEEDLE" + "d".repeat(139) + "\u2026");
    }

    private SessionSearchResult search(JdbcTemplate template, String query) {
        return new AgentSessionContentSearch(
                new AgentStoreRows(new SdkHarnessRules(), template, JSON),
                new LocalWorktreeFiles(), template, JSON,
                Clock.fixed(Instant.ofEpochMilli(0), ZoneOffset.UTC))
                .searchSessions(tenant, "alice", query, "all", null, 20);
    }

    private static List<String> hitIds(SessionSearchResult result) {
        return result.hits().stream().map(SessionSearchHit::session)
                .map(session -> session.sessionId()).toList();
    }

    private String session(String title, long modifiedAt) {
        String sessionId = "session-" + UUID.randomUUID();
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, title, status,"
                        + " approval_mode, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 'qwen-code', ?, 'ACTIVE', 'manual', 1, ?)",
                tenant, sessionId, title, modifiedAt);
        return sessionId;
    }

    private void inlineMessage(String sessionId, String itemId, String role, long sequence, String text)
            throws Exception {
        jdbc.update("INSERT INTO ma_message (tenant_id, session_id, item_id, turn_id,"
                        + " item_type, item_role, item_status, attributes_json,"
                        + " first_sequence, last_sequence, gmt_create, gmt_modified,"
                        + " revision, parts_json)"
                        + " VALUES (?, ?, ?, ?, 'message', ?, 'completed', '{}', ?, ?, ?, ?, 1, ?)",
                tenant, sessionId, itemId, "turn-" + itemId, role,
                sequence, sequence, sequence, sequence, parts(text));
    }

    private void externalMessage(String sessionId, String itemId, String resourceId,
            String role, long sequence, String text) throws Exception {
        byte[] body = parts(text).getBytes(java.nio.charset.StandardCharsets.UTF_8);
        jdbc.update("INSERT INTO ma_resource (tenant_id, session_id, resource_id, kind,"
                        + " schema_version, byte_length, sha256, storage_kind, inline_bytes,"
                        + " state, gmt_create) VALUES (?, ?, ?, 'managed-message-parts', 1, ?, ?,"
                        + " 'MYSQL_INLINE', ?, 'REFERENCED', ?)",
                tenant, sessionId, resourceId, body.length, DigestUtils.sha256Hex(body), body, sequence);
        jdbc.update("INSERT INTO ma_message (tenant_id, session_id, item_id, turn_id,"
                        + " item_type, item_role, item_status, attributes_json,"
                        + " first_sequence, last_sequence, gmt_create, gmt_modified,"
                        + " revision, parts_json, body_resource_ref)"
                        + " VALUES (?, ?, ?, ?, 'message', ?, 'completed', '{}', ?, ?, ?, ?, 1, '[]', ?)",
                tenant, sessionId, itemId, "turn-" + itemId, role,
                sequence, sequence, sequence, sequence,
                ManagedIdentityRefs.resourceRef(tenant, sessionId, resourceId));
    }

    private static String parts(String text) throws Exception {
        return JSON.writeValueAsString(List.of(
                new ItemPartRecord("p1", "input_text", text, 1L, 1L, 1L, 1L, 1L)));
    }
}
