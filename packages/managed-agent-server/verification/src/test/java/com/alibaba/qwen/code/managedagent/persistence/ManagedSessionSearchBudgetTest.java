package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.adapters.workspace.LocalWorktreeFiles;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ItemPartRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionSearchResult;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.PreparedStatementCreator;
import org.springframework.jdbc.core.PreparedStatementSetter;
import org.springframework.jdbc.core.ResultSetExtractor;
import org.springframework.jdbc.core.SqlProvider;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * The advertised search budget has to bound the database leg too: a client
 * abort does not cancel JDBC execution, and the Java scan deadline alone
 * cannot stop a non-sargable LOCATE scan holding a pool connection.
 */
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:managed-search-budget;MODE=MySQL;"
                + "DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false",
        "qwen.managed-agent.dispatch.scan-delay=60000ms",
        "qwen.managed-agent.events.poll-interval=60000ms",
        "qwen.managed-agent.events.materialize-interval=60000ms",
        "qwen.managed-agent.artifacts.projection-interval=86400000"
})
class ManagedSessionSearchBudgetTest {
    private static final String QUERY = "budget-needle";

    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate jdbc;

    @Autowired
    @Qualifier("managedAgentObjectMapper")
    private ObjectMapper objectMapper;

    @Test
    void boundsBothSearchStatementsByTheRemainingBudget() throws Exception {
        String tenant = UUID.randomUUID().toString();
        seedMessage(tenant);
        List<Integer> searchTimeouts = new ArrayList<>();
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
                    searchTimeouts.add(statement.getQueryTimeout());
                }, extractor);
            }
        };

        // The title statement starts with 3s of the 5s budget left, the content
        // statement with 2s, so each is bounded by what remains, not by a flat 5s.
        SessionSearchResult result = search(observing,
                scriptedClock(0L, 2_000L, 3_000L, 3_100L, 3_200L))
                .searchSessions(tenant, "alice", QUERY, "all", null, 20);

        assertThat(result.hits()).hasSize(1);
        assertThat(searchTimeouts).containsExactly(3, 2);
    }

    @Test
    void reportsTruncatedWhenTheScanDeadlineIsExhausted() throws Exception {
        String tenant = UUID.randomUUID().toString();
        seedMessage(tenant);

        SessionSearchResult withinBudget = search(jdbc, fixedClock()).searchSessions(
                tenant, "alice", QUERY, "all", null, 20);
        assertThat(withinBudget.hits()).hasSize(1);
        assertThat(withinBudget.truncated()).isFalse();

        SessionSearchResult exhausted = search(jdbc, scriptedClock(0L, 5_000L))
                .searchSessions(tenant, "alice", QUERY, "all", null, 20);

        assertThat(exhausted.hits()).isEmpty();
        assertThat(exhausted.truncated()).isTrue();
    }

    private AgentSessionContentSearch search(JdbcTemplate template, Clock clock) {
        return new AgentSessionContentSearch(
                new AgentStoreRows(new SdkHarnessRules(), template, objectMapper),
                new LocalWorktreeFiles(), template, objectMapper, clock);
    }

    private static Clock fixedClock() {
        return Clock.fixed(Instant.ofEpochMilli(0), ZoneOffset.UTC);
    }

    /** Repeats the last reading once the script runs out. */
    private static Clock scriptedClock(long... readings) {
        return new Clock() {
            private int index;

            @Override
            public ZoneId getZone() {
                return ZoneOffset.UTC;
            }

            @Override
            public Clock withZone(ZoneId zone) {
                return this;
            }

            @Override
            public Instant instant() {
                return Instant.ofEpochMilli(millis());
            }

            @Override
            public long millis() {
                return readings[Math.min(index++, readings.length - 1)];
            }
        };
    }

    private void seedMessage(String tenant) throws Exception {
        String sessionId = "session-" + UUID.randomUUID();
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, title,"
                        + " gmt_create, gmt_modified) VALUES (?, ?, 'qwen-code', 'Budget log', 1, 1)",
                tenant, sessionId);
        String parts = objectMapper.writeValueAsString(List.of(
                new ItemPartRecord("p1", "input_text", "Body carries " + QUERY + ".",
                        1L, 1L, 1L, 1L, 1L)));
        jdbc.update("INSERT INTO ma_message (tenant_id, session_id, item_id, turn_id,"
                        + " item_type, item_role, item_status, attributes_json,"
                        + " first_sequence, last_sequence, gmt_create, gmt_modified,"
                        + " revision, parts_json)"
                        + " VALUES (?, ?, 'item-1', 'turn-1', 'message', 'user', 'completed',"
                        + " '{}', 1, 1, 1, 1, 1, ?)",
                tenant, sessionId, parts);
    }
}
