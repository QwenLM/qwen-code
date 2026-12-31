package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.HarnessEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ItemPartRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ItemRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.MessageHandoffPage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ProjectedEvent;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.assertj.core.api.ThrowableAssert.ThrowingCallable;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicLong;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class ManagedMessageHandoffTest {
    private static final String TENANT = "tenant-handoff";
    private static final String OWNER = "owner-1";
    private static final String EPOCH = "epoch-1";

    protected JdbcTemplate jdbc;
    private TransactionTemplate writeTx;
    private TransactionTemplate readTx;
    private MutableClock clock;
    private ManagedAgentStore store;

    protected DataSource dataSource() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:message-handoff-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        return source;
    }

    @BeforeEach
    void setUp() {
        DataSource source = dataSource();
        jdbc = new ManagedSchemaJdbcTemplate(source);
        DataSourceTransactionManager manager = new DataSourceTransactionManager(source);
        writeTx = new TransactionTemplate(manager);
        readTx = new TransactionTemplate(manager);
        readTx.setReadOnly(true);
        readTx.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        clock = new MutableClock(10_000L);
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getEvents().setDeltaMaterializeDelay(Duration.ofSeconds(2));
        store = new ManagedAgentStore(jdbc, new ObjectMapper(), clock, ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), properties, new SdkHarnessRules());
    }

    @Test
    void firstPageReturnsImmediatelyDuringPacedContinuingDeltasWhileForwardExportStaysPending() {
        String sessionId = "session-paced-handoff";
        String turnId = "turn-active";
        seedSessionWithHistoricalTurns(sessionId, 3);
        long sourceId = startRunningTurnWithFirstDelta(sessionId, turnId, "Hello");

        clock.advanceMillis(200);
        appendHarness(sessionId, turnId, List.of(
                delta(++sourceId, "item.output_text.delta", " world")));
        clock.advanceMillis(200);
        appendHarness(sessionId, turnId, List.of(
                delta(++sourceId, "item.output_text.delta", "!")));

        assertThatThrownBy(() -> readTx.execute(
                status -> store.findMessagePage(TENANT, sessionId, null, 50, false)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(503);
                    assertThat(error.getCode()).isEqualTo("message_projection_pending");
                });

        MessageHandoffPage first = readHandoff(sessionId, null, 2);
        assertThat(first.hasMore()).isTrue();
        assertThat(first.nextCursor()).isNotNull();
        assertThat(first.coveredSequence()).isEqualTo(first.throughSequence());
        assertThat(first.lastSequence()).isEqualTo(first.coveredSequence() + 2L);
        assertThat(first.activeTurnId()).isEqualTo(turnId);
        assertThat(first.unprojectedTail().truncated()).isFalse();
        assertThat(first.unprojectedTail().eventTypes()).containsExactly("item.output_text.delta");
        assertThat(first.unprojectedTail().turnIds()).containsExactly(turnId);
    }

    @Test
    void controlledInterleavingUnmaterializedDeltaComposesWithoutGapsOrDuplicates() {
        String sessionId = "session-unmaterialized-interleave";
        String turnId = "turn-active";
        seedSessionWithHistoricalTurns(sessionId, 3);
        long sourceId = startRunningTurnWithFirstDelta(sessionId, turnId, "Part-1");

        clock.advanceMillis(200);
        appendHarness(sessionId, turnId, List.of(
                delta(++sourceId, "item.output_text.delta", " Part-2")));

        List<ItemRecord> history = new ArrayList<>();
        MessageHandoffPage page1 = readHandoff(sessionId, null, 2);
        long through = page1.throughSequence();
        history.addAll(page1.items());

        // Commit another continuing delta after Page 1 establishes coverage, before replay finishes.
        clock.advanceMillis(200);
        appendHarness(sessionId, turnId, List.of(
                delta(++sourceId, "item.output_text.delta", " Part-3")));

        String cursor = page1.nextCursor();
        while (cursor != null) {
            MessageHandoffPage next = readHandoff(sessionId, cursor, 2);
            assertThat(next.throughSequence()).isEqualTo(through);
            history.addAll(next.items());
            cursor = next.nextCursor();
        }

        clock.advanceMillis(200);
        appendHarness(sessionId, turnId, List.of(
                delta(++sourceId, "item.output_text.delta", " Part-4"),
                terminal(++sourceId, "turn.completed", "COMPLETED")));

        List<EventRecord> suffix = store.findEvents(TENANT, sessionId, through, 100);
        assertChronologicalIds(history);
        assertThat(assembleAssistantText(history, suffix, turnId))
                .isEqualTo("Part-1 Part-2 Part-3 Part-4");
        assertThat(suffix).extracting(EventRecord::type)
                .containsExactly("item.output_text.delta", "item.output_text.delta",
                        "item.output_text.delta", "turn.completed");
    }

    @Test
    void pagesCarryTheUsageOfTurnsSettledBeforeTheCut() {
        String sessionId = "session-usage";
        seedSessionWithHistoricalTurns(sessionId, 1);
        Map<String, Object> usage = Map.of("inputTokens", 300, "outputTokens", 30);
        long sourceId = startRunningTurnWithFirstDelta(sessionId, "turn-settled", "Settled");
        appendHarness(sessionId, "turn-settled", List.of(terminal(++sourceId, "turn.failed", "FAILED", usage)));
        materializeAll(sessionId);
        sourceId = startRunningTurnWithFirstDelta(sessionId, "turn-active", "Active");

        MessageHandoffPage first = readHandoff(sessionId, null, 2);
        assertThat(first.usage()).isEmpty();
        appendHarness(sessionId, "turn-active", List.of(terminal(++sourceId, "turn.completed", "COMPLETED", usage)));
        materializeAll(sessionId);

        // The live stream reports the Turn that settled after the cut, so history must not.
        MessageHandoffPage rest = readHandoff(sessionId, first.nextCursor(), 50);
        assertThat(rest.items()).extracting(ItemRecord::itemId).contains("item_turn-active_assistant");
        assertThat(rest.usage()).isEqualTo(Map.of("item_turn-settled_assistant", usage));
    }

    @Test
    void controlledInterleavingActiveAssistantMessageMaterializingBetweenPagesRewindsCleanly() {
        String sessionId = "session-drifted-assistant";
        String turnId = "turn-active";
        seedSessionWithHistoricalTurns(sessionId, 3);
        long sourceId = startRunningTurnWithFirstDelta(sessionId, turnId, "Think-1", "item.reasoning.delta");

        MessageHandoffPage page1 = readHandoff(sessionId, null, 2);
        long through = page1.throughSequence();
        List<ItemRecord> history = new ArrayList<>(page1.items());
        assertThat(page1.hasMore()).isTrue();

        // Between Page 1 and Page 2, mutate the active assistant item across reasoning, a new
        // tool call (> through), post-tool output_text on the same assistant item, and terminal settle,
        // and materialize ALL of it before Page 2 reads ma_message.
        clock.advanceMillis(200);
        appendHarness(sessionId, turnId, List.of(
                delta(++sourceId, "item.reasoning.delta", " Think-2"),
                toolEvent(++sourceId, "item.tool_call.updated", "call-mid", "in_progress", Map.of("name", "read_file")),
                delta(++sourceId, "item.output_text.delta", "Answer-1"),
                delta(++sourceId, "item.output_text.delta", " Answer-2"),
                terminal(++sourceId, "turn.completed", "COMPLETED")));
        materializeAll(sessionId);

        String cursor = page1.nextCursor();
        while (cursor != null) {
            MessageHandoffPage next = readHandoff(sessionId, cursor, 2);
            assertThat(next.throughSequence()).isEqualTo(through);
            assertThat(next.coveredSequence()).isGreaterThan(through);
            history.addAll(next.items());
            cursor = next.nextCursor();
        }

        // The tool call created after through must not appear in history, and the active assistant
        // message must be rewound to its exact state at <= through.
        assertThat(history).noneMatch(item -> "tool_call".equals(item.type()));
        ItemRecord assistant = history.stream()
                .filter(item -> turnId.equals(item.turnId()) && "assistant".equals(item.role()))
                .findFirst()
                .orElseThrow();
        assertThat(assistant.status()).isEqualTo("in_progress");
        assertThat(assistant.lastSequence()).isLessThanOrEqualTo(through);
        assertThat(assistant.content()).singleElement().satisfies(part -> {
            assertThat(part.type()).isEqualTo("reasoning");
            assertThat(part.text()).isEqualTo("Think-1");
        });

        List<EventRecord> suffix = store.findEvents(TENANT, sessionId, through, 100);
        assertThat(suffix).extracting(EventRecord::type)
                .containsExactly("item.reasoning.delta", "item.tool_call.updated",
                        "item.output_text.delta", "item.output_text.delta", "turn.completed");
        assertThat(assembleChronologicalTranscript(history, suffix, turnId))
                .containsExactly("reasoning:Think-1", "reasoning: Think-2",
                        "tool:call-mid:in_progress", "output_text:Answer-1",
                        "output_text: Answer-2", "terminal:turn.completed");
    }

    @Test
    void controlledInterleavingLargeResourceBackedAssistantMessageRewindsCleanly() {
        String sessionId = "session-drifted-large";
        String turnId = "turn-large";
        seedSessionWithHistoricalTurns(sessionId, 3);
        String prefix = "A".repeat(70_000);
        long sourceId = startRunningTurnWithFirstDelta(sessionId, turnId, prefix);

        // Confirm body is stored externally in ma_resource.
        String initialRef = jdbc.queryForObject(
                "SELECT body_resource_ref FROM ma_message WHERE tenant_id = ? AND session_id = ? AND turn_id = ?"
                        + " AND item_role = 'assistant'",
                String.class, TENANT, sessionId, turnId);
        assertThat(initialRef).isNotNull();

        MessageHandoffPage page1 = readHandoff(sessionId, null, 2);
        long through = page1.throughSequence();
        List<ItemRecord> history = new ArrayList<>(page1.items());

        clock.advanceMillis(200);
        appendHarness(sessionId, turnId, List.of(
                delta(++sourceId, "item.output_text.delta", "-TAIL-1"),
                delta(++sourceId, "item.output_text.delta", "-TAIL-2")));
        materializeAll(sessionId);

        String cursor = page1.nextCursor();
        while (cursor != null) {
            MessageHandoffPage next = readHandoff(sessionId, cursor, 2);
            history.addAll(next.items());
            cursor = next.nextCursor();
        }

        ItemRecord assistant = history.stream()
                .filter(item -> turnId.equals(item.turnId()) && "assistant".equals(item.role()))
                .findFirst()
                .orElseThrow();
        assertThat(assistant.content()).singleElement()
                .extracting(ItemPartRecord::text)
                .isEqualTo(prefix);

        List<EventRecord> suffix = store.findEvents(TENANT, sessionId, through, 100);
        assertThat(assembleAssistantText(history, suffix, turnId))
                .isEqualTo(prefix + "-TAIL-1-TAIL-2");
    }

    @Test
    void controlledInterleavingActiveToolCallMaterializingBetweenPagesReprojectsCleanly() {
        String sessionId = "session-drifted-tool";
        String turnId = "turn-tool";
        seedSessionWithHistoricalTurns(sessionId, 3);
        long sourceId = startRunningTurn(sessionId, turnId);
        appendHarness(sessionId, turnId, List.of(
                toolEvent(++sourceId, "item.tool_call.updated", "call-1", "in_progress",
                        Map.of("name", "run_shell_command", "title", "Run tests"))));
        materializeAll(sessionId);

        MessageHandoffPage page1 = readHandoff(sessionId, null, 2);
        long through = page1.throughSequence();
        List<ItemRecord> history = new ArrayList<>(page1.items());

        // Between Page 1 and Page 2, tool result and turn.completed commit and materialize.
        clock.advanceMillis(200);
        appendHarness(sessionId, turnId, List.of(
                toolEvent(++sourceId, "item.tool_result.updated", "call-1", "completed",
                        Map.of("name", "run_shell_command", "result",
                                Map.of("projection_revision", 1, "preview", Map.of("text", "OK")))),
                terminal(++sourceId, "turn.completed", "COMPLETED")));
        materializeAll(sessionId);

        String cursor = page1.nextCursor();
        while (cursor != null) {
            MessageHandoffPage next = readHandoff(sessionId, cursor, 2);
            history.addAll(next.items());
            cursor = next.nextCursor();
        }

        ItemRecord tool = history.stream()
                .filter(item -> "tool_call".equals(item.type()))
                .findFirst()
                .orElseThrow();
        assertThat(tool.status()).isEqualTo("in_progress");
        assertThat(tool.attributes()).doesNotContainKey("result");
        assertThat(tool.lastSequence()).isLessThanOrEqualTo(through);

        List<EventRecord> suffix = store.findEvents(TENANT, sessionId, through, 100);
        assertThat(suffix).extracting(EventRecord::type)
                .containsExactly("item.tool_result.updated", "turn.completed");
    }

    @Test
    void enforcesReplayFloorCursorInvalidationModeIsolationAndBoundedFailure() {
        String sessionId = "session-guards";
        String turnId = "turn-guards";
        seedSessionWithHistoricalTurns(sessionId, 3);
        long sourceId = startRunningTurnWithFirstDelta(sessionId, turnId, "Start");

        MessageHandoffPage handoffFirst = readHandoff(sessionId, null, 2);
        String handoffCursor = handoffFirst.nextCursor();
        assertThat(handoffCursor).isNotNull();

        // Cross-mode cursor isolation: version 2 rejected by findMessagePage, version 1 rejected by handoff.
        String exportCursor = readTx.execute(
                status -> store.findMessagePage(TENANT, sessionId, null, 2, false)).nextCursor();
        String backwardCursor = readTx.execute(
                status -> store.findMessagePage(TENANT, sessionId, null, 2, true)).nextCursor();
        assertThatThrownBy(() -> readTx.execute(
                status -> store.findMessagePage(TENANT, sessionId, handoffCursor, 2, false)))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> {
                    assertThat(e.getStatus()).isEqualTo(400);
                    assertThat(e.getCode()).isEqualTo("invalid_message_cursor");
                });
        assertThatThrownBy(() -> readHandoff(sessionId, exportCursor, 2))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> {
                    assertThat(e.getStatus()).isEqualTo(400);
                    assertThat(e.getCode()).isEqualTo("invalid_message_cursor");
                });
        assertThatThrownBy(() -> readHandoff(sessionId, backwardCursor, 2))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> {
                    assertThat(e.getStatus()).isEqualTo(400);
                    assertThat(e.getCode()).isEqualTo("invalid_message_cursor");
                });

        // Replay floor advancing past through invalidates the in-flight handoff cursor.
        appendHarness(sessionId, turnId, List.of(
                delta(++sourceId, "item.output_text.delta", " more"),
                terminal(++sourceId, "turn.completed", "COMPLETED")));
        materializeAll(sessionId);
        jdbc.update("UPDATE ma_event_stream SET replay_floor_sequence = ? WHERE tenant_id = ? AND session_id = ?"
                        + " AND stream_kind = 'SESSION' AND stream_id = ''",
                handoffFirst.throughSequence() + 1L, TENANT, sessionId);
        assertThatThrownBy(() -> readHandoff(sessionId, handoffCursor, 2))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> {
                    assertThat(e.getStatus()).isEqualTo(409);
                    assertThat(e.getCode()).isEqualTo("message_projection_changed");
                });

        // Projection below replay floor returns retryable 503 message_projection_pending on Page 1.
        long covered = jdbc.queryForObject(
                "SELECT covered_sequence FROM ma_event_stream WHERE tenant_id = ? AND session_id = ?"
                        + " AND stream_kind = 'SESSION' AND stream_id = ''",
                Long.class, TENANT, sessionId);
        jdbc.update("UPDATE ma_event_stream SET last_sequence = ?, replay_floor_sequence = ?"
                        + " WHERE tenant_id = ? AND session_id = ? AND stream_kind = 'SESSION' AND stream_id = ''",
                covered + 2L, covered + 1L, TENANT, sessionId);
        assertThatThrownBy(() -> readHandoff(sessionId, null, 2))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> {
                    assertThat(e.getStatus()).isEqualTo(503);
                    assertThat(e.getCode()).isEqualTo("message_projection_pending");
                });

        // Restore valid floor and verify projection_version rebuild invalidates handoff cursor.
        jdbc.update("UPDATE ma_event_stream SET last_sequence = ?, replay_floor_sequence = 0"
                        + " WHERE tenant_id = ? AND session_id = ? AND stream_kind = 'SESSION' AND stream_id = ''",
                covered, TENANT, sessionId);
        MessageHandoffPage fresh = readHandoff(sessionId, null, 2);
        jdbc.update("UPDATE ma_event_stream SET projection_version = projection_version + 1"
                        + " WHERE tenant_id = ? AND session_id = ? AND stream_kind = 'SESSION' AND stream_id = ''",
                TENANT, sessionId);
        assertThatThrownBy(() -> readHandoff(sessionId, fresh.nextCursor(), 2))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> {
                    assertThat(e.getStatus()).isEqualTo(409);
                    assertThat(e.getCode()).isEqualTo("message_projection_changed");
                });
    }

    @Test
    void failsClosedWhenDriftedItemCannotBeSafelyReconstructed() {
        String sessionId = "session-fail-closed";
        String turnId = "turn-gap";
        seedSessionWithHistoricalTurns(sessionId, 3);
        long sourceId = startRunningTurnWithFirstDelta(sessionId, turnId, "Alpha");

        MessageHandoffPage page1 = readHandoff(sessionId, null, 2);
        long through = page1.throughSequence();

        appendHarness(sessionId, turnId, List.of(
                delta(++sourceId, "item.output_text.delta", " Beta")));
        materializeAll(sessionId);

        // Simulate missing event in (through, covered] — rewind must fail closed with 409.
        jdbc.update("DELETE FROM ma_public_event WHERE tenant_id = ? AND session_id = ?"
                        + " AND stream_kind = 'SESSION' AND stream_id = '' AND sequence_id = ?",
                TENANT, sessionId, through + 1L);

        assertThatThrownBy(() -> {
            String cursor = page1.nextCursor();
            while (cursor != null) {
                cursor = readHandoff(sessionId, cursor, 2).nextCursor();
            }
        }).isInstanceOfSatisfying(ManagedAgentException.class, e -> {
            assertThat(e.getStatus()).isEqualTo(409);
            assertThat(e.getCode()).isEqualTo("message_projection_changed");
        });
    }

    @Test
    void rewoundPagesEqualThePagesReadAtTheCut() {
        String sessionId = "session-rewind-equivalence";
        String turnId = "turn-mixed";
        seedSessionWithHistoricalTurns(sessionId, 3);
        long[] sourceId = {startRunningTurnWithFirstDelta(sessionId, turnId, "Think-1", "item.reasoning.delta")};
        appendHarness(sessionId, turnId, List.of(
                delta(++sourceId[0], "item.output_text.delta", "Answer-1"),
                toolEvent(++sourceId[0], "item.tool_call.updated", "call-1", "in_progress",
                        Map.of("name", "run_shell_command", "title", "Run tests")),
                toolEvent(++sourceId[0], "item.tool_result.updated", "call-1", "in_progress",
                        Map.of("result", Map.of("projection_revision", 1, "preview", Map.of("text", "partial")))),
                // Same projection_revision: the projection skips it, so the rewind must too.
                toolEvent(++sourceId[0], "item.tool_result.updated", "call-1", "in_progress",
                        Map.of("result", Map.of("projection_revision", 1, "preview", Map.of("text", "stale")))),
                toolEvent(++sourceId[0], "item.tool_call.updated", "call-2", "in_progress",
                        Map.of("name", "read_file")),
                inputAdded(++sourceId[0], "umsg_steer", "Steer-1")));
        materializeAll(sessionId);

        int drifted = assertRewindMatchesCut(sessionId, () -> {
            appendHarness(sessionId, turnId, List.of(
                    delta(++sourceId[0], "item.output_text.delta", " Answer-2"),
                    toolEvent(++sourceId[0], "item.tool_result.updated", "call-1", "completed",
                            Map.of("result", Map.of("projection_revision", 2, "preview", Map.of("text", "done")))),
                    inputAdded(++sourceId[0], "umsg_steer", "Steer-1 redelivered"),
                    delta(++sourceId[0], "item.reasoning.delta", " Think-2"),
                    terminal(++sourceId[0], "turn.completed", "COMPLETED")));
            materializeAll(sessionId);
        });
        // The assistant message, both tool calls (call-2 only by the settle), and the user input.
        assertThat(drifted).isEqualTo(4);
    }

    @Test
    void flagsATruncatedTailAndFailsClosedPastTheRewindBound() {
        String sessionId = "session-long-tail";
        String turnId = "turn-long";
        seedSessionWithHistoricalTurns(sessionId, 3);
        long sourceId = startRunningTurnWithFirstDelta(sessionId, turnId, "Start");
        List<HarnessEvent> deltas = new ArrayList<>();
        for (int index = 0; index <= MessageHandoffRewind.MAX_REWIND_EVENTS; index++) {
            deltas.add(delta(++sourceId, "item.output_text.delta", "."));
        }
        appendHarness(sessionId, turnId, deltas);

        MessageHandoffPage page1 = readHandoff(sessionId, null, 2);
        assertThat(page1.lastSequence() - page1.coveredSequence())
                .isGreaterThan(MessageHandoffReader.MAX_HANDOFF_TAIL_EVENTS);
        assertThat(page1.unprojectedTail().truncated()).isTrue();
        assertThat(page1.unprojectedTail().eventTypes()).containsExactly("item.output_text.delta");
        assertThat(page1.unprojectedTail().turnIds()).containsExactly(turnId);

        materializeAll(sessionId);
        assertProjectionChanged(() -> readFrom(sessionId, page1.nextCursor()));
    }

    @Test
    void failsClosedWhenTheDriftCrossesAStreamReconciliation() {
        String sessionId = "session-reconciled-drift";
        String turnId = "turn-reconciled";
        seedSessionWithHistoricalTurns(sessionId, 3);
        long sourceId = startRunningTurnWithFirstDelta(sessionId, turnId, "Alpha");
        MessageHandoffPage page1 = readHandoff(sessionId, null, 2);

        appendHarness(sessionId, turnId, List.of(delta(++sourceId, "item.output_text.delta", " Beta")));
        writeTx.executeWithoutResult(status -> store.appendPublicEventIfAbsent(TENANT, sessionId, turnId,
                "stream.reconciled", Map.of(), false, "reconciled:" + sessionId));
        materializeAll(sessionId);

        assertProjectionChanged(() -> readFrom(sessionId, page1.nextCursor()));
    }

    /**
     * Reads every page after Page 1 at the cut, lets {@code drift} commit and materialize
     * events past it, then reads the same pages again with the same cursor: the rewound rows
     * must match the rows read at the cut. Returns how many listed rows drifted.
     */
    private int assertRewindMatchesCut(String sessionId, Runnable drift) {
        MessageHandoffPage page1 = readHandoff(sessionId, null, 2);
        long through = page1.throughSequence();
        List<ItemRecord> atCut = readFrom(sessionId, page1.nextCursor());
        drift.run();
        Integer drifted = jdbc.queryForObject("SELECT COUNT(*) FROM ma_message WHERE tenant_id = ?"
                        + " AND session_id = ? AND first_sequence <= ? AND last_sequence > ?",
                Integer.class, TENANT, sessionId, through, through);
        List<ItemRecord> rewound = readFrom(sessionId, page1.nextCursor());
        assertThat(rewound).allSatisfy(item -> assertThat(item.lastSequence()).isLessThanOrEqualTo(through));
        assertThat(rewound.stream().map(ManagedMessageHandoffTest::visible).toList())
                .isEqualTo(atCut.stream().map(ManagedMessageHandoffTest::visible).toList());
        return drifted;
    }

    private static List<Object> visible(ItemRecord item) {
        return Arrays.asList(item.itemId(), item.type(), item.role(), item.status(), item.attributes(),
                item.firstSequence(), item.content().stream()
                        .map(part -> Arrays.asList(part.partId(), part.type(), part.text()))
                        .toList());
    }

    private List<ItemRecord> readFrom(String sessionId, String cursor) {
        List<ItemRecord> items = new ArrayList<>();
        while (cursor != null) {
            MessageHandoffPage page = readHandoff(sessionId, cursor, 2);
            items.addAll(page.items());
            cursor = page.nextCursor();
        }
        return items;
    }

    private static void assertProjectionChanged(ThrowingCallable read) {
        assertThatThrownBy(read).isInstanceOfSatisfying(ManagedAgentException.class, e -> {
            assertThat(e.getStatus()).isEqualTo(409);
            assertThat(e.getCode()).isEqualTo("message_projection_changed");
        });
    }

    private MessageHandoffPage readHandoff(String sessionId, String cursor, int limit) {
        return readTx.execute(status -> store.findMessageHandoffPage(TENANT, sessionId, cursor, limit));
    }

    private void seedSessionWithHistoricalTurns(String sessionId, int turnCount) {
        long now = clock.millis();
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status,"
                        + " harness_boot_id, harness_event_epoch, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 'qwen-code', 'ACTIVE', 'boot-1', ?, ?, ?)",
                TENANT, sessionId, EPOCH, now, now);
        jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id,"
                        + " last_sequence, covered_sequence, projection_due_at, gmt_modified)"
                        + " VALUES (?, ?, 'SESSION', '', 0, 0, 0, ?)",
                TENANT, sessionId, now);
        for (int index = 1; index <= turnCount; index++) {
            String turnId = "turn-hist-" + index;
            long sourceId = startRunningTurnWithFirstDelta(sessionId, turnId, "History answer " + index);
            appendHarness(sessionId, turnId, List.of(terminal(++sourceId, "turn.completed", "COMPLETED")));
            materializeAll(sessionId);
        }
    }

    private long startRunningTurn(String sessionId, String turnId) {
        long now = clock.millis();
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json,"
                        + " payload_digest, status, harness_event_epoch, dispatch_owner,"
                        + " dispatch_lease_until, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, ?, 'digest', 'RUNNING', ?, ?, ?, ?, ?)",
                TENANT, sessionId, turnId, "prompt-" + sessionId + "-" + turnId,
                "[{\"type\":\"text\",\"text\":\"Prompt for " + turnId + "\"}]",
                EPOCH, OWNER, System.currentTimeMillis() + 3_600_000L, now, now);
        writeTx.executeWithoutResult(status -> store.appendPublicEventIfAbsent(
                TENANT, sessionId, turnId, "turn.accepted",
                Map.of("input", List.of(Map.of("type", "text", "text", "Prompt for " + turnId))),
                false, "accepted:" + sessionId + ":" + turnId));
        materializeAll(sessionId);
        return 0L;
    }

    private long startRunningTurnWithFirstDelta(String sessionId, String turnId, String text) {
        return startRunningTurnWithFirstDelta(sessionId, turnId, text, "item.output_text.delta");
    }

    private long startRunningTurnWithFirstDelta(String sessionId, String turnId, String text, String eventType) {
        long sourceId = startRunningTurn(sessionId, turnId);
        appendHarness(sessionId, turnId, List.of(delta(++sourceId, eventType, text)));
        materializeAll(sessionId);
        return sourceId;
    }

    private void appendHarness(String sessionId, String turnId, List<HarnessEvent> events) {
        writeTx.executeWithoutResult(status -> store.recordHarnessEvents(
                TENANT, sessionId, turnId, OWNER, EPOCH, events));
    }

    private void materializeAll(String sessionId) {
        while (Boolean.TRUE.equals(writeTx.execute(
                status -> store.materializeNextBatch(TENANT, sessionId, 200).advanced()))) {
            // Drain all pending batches.
        }
    }

    private static HarnessEvent delta(long sourceId, String type, String text) {
        return new HarnessEvent(sourceId, "boot-1:" + EPOCH + ":" + sourceId + ":" + UUID.randomUUID(),
                new ProjectedEvent(type, Map.of("text", text), false, null, null, null));
    }

    private static HarnessEvent toolEvent(long sourceId, String type, String callId,
            String status, Map<String, Object> extra) {
        Map<String, Object> data = new LinkedHashMap<>();
        data.put("toolCallId", callId);
        data.put("status", status);
        data.putAll(extra);
        return new HarnessEvent(sourceId, "boot-1:" + EPOCH + ":" + sourceId + ":" + UUID.randomUUID(),
                new ProjectedEvent(type, Map.copyOf(data), false, null, null, null));
    }

    private static HarnessEvent inputAdded(long sourceId, String itemId, String text) {
        return new HarnessEvent(sourceId, "boot-1:" + EPOCH + ":" + sourceId + ":" + UUID.randomUUID(),
                new ProjectedEvent("item.input.added", Map.of("itemId", itemId,
                        "input", List.of(Map.of("type", "text", "text", text))), false, null, null, null));
    }

    private static HarnessEvent terminal(long sourceId, String type, String terminalStatus) {
        return terminal(sourceId, type, terminalStatus, null);
    }

    private static HarnessEvent terminal(long sourceId, String type, String terminalStatus,
            Map<String, Object> usage) {
        return new HarnessEvent(sourceId, "boot-1:" + EPOCH + ":" + sourceId + ":" + UUID.randomUUID(),
                new ProjectedEvent(type, usage == null ? Map.of("stopReason", "end_turn")
                        : Map.of("stopReason", "end_turn", "usage", usage), true, terminalStatus, null, null));
    }

    private static void assertChronologicalIds(List<ItemRecord> history) {
        for (int index = 1; index < history.size(); index++) {
            ItemRecord prev = history.get(index - 1);
            ItemRecord curr = history.get(index);
            boolean ordered = prev.firstSequence() < curr.firstSequence()
                    || (prev.firstSequence() == curr.firstSequence()
                    && prev.itemId().compareTo(curr.itemId()) < 0);
            assertThat(ordered).isTrue();
        }
    }

    private static String assembleAssistantText(List<ItemRecord> history,
            List<EventRecord> suffix, String turnId) {
        StringBuilder out = new StringBuilder();
        for (ItemRecord item : history) {
            if (turnId.equals(item.turnId()) && "assistant".equals(item.role())) {
                for (ItemPartRecord part : item.content()) {
                    if ("output_text".equals(part.type()) && part.text() != null) {
                        out.append(part.text());
                    }
                }
            }
        }
        for (EventRecord event : suffix) {
            if (turnId.equals(event.turnId()) && "item.output_text.delta".equals(event.type())
                    && event.data().get("text") instanceof String text) {
                out.append(text);
            }
        }
        return out.toString();
    }

    private static List<String> assembleChronologicalTranscript(List<ItemRecord> history,
            List<EventRecord> suffix, String turnId) {
        List<String> frames = new ArrayList<>();
        for (ItemRecord item : history) {
            if (!turnId.equals(item.turnId()) || "user".equals(item.role())) {
                continue;
            }
            if ("tool_call".equals(item.type())) {
                frames.add("tool:" + item.attributes().get("toolCallId") + ":" + item.status());
            } else {
                for (ItemPartRecord part : item.content()) {
                    frames.add(part.type() + ":" + part.text());
                }
            }
        }
        for (EventRecord event : suffix) {
            if (!turnId.equals(event.turnId())) {
                continue;
            }
            switch (event.type()) {
                case "item.reasoning.delta" -> frames.add("reasoning:" + event.data().get("text"));
                case "item.output_text.delta" -> frames.add("output_text:" + event.data().get("text"));
                case "item.tool_call.updated", "item.tool_result.updated" ->
                        frames.add("tool:" + event.data().get("toolCallId") + ":" + event.data().get("status"));
                case "turn.completed", "turn.failed", "turn.cancelled" ->
                        frames.add("terminal:" + event.type());
                default -> {
                    // Ignore other event types.
                }
            }
        }
        return frames;
    }

    private static final class MutableClock extends Clock {
        private final AtomicLong millis;

        private MutableClock(long initialMillis) {
            this.millis = new AtomicLong(initialMillis);
        }

        void advanceMillis(long delta) {
            millis.addAndGet(delta);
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
    }
}
