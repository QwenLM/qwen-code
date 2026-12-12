package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.StoreModels.HarnessEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.MaterializationTarget;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ProjectedEvent;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicLong;

import static org.assertj.core.api.Assertions.assertThat;

class DeltaMaterializationPacingTest {
    private static final String TENANT = "tenant-1";
    private static final String OWNER = "owner-1";
    private static final String EPOCH = "epoch-1";

    protected JdbcTemplate jdbc;
    protected TransactionTemplate tx;
    private MutableClock clock;
    private ManagedAgentStore store;

    protected DataSource dataSource() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:delta-pacing-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        return source;
    }

    @BeforeEach
    void setUp() {
        DataSource source = dataSource();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        tx = new TransactionTemplate(new DataSourceTransactionManager(source));
        clock = new MutableClock(10_000L);
        store = newStore(Duration.ofSeconds(2));
    }

    private ManagedAgentStore newStore(Duration delay) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getEvents().setDeltaMaterializeDelay(delay);
        return new ManagedAgentStore(jdbc, new ObjectMapper(), clock, ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), properties, new SdkHarnessRules());
    }

    private void seedRunningTurn(String sessionId, String turnId) {
        long now = clock.millis();
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status,"
                        + " harness_boot_id, harness_event_epoch, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 'qwen-code', 'ACTIVE', 'boot-1', ?, ?, ?)",
                TENANT, sessionId, EPOCH, now, now);
        jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id,"
                        + " last_sequence, covered_sequence, projection_due_at, gmt_modified)"
                        + " VALUES (?, ?, 'SESSION', '', 1, 1, 0, ?)",
                TENANT, sessionId, now);
        jdbc.update("INSERT INTO ma_public_event (tenant_id, session_id, sequence_id, event_id,"
                        + " turn_id, event_type, data_json, is_terminal, source_key, gmt_create,"
                        + " schema_version, projection_version, item_id)"
                        + " VALUES (?, ?, 1, ?, ?, 'turn.accepted', '{}', 0, ?, ?, 1, 1, ?)",
                TENANT, sessionId, "evt-" + sessionId + "-1", turnId,
                "accepted:" + turnId, now, "item_" + turnId + "_input");
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json,"
                        + " payload_digest, status, harness_event_epoch, dispatch_owner,"
                        + " dispatch_lease_until, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, '[]', 'digest', 'RUNNING', ?, ?, ?, ?, ?)",
                TENANT, sessionId, turnId, "prompt-" + turnId, EPOCH, OWNER,
                System.currentTimeMillis() + 3_600_000L, now, now);
    }

    private long dueAt(String sessionId) {
        Long value = jdbc.queryForObject(
                "SELECT projection_due_at FROM ma_event_stream WHERE tenant_id = ? AND session_id = ?"
                        + " AND stream_kind = 'SESSION' AND stream_id = ''",
                Long.class, TENANT, sessionId);
        return value == null ? -1L : value;
    }

    private static HarnessEvent delta(long sourceId, String type, String text) {
        return new HarnessEvent(sourceId, "boot-1:" + EPOCH + ":" + sourceId,
                new ProjectedEvent(type, Map.of("text", text), false, null, null, null));
    }

    @Test
    void firstDeltaMaterializesImmediatelyAndContinuingDeltasArePacedWithoutStarvation() {
        String sessionId = "session-pace";
        String turnId = "turn-pace";
        seedRunningTurn(sessionId, turnId);

        tx.executeWithoutResult(status -> store.recordHarnessEvents(
                TENANT, sessionId, turnId, OWNER, EPOCH,
                List.of(delta(1, "item.output_text.delta", "Hello"))));
        assertThat(dueAt(sessionId)).isZero();
        assertThat(store.findMaterializationTargets(10))
                .containsExactly(new MaterializationTarget(TENANT, sessionId));

        tx.executeWithoutResult(status -> store.materializeNextBatch(TENANT, sessionId, 100));
        assertThat(dueAt(sessionId)).isZero();
        assertThat(store.findMaterializationTargets(10)).isEmpty();

        clock.advanceMillis(200);
        tx.executeWithoutResult(status -> store.recordHarnessEvents(
                TENANT, sessionId, turnId, OWNER, EPOCH,
                List.of(delta(2, "item.output_text.delta", " world"))));
        assertThat(dueAt(sessionId)).isEqualTo(12_200L);
        assertThat(store.findMaterializationTargets(10)).isEmpty();

        // A follow-up continuing delta while already pending keeps the original deadline.
        clock.advanceMillis(800);
        tx.executeWithoutResult(status -> store.recordHarnessEvents(
                TENANT, sessionId, turnId, OWNER, EPOCH,
                List.of(delta(3, "item.output_text.delta", "!"))));
        assertThat(dueAt(sessionId)).isEqualTo(12_200L);

        clock.setMillis(12_199L);
        assertThat(store.findMaterializationTargets(10)).isEmpty();

        clock.setMillis(12_200L);
        assertThat(store.findMaterializationTargets(10))
                .containsExactly(new MaterializationTarget(TENANT, sessionId));

        // Partial drain resets projection_due_at to 0 so remaining backlog drains immediately.
        tx.executeWithoutResult(status -> store.materializeNextBatch(TENANT, sessionId, 1));
        assertThat(dueAt(sessionId)).isZero();
        assertThat(store.findMaterializationTargets(10))
                .containsExactly(new MaterializationTarget(TENANT, sessionId));

        tx.executeWithoutResult(status -> store.materializeNextBatch(TENANT, sessionId, 100));
        assertThat(dueAt(sessionId)).isZero();
        assertThat(store.findMaterializationTargets(10)).isEmpty();
        var items = tx.execute(status -> store.findMessagePage(TENANT, sessionId, null, 10, false).items());
        assertThat(items).hasSize(1);
        assertThat(items.getFirst().content()).singleElement()
                .extracting(part -> part.text())
                .isEqualTo("Hello world!");

        // Once caught up, the next continuing delta opens a fresh pacing window.
        clock.advanceMillis(200);
        tx.executeWithoutResult(status -> store.recordHarnessEvents(
                TENANT, sessionId, turnId, OWNER, EPOCH,
                List.of(delta(4, "item.output_text.delta", " More"))));
        assertThat(dueAt(sessionId)).isEqualTo(14_400L);
        assertThat(store.findMaterializationTargets(10)).isEmpty();
    }

    @Test
    void continuingDeltaDoesNotDelayAlreadyPendingImmediateEvent() {
        String sessionId = "session-keep-zero";
        String turnId = "turn-keep-zero";
        seedRunningTurn(sessionId, turnId);

        tx.executeWithoutResult(status -> store.recordHarnessEvents(
                TENANT, sessionId, turnId, OWNER, EPOCH,
                List.of(delta(1, "item.output_text.delta", "First"))));
        assertThat(dueAt(sessionId)).isZero();

        // Second delta arrives before the materializer drains the first delta.
        clock.advanceMillis(50);
        tx.executeWithoutResult(status -> store.recordHarnessEvents(
                TENANT, sessionId, turnId, OWNER, EPOCH,
                List.of(delta(2, "item.output_text.delta", " second"))));
        assertThat(dueAt(sessionId)).isZero();
        assertThat(store.findMaterializationTargets(10))
                .containsExactly(new MaterializationTarget(TENANT, sessionId));
    }

    @Test
    void partSwitchNonDeltaTerminalAndSingleEventAppendResetDueAtToImmediate() {
        String sessionId = "session-reset";
        String turnId = "turn-reset";
        seedRunningTurn(sessionId, turnId);

        // First reasoning delta -> immediate; second reasoning delta -> paced.
        tx.executeWithoutResult(status -> store.recordHarnessEvents(
                TENANT, sessionId, turnId, OWNER, EPOCH,
                List.of(delta(1, "item.reasoning.delta", "think 1"))));
        assertThat(dueAt(sessionId)).isZero();
        tx.executeWithoutResult(status -> store.materializeNextBatch(TENANT, sessionId, 100));

        clock.advanceMillis(200);
        tx.executeWithoutResult(status -> store.recordHarnessEvents(
                TENANT, sessionId, turnId, OWNER, EPOCH,
                List.of(delta(2, "item.reasoning.delta", " think 2"))));
        assertThat(dueAt(sessionId)).isEqualTo(12_200L);

        // Switching from reasoning to output_text opens a new part -> immediate.
        clock.advanceMillis(200);
        tx.executeWithoutResult(status -> store.recordHarnessEvents(
                TENANT, sessionId, turnId, OWNER, EPOCH,
                List.of(delta(3, "item.output_text.delta", "Answer"))));
        assertThat(dueAt(sessionId)).isZero();
        tx.executeWithoutResult(status -> store.materializeNextBatch(TENANT, sessionId, 100));

        // Continuing output_text delta -> paced; tool_call -> immediate.
        clock.advanceMillis(200);
        tx.executeWithoutResult(status -> store.recordHarnessEvents(
                TENANT, sessionId, turnId, OWNER, EPOCH,
                List.of(delta(4, "item.output_text.delta", " part"))));
        assertThat(dueAt(sessionId)).isEqualTo(12_600L);

        clock.advanceMillis(200);
        tx.executeWithoutResult(status -> store.recordHarnessEvents(
                TENANT, sessionId, turnId, OWNER, EPOCH,
                List.of(new HarnessEvent(5, "boot-1:" + EPOCH + ":5",
                        new ProjectedEvent("item.tool_call.updated",
                                Map.of("toolCallId", "call-1"), false, null, null, null)))));
        assertThat(dueAt(sessionId)).isZero();
        tx.executeWithoutResult(status -> store.materializeNextBatch(TENANT, sessionId, 100));

        // First text delta after tool call -> immediate; continuing -> paced; single appendEvent -> immediate.
        clock.advanceMillis(200);
        tx.executeWithoutResult(status -> store.recordHarnessEvents(
                TENANT, sessionId, turnId, OWNER, EPOCH,
                List.of(delta(6, "item.output_text.delta", "Done"))));
        assertThat(dueAt(sessionId)).isZero();
        tx.executeWithoutResult(status -> store.materializeNextBatch(TENANT, sessionId, 100));

        clock.advanceMillis(200);
        tx.executeWithoutResult(status -> store.recordHarnessEvents(
                TENANT, sessionId, turnId, OWNER, EPOCH,
                List.of(delta(7, "item.output_text.delta", " soon"))));
        assertThat(dueAt(sessionId)).isEqualTo(13_200L);

        clock.advanceMillis(200);
        tx.executeWithoutResult(status -> store.appendPublicEventIfAbsent(
                TENANT, sessionId, turnId, "stream.reconciled", Map.of(), false, "reconcile:1"));
        assertThat(dueAt(sessionId)).isZero();
        tx.executeWithoutResult(status -> store.materializeNextBatch(TENANT, sessionId, 100));

        // Continuing text delta after non-delta opens a new part, then pace again, then terminal resets.
        clock.advanceMillis(200);
        tx.executeWithoutResult(status -> store.recordHarnessEvents(
                TENANT, sessionId, turnId, OWNER, EPOCH,
                List.of(delta(8, "item.output_text.delta", "Final"))));
        assertThat(dueAt(sessionId)).isZero();
        tx.executeWithoutResult(status -> store.materializeNextBatch(TENANT, sessionId, 100));

        clock.advanceMillis(200);
        tx.executeWithoutResult(status -> store.recordHarnessEvents(
                TENANT, sessionId, turnId, OWNER, EPOCH,
                List.of(delta(9, "item.output_text.delta", " line"))));
        assertThat(dueAt(sessionId)).isEqualTo(13_800L);

        clock.advanceMillis(200);
        tx.executeWithoutResult(status -> store.recordHarnessEvents(
                TENANT, sessionId, turnId, OWNER, EPOCH,
                List.of(new HarnessEvent(10, "boot-1:" + EPOCH + ":10",
                        new ProjectedEvent("turn.completed", Map.of(), true, "COMPLETED", null, null)))));
        assertThat(dueAt(sessionId)).isZero();
        assertThat(store.findMaterializationTargets(10))
                .containsExactly(new MaterializationTarget(TENANT, sessionId));
    }

    @Test
    void zeroDelayDisablesPacing() {
        ManagedAgentStore unpaced = newStore(Duration.ZERO);
        String sessionId = "session-zero";
        String turnId = "turn-zero";
        seedRunningTurn(sessionId, turnId);

        tx.executeWithoutResult(status -> unpaced.recordHarnessEvents(
                TENANT, sessionId, turnId, OWNER, EPOCH,
                List.of(delta(1, "item.output_text.delta", "One"))));
        tx.executeWithoutResult(status -> unpaced.materializeNextBatch(TENANT, sessionId, 100));

        clock.advanceMillis(200);
        tx.executeWithoutResult(status -> unpaced.recordHarnessEvents(
                TENANT, sessionId, turnId, OWNER, EPOCH,
                List.of(delta(2, "item.output_text.delta", " two"))));
        assertThat(dueAt(sessionId)).isZero();
        assertThat(unpaced.findMaterializationTargets(10))
                .containsExactly(new MaterializationTarget(TENANT, sessionId));
    }

    @Test
    void pacedSessionsDoNotConsumeSlotsNeededByImmediateSessions() {
        seedRunningTurn("session-paced", "turn-paced");
        tx.executeWithoutResult(status -> store.recordHarnessEvents(
                TENANT, "session-paced", "turn-paced", OWNER, EPOCH,
                List.of(delta(1, "item.output_text.delta", "A"))));
        tx.executeWithoutResult(status -> store.materializeNextBatch(TENANT, "session-paced", 100));
        clock.advanceMillis(100);
        tx.executeWithoutResult(status -> store.recordHarnessEvents(
                TENANT, "session-paced", "turn-paced", OWNER, EPOCH,
                List.of(delta(2, "item.output_text.delta", "B"))));
        assertThat(dueAt("session-paced")).isEqualTo(12_100L);

        clock.advanceMillis(100);
        seedRunningTurn("session-ready", "turn-ready");
        tx.executeWithoutResult(status -> store.recordHarnessEvents(
                TENANT, "session-ready", "turn-ready", OWNER, EPOCH,
                List.of(new HarnessEvent(1, "boot-1:" + EPOCH + ":1",
                        new ProjectedEvent("turn.completed", Map.of(), true, "COMPLETED", null, null)))));

        assertThat(store.findMaterializationTargets(1))
                .containsExactly(new MaterializationTarget(TENANT, "session-ready"));
    }

    private static final class MutableClock extends Clock {
        private final AtomicLong millis;

        MutableClock(long initialMillis) {
            this.millis = new AtomicLong(initialMillis);
        }

        void advanceMillis(long delta) {
            millis.addAndGet(delta);
        }

        void setMillis(long value) {
            millis.set(value);
        }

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
            return Instant.ofEpochMilli(millis.get());
        }

        @Override
        public long millis() {
            return millis.get();
        }
    }
}
