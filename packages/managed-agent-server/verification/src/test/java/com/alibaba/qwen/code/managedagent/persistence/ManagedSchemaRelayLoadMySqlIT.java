package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.session.DelegationOrigin;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;

import javax.sql.DataSource;

import java.util.ArrayList;
import java.util.List;
import java.util.Set;

import static org.assertj.core.api.Assertions.assertThat;

class ManagedSchemaRelayLoadMySqlIT {
    @Test
    void tenfoldAcceptedHistoryDoesNotIncreaseMessageHandoverScans() {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(database.source());
            var jdbc = new QueryRecorder(database.source());
            var relay = new JdbcSessionMessageRelayStore(jdbc);
            for (String state : List.of("planned", "accepting", "unknown")) {
                record(jdbc, "session_message", "pending-" + state, state, 20_000);
            }
            long previousScan = -1;
            int first = 0;
            for (int history : List.of(1000, 10_000)) {
                history(jdbc, "session_message", "accepted", first, history);
                jdbc.recorded.clear();
                assertThat(relay.findPendingMessages("worker", 50))
                        .extracting(JdbcSessionMessageRelayStore.PendingMessage::messageId)
                        .containsExactly("pending-accepting", "pending-planned", "pending-unknown");
                var plan = explain(database.source(), jdbc.recorded.getFirst());
                assertThat(plan.usesIndex("idx_ma_record_delivery")).as(plan.text()).isTrue();
                long scanned = plan.scannedRows();
                assertThat(scanned).as(plan.text()).isPositive().isLessThanOrEqualTo(30);
                if (previousScan >= 0) {
                    assertThat(scanned).as(plan.text()).isEqualTo(previousScan);
                }
                previousScan = scanned;
                first = history;
            }
        }
    }

    @Test
    void tenfoldCommandHistoryDoesNotIncreaseOpenLedgerScans() {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(database.source());
            var jdbc = new QueryRecorder(database.source());
            var relay = new JdbcSessionMessageRelayStore(jdbc);
            record(jdbc, "session_command", "recovered", "consumed", 20_000);
            relay.claim("tenant", "sender", "recovered", "worker", 30_000, 1_000);
            long previousScan = -1;
            int first = 0;
            for (int history : List.of(1000, 10_000)) {
                history(jdbc, "session_command", "consumed", first, history);
                int completed = jdbc.update("""
                        INSERT INTO ma_delivery (delivery_kind, tenant_id, source_scope_id, source_session_id,
                            delivery_id, payload_json, transport_state, reception_state, consumption_state,
                            gmt_create, gmt_modified)
                        SELECT 'SESSION_MESSAGE', tenant_id, session_id, session_id, record_id, '{}',
                            'done', 'pending', 'consumed', gmt_create, gmt_create FROM ma_session_record
                        WHERE domain = 'session_command' AND gmt_create >= ? AND gmt_create < ?
                        """, first, history);
                assertThat(completed).isEqualTo(history - first);
                jdbc.recorded.clear();
                assertThat(relay.findPendingMessages("worker", 50))
                        .extracting(JdbcSessionMessageRelayStore.PendingMessage::messageId).containsExactly("recovered");
                var statement = jdbc.recorded.stream().filter(query -> query.sql().contains("FROM ma_delivery l"))
                        .findFirst().orElseThrow();
                var plan = explain(database.source(), statement);
                assertThat(plan.usesIndex("idx_ma_delivery_poll")).as(plan.text()).isTrue();
                assertThat(plan.usesIndex("uk_ma_session_record_business_key")).as(plan.text()).isTrue();
                long scanned = plan.scannedRows();
                assertThat(scanned).as(plan.text()).isPositive().isLessThanOrEqualTo(30);
                if (previousScan >= 0) {
                    assertThat(scanned).as(plan.text()).isEqualTo(previousScan);
                }
                previousScan = scanned;
                first = history;
            }
        }
    }

    @Test
    void tenfoldDeliveredHistoryDoesNotIncreaseChannelDeliveryScans() {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(database.source());
            var jdbc = new QueryRecorder(database.source());
            var channels = new JdbcChannelInstanceStore(jdbc);
            record(jdbc, "channel_delivery", "pending", "planned", 20_000);
            long previousScan = -1;
            int first = 0;
            for (int history : List.of(1000, 10_000)) {
                history(jdbc, "channel_delivery", "delivered", first, history);
                jdbc.recorded.clear();
                assertThat(channels.findPendingDeliveries("tenant", "sender", 50))
                        .extracting(JdbcChannelInstanceStore.PendingDelivery::deliveryId).containsExactly("pending");
                var plan = explain(database.source(), jdbc.recorded.getFirst());
                assertThat(plan.usesIndex("idx_ma_record_session_delivery")).as(plan.text()).isTrue();
                long scanned = plan.scannedRows();
                assertThat(scanned).as(plan.text()).isPositive().isLessThanOrEqualTo(10);
                if (previousScan >= 0) {
                    assertThat(scanned).as(plan.text()).isEqualTo(previousScan);
                }
                previousScan = scanned;
                first = history;
            }
        }
    }

    @Test
    void tenfoldFinishedHistoryDoesNotIncreaseChildScans() {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(database.source());
            var jdbc = new QueryRecorder(database.source());
            var relay = new JdbcChildResultRelayStore(jdbc);
            for (String id : List.of("running", "launch", "debt")) {
                record(jdbc, "child_run", id, "planned", 20_000);
            }
            relay.claim("tenant", "sender", "running", "key", "worker", 30_000, 1_000);
            relay.retainCloseDebt(relay.claim("tenant", "sender", "debt", "key", "worker", 30_000, 1_000), "worker",
                    "done", "child", 0, null, 30_000, 1_000);
            long previousScan = -1;
            int first = 0;
            for (int history : List.of(1000, 10_000)) {
                history(jdbc, "child_run", "consumed", first, history);
                jdbc.update("UPDATE ma_session_record SET task_kind = 'child_agent' WHERE task_kind IS NULL");
                for (String kind : List.of("CHILD_SESSION_START", "CHILD_SESSION_CLOSE")) {
                    int finished = jdbc.update("""
                            INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_kind, operation_id,
                                tenant_id, session_id, target_kind, target_id, request_digest, request_json, state,
                                phase, gmt_create, gmt_modified)
                            SELECT CONCAT(?, record_id), 'SESSION', session_id, ?, record_id, tenant_id, session_id,
                                'CHILD_RUN', record_id, 'd', '{}', 'done', 'STARTING', gmt_create, gmt_create
                            FROM ma_session_record WHERE gmt_create >= ? AND gmt_create < ?
                            """, kind, kind, first, history);
                    assertThat(finished).isEqualTo(history - first);
                }
                jdbc.queryForList("ANALYZE TABLE ma_operation, ma_session_record");
                jdbc.recorded.clear();
                assertThat(relay.findPendingChildren("worker", 50)).extracting(each -> each.childRunId())
                        .containsExactly("running", "launch", "debt");
                var plan = explain(database.source(), jdbc.recorded.getFirst());
                long scanned = plan.scannedRows();
                assertThat(scanned).as(plan.text()).isPositive().isLessThanOrEqualTo(100);
                if (previousScan >= 0) {
                    assertThat(scanned).as(plan.text()).isEqualTo(previousScan);
                }
                previousScan = scanned;
                first = history;
            }
        }
    }

    @Test
    void tenfoldEndedHistoryDoesNotIncreaseDelegationScans() {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(database.source());
            var jdbc = new QueryRecorder(database.source());
            var delegations = new JdbcSessionDelegationStore(jdbc);
            for (String id : List.of("running", "refused", "undispatched")) {
                record(jdbc, "child_run", id, "planned", 20_000);
            }
            jdbc.update("UPDATE ma_session_record SET task_kind = 'session_delegation'");
            JdbcSessionDelegationStore.recordTarget(jdbc, "tenant", new DelegationOrigin("sender", "running",
                    Set.of()), "actor", "target", "turn");
            jdbc.update("UPDATE ma_operation SET available_at = 0");
            delegations.recordWithoutTarget("tenant", "sender", "refused", "refused", null);
            long previousScan = -1;
            int first = 0;
            for (int history : List.of(1000, 10_000)) {
                history(jdbc, "child_run", "accepted", first, history);
                jdbc.update("UPDATE ma_session_record SET task_kind = 'session_delegation' WHERE task_kind IS NULL");
                int ended = jdbc.update("""
                        INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_kind, operation_id,
                            tenant_id, session_id, target_kind, target_id, actor_id, request_digest, request_json,
                            result_json, state, phase, available_at, gmt_create, gmt_modified, completed_at)
                        SELECT CONCAT('ref-', record_id), 'SESSION', session_id, 'CHILD_SESSION_START', record_id,
                            tenant_id, session_id, 'DELEGATED_SESSION', CONCAT('target-', record_id), 'actor', 'd',
                            '{}', '{}', 'done', 'STARTING', 0, gmt_create, gmt_create, gmt_create
                        FROM ma_session_record WHERE gmt_create >= ? AND gmt_create < ?
                        """, first, history);
                assertThat(ended).isEqualTo(history - first);
                jdbc.queryForList("ANALYZE TABLE ma_operation, ma_session_record");
                jdbc.recorded.clear();
                assertThat(delegations.findRunning("worker", 50)).extracting(each -> each.childRunId()
                        + each.recorded()).containsExactly("runningtrue");
                assertThat(delegations.findUnstarted("worker", 50, null)).extracting(each -> each.childRunId()
                        + each.recorded()).containsExactly("refusedtrue", "undispatchedfalse");
                assertThat(jdbc.recorded).hasSize(2);
                long scanned = 0;
                for (Statement statement : jdbc.recorded) {
                    var plan = explain(database.source(), statement);
                    assertThat(plan.tableScan()).as(plan.text()).isFalse();
                    assertThat(plan.scannedRows()).as(plan.text()).isPositive().isLessThanOrEqualTo(30);
                    scanned += plan.scannedRows();
                }
                if (previousScan >= 0) {
                    assertThat(scanned).isEqualTo(previousScan);
                }
                previousScan = scanned;
                first = history;
            }

            jdbc.recorded.clear();
            delegations.source("tenant", "target-history-7");
            jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified)"
                    + " VALUES ('tenant', 'target-history-7', 'qwen-code', 'ACTIVE', 1, 1)");
            assertThat(delegations.source("tenant", "target-history-7").delegated()).isTrue();
            var target = explain(database.source(), jdbc.recorded.getFirst());
            assertThat(target.usesIndex("idx_ma_operation_target")).as(target.text()).isTrue();
            assertThat(target.scannedRows()).as(target.text()).isLessThanOrEqualTo(10);
        }
    }

    private static ExecutedQueryPlan.Plan explain(DataSource source, Statement statement) {
        return ExecutedQueryPlan.explain(new JdbcTemplate(source), statement.sql(), statement.arguments());
    }

    private static void record(JdbcTemplate jdbc, String domain, String id, String state, long createdAt) {
        jdbc.update(INSERT, row(domain, id, state, createdAt));
    }

    private static void history(JdbcTemplate jdbc, String domain, String state, int first, int last) {
        List<Object[]> rows = new ArrayList<>();
        for (int index = first; index < last; index++) {
            rows.add(row(domain, "history-" + index, state, index));
        }
        jdbc.batchUpdate(INSERT, rows);
    }

    private static Object[] row(String domain, String id, String state, long createdAt) {
        return new Object[] {domain, id, state, createdAt};
    }

    private static final String INSERT = "INSERT INTO ma_session_record (tenant_id,"
            + " workspace_id, session_id, domain, record_id, revision, record_resource_id, delivery_state, gmt_create)"
            + " VALUES ('tenant', 'workspace', 'sender', ?, ?, 1, 'resource', ?, ?)";

    private record Statement(String sql, Object[] arguments) {}

    private static final class QueryRecorder extends ManagedSchemaJdbcTemplate {
        private final List<Statement> recorded = new ArrayList<>();

        private QueryRecorder(DataSource source) {
            super(source);
        }

        @Override
        public <T> List<T> query(String sql, RowMapper<T> mapper, Object... arguments) {
            recorded.add(new Statement(sql, arguments.clone()));
            return super.query(sql, mapper, arguments);
        }
    }
}
