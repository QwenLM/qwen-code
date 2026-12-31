package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentConfiguration;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.EventIdentity;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ItemPartRecord;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRef;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.AutoConfigurations;
import org.springframework.boot.autoconfigure.task.TaskSchedulingAutoConfiguration;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.transaction.support.TransactionTemplate;

import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.SQLException;
import java.time.Clock;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class ManagedProjectionResourceCollectorTest {
    private static final String TENANT = "projection-gc-tenant";
    private final ObjectMapper json = new ObjectMapper();
    private JdbcTemplate jdbc;
    private TransactionTemplate transaction;
    private DataSourceTransactionManager manager;
    private Connection keepAlive;
    private ManagedAgentStore store;
    private String session;

    @BeforeEach
    void setup() throws SQLException {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:projection-gc-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;LOCK_TIMEOUT=10000");
        keepAlive = source.getConnection();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        manager = new DataSourceTransactionManager(source);
        transaction = new TransactionTemplate(manager);
        store = VerificationFixtures.managedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), new ManagedAgentProperties(), new SdkHarnessRules());
        session = transaction.execute(status -> store.insertSessionCommand(TENANT, "actor",
                "CREATE_SESSION", "create", "digest", "qwen-code", null, "title", List.of(), null))
                .sessionId();
    }

    @AfterEach
    void close() throws SQLException {
        keepAlive.close();
    }

    @Test
    void defaultManagedAgentContextSchedulesProjectionCollectorAndReclaimsLargeBodies() throws Exception {
        Method tick = ManagedProjectionResourceCollector.class.getMethod("tick");
        Scheduled scheduled = tick.getAnnotation(Scheduled.class);
        assertThat(scheduled).isNotNull();
        assertThat(scheduled.scheduler()).isEqualTo("managedAgentScheduler");
        assertThat(scheduled.fixedDelay()).isGreaterThan(0L);

        String url = "jdbc:h2:mem:projection-ctx-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1";
        new ApplicationContextRunner()
                .withConfiguration(AutoConfigurations.of(TaskSchedulingAutoConfiguration.class))
                .withUserConfiguration(ManagedAgentConfiguration.class)
                .withPropertyValues("qwen.managed-agent.datasource.url=" + url)
                .run(context -> {
                    assertThat(context).hasNotFailed();
                    assertThat(context).hasSingleBean(ManagedProjectionResourceCollector.class);
                    var collector = context.getBean(ManagedProjectionResourceCollector.class);
                    var managedStore = context.getBean(ManagedAgentStore.class);
                    var managedJdbc = context.getBean("managedJdbcTemplate", JdbcTemplate.class);
                    var tx = new TransactionTemplate(context.getBean(
                            "managedAgentTransactionManager",
                            org.springframework.transaction.PlatformTransactionManager.class));
                    String sid = tx.execute(status -> managedStore.insertSessionCommand(TENANT, "actor",
                            "CREATE_SESSION", "create-ctx", "digest-ctx", "qwen-code", null,
                            "title", List.of(), null)).sessionId();
                    tx.executeWithoutResult(status -> managedStore.appendPublicEventIfAbsent(TENANT, sid,
                            "turn-1", "item.output_text.delta",
                            Map.of("itemId", "large", "text", "a".repeat(70_000)),
                            false, "ev-1"));
                    tx.execute(status -> managedStore.materializeNextBatch(TENANT, sid, 100));
                    String replacedRef = managedJdbc.queryForObject(
                            "SELECT body_resource_ref FROM ma_message WHERE tenant_id = ? AND session_id = ? AND item_id = 'large'",
                            String.class, TENANT, sid);
                    tx.executeWithoutResult(status -> managedStore.appendPublicEventIfAbsent(TENANT, sid,
                            "turn-1", "item.output_text.delta",
                            Map.of("itemId", "large", "text", "b"),
                            false, "ev-2"));
                    tx.execute(status -> managedStore.materializeNextBatch(TENANT, sid, 100));

                    String replacedId = bodyResourceId(replacedRef);
                    collector.tick();
                    assertThat(managedJdbc.queryForObject(
                            "SELECT state FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                            String.class, TENANT, sid, replacedId)).isEqualTo("COLLECTED");
                    assertThat(managedJdbc.queryForObject(
                            "SELECT inline_bytes FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                            byte[].class, TENANT, sid, replacedId)).isNull();
                });
    }

    @Test
    void mysqlOnlySessionCollectorAlsoReclaimsReleasedProjectionBodies() {
        appendDelta("turn-1", "item.output_text.delta", "large", "a".repeat(70_000));
        transaction.execute(status -> store.materializeNextBatch(TENANT, session, 100));
        String replacedId = bodyResourceId(bodyRef("large"));

        appendDelta("turn-1", "item.output_text.delta", "large", "b");
        transaction.execute(status -> store.materializeNextBatch(TENANT, session, 100));

        var collector = SessionResourceCollectionCollector.mysqlOnly(jdbc, manager, new ManagedAgentProperties());
        assertThat(collector.runOnce()).isTrue();
        assertThat(jdbc.queryForObject(
                "SELECT state FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                String.class, TENANT, session, replacedId)).isEqualTo("COLLECTED");
        assertThat(jdbc.queryForObject(
                "SELECT inline_bytes FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                byte[].class, TENANT, session, replacedId)).isNull();
    }

    @Test
    void tickSwallowsTransientFailureWithoutThrowing() {
        JdbcTemplate failing = mock(JdbcTemplate.class);
        when(failing.queryForList(anyString())).thenThrow(new IllegalStateException("transient"));
        var collector = new ManagedProjectionResourceCollector(failing, manager);
        collector.tick();
    }

    @Test
    void projectedMessagePartsAggregatesManyDeltasInOneBatchAndRebuildsAccurately() {
        StringBuilder expectedText = new StringBuilder();
        StringBuilder expectedReasoning = new StringBuilder();
        for (int index = 0; index < 250; index++) {
            String chunk = "chunk-" + index + "-" + "x".repeat(300);
            expectedText.append(chunk);
            appendDelta("turn-batch", "item.output_text.delta", "msg-1", chunk);
        }
        for (int index = 0; index < 50; index++) {
            String thought = "thought-" + index + ";";
            expectedReasoning.append(thought);
            appendDelta("turn-batch", "item.reasoning.delta", "msg-1", thought);
        }

        transaction.execute(status -> store.materializeNextBatch(TENANT, session, 500));

        String ref = bodyRef("msg-1");
        assertThat(ref).isNotNull();
        var items = transaction.execute(
                status -> store.findMessagePage(TENANT, session, null, 10, false, 0)).items();
        assertThat(items).singleElement().satisfies(item -> {
            assertThat(item.content()).hasSize(2);
            ItemPartRecord output = item.content().get(0);
            ItemPartRecord reasoning = item.content().get(1);
            assertThat(output.type()).isEqualTo("output_text");
            assertThat(output.text()).isEqualTo(expectedText.toString());
            assertThat(output.revision()).isEqualTo(250L);
            assertThat(reasoning.type()).isEqualTo("reasoning");
            assertThat(reasoning.text()).isEqualTo(expectedReasoning.toString());
            assertThat(reasoning.revision()).isEqualTo(50L);
        });

        // Also exercise ProjectedItem append/replace and boundary accessors directly.
        var projected = new ProjectedMessageParts.ProjectedItem(List.of(), false, 1, null);
        assertThat(projected.isEmpty()).isTrue();
        var ev1 = new com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord(
                TENANT, session, 10L, "e1", "turn-batch", "item.output_text.delta", Map.of(), false, null, 100L);
        var ev2 = new com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord(
                TENANT, session, 12L, "e2", "turn-batch", "item.output_text.delta", Map.of(), false, null, 120L);
        var ev3 = new com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord(
                TENANT, session, 15L, "e3", "turn-batch", "item.input.added", Map.of(), false, null, 150L);
        projected.changePart(ev1, "p1", "output_text", "hello", true);
        projected.changePart(ev2, "p1", "output_text", " world", true);
        projected.changePart(ev3, "p1", "output_text", "replaced", false);
        assertThat(projected.isEmpty()).isFalse();
        assertThat(projected.firstPartIdOfType("output_text")).isEqualTo("p1");
        assertThat(projected.firstPartIdOfType("reasoning")).isNull();
        assertThat(projected.minFirstSequence()).isEqualTo(10L);
        assertThat(projected.maxLastSequence()).isEqualTo(15L);
        assertThat(projected.minCreatedAt()).isEqualTo(100L);
        assertThat(projected.maxUpdatedAt()).isEqualTo(150L);
        assertThat(projected.toPartRecords()).singleElement().satisfies(part -> {
            assertThat(part.text()).isEqualTo("replaced");
            assertThat(part.revision()).isEqualTo(3L);
        });
    }

    @Test
    void legacyRowsWithoutContentPartIdStillMergeIntoOnePart() {
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id,"
                        + " input_json, payload_digest, status, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 'turn-legacy', 'prompt-legacy', '[]', 'digest',"
                        + " 'COMPLETED', 100, 100)", TENANT, session);
        long covered = jdbc.queryForObject("SELECT COALESCE(MAX(sequence_id), 0) FROM ma_public_event"
                        + " WHERE tenant_id = ? AND session_id = ? AND stream_kind = 'SESSION'"
                        + " AND stream_id = ''", Long.class, TENANT, session);
        insertLegacyDelta(covered + 1, "a");
        insertLegacyDelta(covered + 2, "b");

        transaction.execute(status -> store.materializeNextBatch(TENANT, session, 10));

        // Every writer now stamps content_part_id, so only rows written before
        // that column existed reach the fallback. Resolving the part by type is
        // what keeps them one Part; minting a per-sequence id would split them.
        var items = transaction.execute(
                status -> store.findMessagePage(TENANT, session, null, 10, false, 0)).items();
        assertThat(items).singleElement().satisfies(item ->
                assertThat(item.content()).singleElement().satisfies(part -> {
                    assertThat(part.type()).isEqualTo("output_text");
                    assertThat(part.text()).isEqualTo("ab");
                    assertThat(part.revision()).isEqualTo(2L);
                }));
    }

    private void insertLegacyDelta(long sequence, String text) {
        jdbc.update("INSERT INTO ma_public_event (tenant_id, session_id, sequence_id,"
                        + " event_id, turn_id, event_type, data_json, is_terminal,"
                        + " source_key, gmt_create, schema_version, projection_version,"
                        + " item_id, content_part_id) VALUES (?, ?, ?, ?, 'turn-legacy',"
                        + " 'item.output_text.delta', ?, FALSE, ?, ?, ?, ?, NULL, NULL)",
                TENANT, session, sequence, "evt-legacy-" + sequence,
                "{\"itemId\":\"legacy-msg\",\"text\":\"" + text + "\"}",
                "legacy-source-" + sequence, 100L + sequence,
                EventIdentity.SCHEMA_VERSION, EventIdentity.PROJECTION_VERSION);
        jdbc.update("UPDATE ma_event_stream SET last_sequence = ? WHERE tenant_id = ?"
                        + " AND session_id = ? AND stream_kind = 'SESSION' AND stream_id = ''",
                sequence, TENANT, session);
    }

    private void appendDelta(String turnId, String eventType, String itemId, String text) {
        transaction.executeWithoutResult(status -> store.appendPublicEventIfAbsent(TENANT, session,
                turnId, eventType, Map.of("itemId", itemId, "text", text),
                false, "event-" + UUID.randomUUID()));
    }

    private String bodyRef(String itemId) {
        return jdbc.queryForObject(
                "SELECT body_resource_ref FROM ma_message WHERE tenant_id = ? AND session_id = ? AND item_id = ?",
                String.class, TENANT, session, itemId);
    }

    private static String bodyResourceId(String resourceRef) {
        return ManagedIdentityRef.decode(resourceRef.getBytes(StandardCharsets.US_ASCII)).get(2);
    }
}
