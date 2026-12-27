package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedActivityDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection.TaskProjection;
import com.alibaba.qwen.code.managedagent.contracts.session.EventProjectionStore;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventPage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnPage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnSummary;
import com.alibaba.qwen.code.managedagent.repository.ManagedActionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedActionStore.Action;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.ActivityPage;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.ModelDiagnostics;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.TaskPage;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.TaskRow;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class ManagedTurnTimelineServiceTest {
    private static final String TENANT = "tenant-a";
    private static final String ACTOR = "actor-a";
    private static final String SESSION = "sess-1";
    private static final String MODEL_KEY = "a".repeat(64);
    private static final List<String> FORBIDDEN_INTERNAL_TERMS = List.of(
            "harness", "broker", "worker", "rocketmq", "jdbc", "mysql", "ma_turn");

    private final ManagedAgentService sessions = mock(ManagedAgentService.class);
    private final SessionQueryStore sessionQueries = mock(SessionQueryStore.class);
    private final EventProjectionStore eventStore = mock(EventProjectionStore.class);
    private final ManagedExtensionRecordStore records = mock(ManagedExtensionRecordStore.class);
    private final ManagedActionStore actions = mock(ManagedActionStore.class);
    private final ManagedTurnTimelineService service = new ManagedTurnTimelineService(
            sessions, sessionQueries, eventStore, records, actions);

    @BeforeEach
    void setUpDefaults() {
        SessionRecord session = mock(SessionRecord.class);
        when(session.sessionId()).thenReturn(SESSION);
        when(sessions.requireReadableSession(TENANT, ACTOR, SESSION)).thenReturn(session);
        when(sessionQueries.listTurns(TENANT, SESSION, null, null, ManagedTurnTimelineService.MAX_TURNS))
                .thenReturn(new TurnPage(List.of(), false));
        when(records.findModelDiagnostics(TENANT, SESSION))
                .thenReturn(new ModelDiagnostics(null, null, null, null, null, null, false, List.of()));
        when(records.findActivityStatistics(TENANT, SESSION)).thenReturn(null);
        when(records.listChildRuns(TENANT, SESSION, ManagedTurnTimelineService.MAX_CHILD_TASKS))
                .thenReturn(new TaskPage(List.of(), false));
        when(eventStore.findTranscriptEvents(TENANT, SESSION, null, ManagedTurnTimelineService.MAX_EVENT_SCAN))
                .thenReturn(new EventPage(List.of(), false));
    }

    @Test
    void authorizesBeforeReadingAnyStore() {
        when(sessions.requireReadableSession(TENANT, "stranger", SESSION))
                .thenThrow(new ManagedAgentException(404, "session_not_found", "Session not found"));

        assertThatThrownBy(() -> service.timeline(TENANT, "stranger", SESSION))
                .isInstanceOf(ManagedAgentException.class)
                .hasMessageContaining("Session not found");

        verifyNoInteractions(sessionQueries, eventStore, records, actions);
    }

    @Test
    void returnsNotRecordedWhenSessionHasNoTurnsOrIntervals() {
        JsonNode result = service.timeline(TENANT, ACTOR, SESSION);

        assertThat(result.path("schemaVersion").asInt()).isEqualTo(1);
        assertThat(result.path("sessionId").asText()).isEqualTo(SESSION);
        assertThat(result.path("availability").asText()).isEqualTo("not_recorded");
        assertThat(result.path("coverageReasons")).isEmpty();
        assertThat(result.path("truncated").asBoolean()).isFalse();
        assertThat(result.path("spans")).isEmpty();
        assertThat(result.path("turns")).isEmpty();
    }

    @Test
    void synthesizesCoarseSetupWaitModelAgentAndApprovalIntervalsWithoutInternalLeakage() {
        TurnSummary turn1 = new TurnSummary(SESSION, "turn_1", "COMPLETED", 10_000L, 20_000L, null);
        when(sessionQueries.listTurns(TENANT, SESSION, null, null, ManagedTurnTimelineService.MAX_TURNS))
                .thenReturn(new TurnPage(List.of(turn1), false));

        ObjectNode stats = modelStatistics(false, List.of(
                modelSample("00000000-0000-4000-8000-000000000001", "main", MODEL_KEY, 12_500L, 2_000L),
                modelSample("00000000-0000-4000-8000-000000000002", "compression", MODEL_KEY, 19_000L, 1_000L)),
                "qwen3-coder-plus", false);
        when(records.findModelDiagnostics(TENANT, SESSION))
                .thenReturn(new ModelDiagnostics(null, stats, null, 10L, 19_000L, 10L, false, List.of()));

        TaskRow child = new TaskRow(
                "task_child_01",
                "child_agent",
                new TaskProjection("completed", null, 1L, 15_000L, 15_500L, 17_500L),
                "res-1",
                "child_run",
                "rec-1");
        when(records.listChildRuns(TENANT, SESSION, ManagedTurnTimelineService.MAX_CHILD_TASKS))
                .thenReturn(new TaskPage(List.of(child), false));

        String actionId = "tool_approval_" + "b".repeat(32);
        EventRecord requested = new EventRecord(
                TENANT, SESSION, 1L, "evt-1", null, "action.updated",
                Map.of("actionId", actionId, "state", "requested"), false, "k1", 13_000L);
        EventRecord decided = new EventRecord(
                TENANT, SESSION, 2L, "evt-2", null, "action.updated",
                Map.of("actionId", actionId, "state", "decided"), false, "k2", 14_500L);
        when(eventStore.findTranscriptEvents(TENANT, SESSION, null, ManagedTurnTimelineService.MAX_EVENT_SCAN))
                .thenReturn(new EventPage(List.of(requested, decided), false));

        ObjectNode actionOptions = JsonNodeFactory.instance.objectNode()
                .put("toolName", "run_shell_command")
                .put("turnId", "prompt_1");
        when(actions.find(TENANT, SESSION, actionId))
                .thenReturn(Optional.of(new Action(actionId, "decided", actionOptions, "rcpt-1", "dig-1")));
        when(actions.publicTurnId(TENANT, SESSION, "prompt_1")).thenReturn(Optional.of("turn_1"));

        JsonNode result = service.timeline(TENANT, ACTOR, SESSION);

        assertThat(result.path("schemaVersion").asInt()).isEqualTo(1);
        assertThat(result.path("availability").asText()).isEqualTo("available");
        assertThat(result.path("coverageReasons")).isEmpty();
        assertThat(result.path("truncated").asBoolean()).isFalse();

        // Spans sorted by startMs ASC: setup_wait (10000..10500), model1 (10500..12500),
        // approval_wait (13000..14500), child_agent (15500..17500), model2 (18000..19000).
        JsonNode spans = result.path("spans");
        assertThat(spans).hasSize(5);

        assertThat(spans.get(0).path("id").asText()).isEqualTo("wait:setup:turn_1");
        assertThat(spans.get(0).path("kind").asText()).isEqualTo("wait");
        assertThat(spans.get(0).path("category").asText()).isEqualTo("setup_or_queue");
        assertThat(spans.get(0).path("startMs").asLong()).isEqualTo(10_000L);
        assertThat(spans.get(0).path("endMs").asLong()).isEqualTo(10_500L);
        assertThat(spans.get(0).path("inferred").asBoolean()).isTrue();
        assertThat(spans.get(0).has("label")).isFalse();

        assertThat(spans.get(1).path("kind").asText()).isEqualTo("model");
        assertThat(spans.get(1).path("category").asText()).isEqualTo("model_call");
        assertThat(spans.get(1).path("label").asText()).isEqualTo("qwen3-coder-plus");
        assertThat(spans.get(1).path("turnId").asText()).isEqualTo("turn_1");
        assertThat(spans.get(1).path("startMs").asLong()).isEqualTo(10_500L);
        assertThat(spans.get(1).path("endMs").asLong()).isEqualTo(12_500L);
        assertThat(spans.get(1).path("inferred").asBoolean()).isFalse();

        assertThat(spans.get(2).path("kind").asText()).isEqualTo("wait");
        assertThat(spans.get(2).path("category").asText()).isEqualTo("approval_wait");
        assertThat(spans.get(2).path("label").asText()).isEqualTo("run_shell_command");
        assertThat(spans.get(2).path("startMs").asLong()).isEqualTo(13_000L);
        assertThat(spans.get(2).path("endMs").asLong()).isEqualTo(14_500L);
        assertThat(spans.get(2).path("inferred").asBoolean()).isFalse();

        assertThat(spans.get(3).path("kind").asText()).isEqualTo("agent");
        assertThat(spans.get(3).path("category").asText()).isEqualTo("child_agent");
        assertThat(spans.get(3).path("agentId").asText()).isEqualTo("task_child_01");
        assertThat(spans.get(3).path("startMs").asLong()).isEqualTo(15_500L);
        assertThat(spans.get(3).path("endMs").asLong()).isEqualTo(17_500L);

        assertThat(spans.get(4).path("kind").asText()).isEqualTo("model");
        assertThat(spans.get(4).path("category").asText()).isEqualTo("model_compression");
        assertThat(spans.get(4).path("startMs").asLong()).isEqualTo(18_000L);
        assertThat(spans.get(4).path("endMs").asLong()).isEqualTo(19_000L);

        // Turn summary: wall=10000, setupWait=500, approvalWait=1500, work=2000+2000+1000=5000.
        JsonNode turns = result.path("turns");
        assertThat(turns).hasSize(1);
        JsonNode summary = turns.get(0);
        assertThat(summary.path("turnId").asText()).isEqualTo("turn_1");
        assertThat(summary.path("status").asText()).isEqualTo("COMPLETED");
        assertThat(summary.path("wallMs").asLong()).isEqualTo(10_000L);
        assertThat(summary.path("setupWaitMs").asLong()).isEqualTo(500L);
        assertThat(summary.path("approvalWaitMs").asLong()).isEqualTo(1_500L);
        assertThat(summary.path("workMs").asLong()).isEqualTo(5_000L);

        // Never leak raw 64-hex model key or internal architecture names.
        String serialized = result.toString();
        assertThat(serialized).doesNotContain(MODEL_KEY);
        String lowered = serialized.toLowerCase();
        for (String forbidden : FORBIDDEN_INTERNAL_TERMS) {
            assertThat(lowered).doesNotContain(forbidden);
        }
    }

    @Test
    void skipsToolSpansHonestlyWhenOnlyRequestedAtAndDurationExist() {
        TurnSummary turn = new TurnSummary(SESSION, "turn_1", "COMPLETED", 1_000L, 5_000L, null);
        when(sessionQueries.listTurns(TENANT, SESSION, null, null, ManagedTurnTimelineService.MAX_TURNS))
                .thenReturn(new TurnPage(List.of(turn), false));

        ObjectNode activityStats = JsonNodeFactory.instance.objectNode().put("readiness", "ready");
        activityStats.putObject("tools").put("requested", 1L);
        when(records.findActivityStatistics(TENANT, SESSION)).thenReturn(activityStats);
        when(records.diagnosticCommittedSequence(TENANT, SESSION)).thenReturn("42");

        // Current persisted tool activity fact only has requestedAt + measurements.executionDurationMs.
        ObjectNode toolFact = JsonNodeFactory.instance.objectNode()
                .put("invocationId", "c".repeat(64))
                .put("toolName", "read_file")
                .put("requestedAt", 2_000L);
        toolFact.putObject("measurements").put("executionDurationMs", "350");
        when(records.listActivity(eq(TENANT), eq(SESSION), eq(ManagedActivityDiagnostics.TOOLS),
                eq(42L), isNull(), isNull(), anyInt()))
                .thenReturn(new ActivityPage(List.of(toolFact), false, false, 2_000L, "c".repeat(64)));

        JsonNode result = service.timeline(TENANT, ACTOR, SESSION);

        assertThat(result.path("availability").asText()).isEqualTo("partial");
        List<String> reasons = new ArrayList<>();
        result.path("coverageReasons").forEach(n -> reasons.add(n.asText()));
        assertThat(reasons).containsExactly("tool_timestamps_unavailable");
        // No fabricated tool interval.
        assertThat(result.path("spans")).isEmpty();
        // Without observed work spans, workMs and setupWaitMs stay null (never fabricated 0).
        JsonNode turnSummary = result.path("turns").get(0);
        assertThat(turnSummary.path("wallMs").asLong()).isEqualTo(4_000L);
        assertThat(turnSummary.path("setupWaitMs").isNull()).isTrue();
        assertThat(turnSummary.path("workMs").isNull()).isTrue();
    }

    @Test
    void emitsToolSpansWhenExplicitStartAndEndTimestampsArePersisted() {
        TurnSummary turn = new TurnSummary(SESSION, "turn_1", "COMPLETED", 1_000L, 5_000L, null);
        when(sessionQueries.listTurns(TENANT, SESSION, null, null, ManagedTurnTimelineService.MAX_TURNS))
                .thenReturn(new TurnPage(List.of(turn), false));

        ObjectNode activityStats = JsonNodeFactory.instance.objectNode().put("readiness", "ready");
        activityStats.putObject("tools").put("requested", 1L);
        when(records.findActivityStatistics(TENANT, SESSION)).thenReturn(activityStats);
        when(records.diagnosticCommittedSequence(TENANT, SESSION)).thenReturn("42");

        ObjectNode toolFact = JsonNodeFactory.instance.objectNode()
                .put("invocationId", "d".repeat(64))
                .put("toolName", "read_file")
                .put("executionStartedAt", 2_000L)
                .put("executionCompletedAt", 2_600L);
        when(records.listActivity(eq(TENANT), eq(SESSION), eq(ManagedActivityDiagnostics.TOOLS),
                anyLong(), isNull(), isNull(), anyInt()))
                .thenReturn(new ActivityPage(List.of(toolFact), false, false, 2_000L, "d".repeat(64)));

        JsonNode result = service.timeline(TENANT, ACTOR, SESSION);

        assertThat(result.path("availability").asText()).isEqualTo("available");
        assertThat(result.path("spans")).hasSize(2); // setup_wait + tool
        JsonNode toolSpan = result.path("spans").get(1);
        assertThat(toolSpan.path("kind").asText()).isEqualTo("tool");
        assertThat(toolSpan.path("category").asText()).isEqualTo("tool_call");
        assertThat(toolSpan.path("label").asText()).isEqualTo("read_file");
        assertThat(toolSpan.path("startMs").asLong()).isEqualTo(2_000L);
        assertThat(toolSpan.path("endMs").asLong()).isEqualTo(2_600L);
        assertThat(toolSpan.path("turnId").asText()).isEqualTo("turn_1");
    }

    @Test
    void guardsAgainstTruncatedModelSamplesAndNeverFabricatesSetupWait() {
        // Older turn starts at 1_000, but retained model samples were truncated and only start at 5_000.
        TurnSummary olderTurn = new TurnSummary(SESSION, "turn_1", "COMPLETED", 1_000L, 8_000L, null);
        TurnSummary newerTurn = new TurnSummary(SESSION, "turn_2", "COMPLETED", 10_000L, 12_000L, null);
        when(sessionQueries.listTurns(TENANT, SESSION, null, null, ManagedTurnTimelineService.MAX_TURNS))
                .thenReturn(new TurnPage(List.of(newerTurn, olderTurn), false));

        ObjectNode stats = modelStatistics(true, List.of(
                modelSample("00000000-0000-4000-8000-000000000010", "main", MODEL_KEY, 6_000L, 1_000L),
                modelSample("00000000-0000-4000-8000-000000000011", "main", MODEL_KEY, 11_500L, 1_000L)),
                "qwen3-coder-plus", false);
        when(records.findModelDiagnostics(TENANT, SESSION))
                .thenReturn(new ModelDiagnostics(null, stats, null, 20L, 11_500L, 20L, false, List.of()));

        JsonNode result = service.timeline(TENANT, ACTOR, SESSION);

        assertThat(result.path("truncated").asBoolean()).isTrue();
        assertThat(result.path("availability").asText()).isEqualTo("partial");

        // Older turn cannot infer setupWaitMs or workMs because earlier model calls may have been evicted.
        JsonNode olderSummary = result.path("turns").get(0);
        assertThat(olderSummary.path("turnId").asText()).isEqualTo("turn_1");
        assertThat(olderSummary.path("wallMs").asLong()).isEqualTo(7_000L);
        assertThat(olderSummary.path("setupWaitMs").isNull()).isTrue();
        assertThat(olderSummary.path("workMs").isNull()).isTrue();

        // Newer turn starts strictly after earliest retained sample (10_000 > 5_000), so its setup wait is valid.
        JsonNode newerSummary = result.path("turns").get(1);
        assertThat(newerSummary.path("turnId").asText()).isEqualTo("turn_2");
        assertThat(newerSummary.path("setupWaitMs").asLong()).isEqualTo(500L);
        assertThat(newerSummary.path("workMs").asLong()).isEqualTo(1_000L);

        // Only turn_2 should get a setup_or_queue wait span.
        List<String> spanIds = new ArrayList<>();
        result.path("spans").forEach(span -> spanIds.add(span.path("id").asText()));
        assertThat(spanIds).contains("wait:setup:turn_2").doesNotContain("wait:setup:turn_1");
    }

    @Test
    void leavesOpenApprovalAndInProgressTurnUnfabricated() {
        TurnSummary running = new TurnSummary(SESSION, "turn_open", "RUNNING", 5_000L, null, null);
        when(sessionQueries.listTurns(TENANT, SESSION, null, null, ManagedTurnTimelineService.MAX_TURNS))
                .thenReturn(new TurnPage(List.of(running), false));

        String actionId = "tool_approval_" + "e".repeat(32);
        EventRecord requested = new EventRecord(
                TENANT, SESSION, 1L, "evt-1", null, "action.updated",
                Map.of("actionId", actionId, "state", "requested"), false, "k1", 6_000L);
        when(eventStore.findTranscriptEvents(TENANT, SESSION, null, ManagedTurnTimelineService.MAX_EVENT_SCAN))
                .thenReturn(new EventPage(List.of(requested), false));
        when(actions.find(TENANT, SESSION, actionId)).thenReturn(Optional.empty());

        JsonNode result = service.timeline(TENANT, ACTOR, SESSION);

        assertThat(result.path("availability").asText()).isEqualTo("partial");
        assertThat(result.path("spans")).isEmpty();
        List<String> reasons = new ArrayList<>();
        result.path("coverageReasons").forEach(n -> reasons.add(n.asText()));
        assertThat(reasons).contains("approval_wait_in_progress");

        JsonNode summary = result.path("turns").get(0);
        assertThat(summary.path("completedAt").isNull()).isTrue();
        assertThat(summary.path("wallMs").isNull()).isTrue();
        assertThat(summary.path("setupWaitMs").isNull()).isTrue();
        assertThat(summary.path("approvalWaitMs").isNull()).isTrue();
        assertThat(summary.path("workMs").isNull()).isTrue();
    }

    @Test
    void boundsOutputToMax200SpansAndFiltersInvertedTimestamps() {
        List<TurnSummary> turns = new ArrayList<>();
        List<ObjectNode> samples = new ArrayList<>();
        List<TaskRow> tasks = new ArrayList<>();
        List<EventRecord> events = new ArrayList<>();

        // 1 invalid inverted turn + 1 valid turn
        turns.add(new TurnSummary(SESSION, "turn_bad", "COMPLETED", 20_000L, 10_000L, null));
        turns.add(new TurnSummary(SESSION, "turn_ok", "COMPLETED", 1_000L, 500_000L, null));

        // 120 valid model samples + 1 zero-duration sample (filtered)
        for (int i = 0; i < 120; i++) {
            samples.add(modelSample(UUID.randomUUID().toString(), "main", MODEL_KEY,
                    10_000L + (i * 1_000L) + 500L, 500L));
        }
        samples.add(modelSample(UUID.randomUUID().toString(), "main", MODEL_KEY, 15_000L, 0L));

        // 50 valid child tasks + 1 inverted child task (filtered)
        for (int i = 0; i < 50; i++) {
            long start = 200_000L + (i * 1_000L);
            tasks.add(new TaskRow("task_" + i, "child_agent",
                    new TaskProjection("completed", null, 1L, start, start + 100L, start + 600L),
                    "r-" + i, "child_run", "rec-" + i));
        }
        tasks.add(new TaskRow("task_bad", "child_agent",
                new TaskProjection("completed", null, 1L, 100L, 500L, 400L),
                "r-bad", "child_run", "rec-bad"));

        // 40 valid resolved approval waits => total valid spans = 120 + 50 + 40 + 1 (setup) = 211 > 200.
        for (int i = 0; i < 40; i++) {
            String aid = "tool_approval_" + String.format("%032x", i);
            long start = 300_000L + (i * 1_000L);
            events.add(new EventRecord(TENANT, SESSION, (i * 2L) + 1L, "e-req-" + i, null, "action.updated",
                    Map.of("actionId", aid, "state", "requested"), false, "req-" + i, start));
            events.add(new EventRecord(TENANT, SESSION, (i * 2L) + 2L, "e-res-" + i, null, "action.updated",
                    Map.of("actionId", aid, "state", "decided"), false, "res-" + i, start + 300L));
        }

        when(sessionQueries.listTurns(TENANT, SESSION, null, null, ManagedTurnTimelineService.MAX_TURNS))
                .thenReturn(new TurnPage(turns, false));
        when(records.findModelDiagnostics(TENANT, SESSION))
                .thenReturn(new ModelDiagnostics(null, modelStatistics(false, samples, null, false),
                        null, 100L, 400_000L, 100L, false, List.of()));
        when(records.listChildRuns(TENANT, SESSION, ManagedTurnTimelineService.MAX_CHILD_TASKS))
                .thenReturn(new TaskPage(tasks, false));
        when(eventStore.findTranscriptEvents(TENANT, SESSION, null, ManagedTurnTimelineService.MAX_EVENT_SCAN))
                .thenReturn(new EventPage(events, false));
        when(actions.find(eq(TENANT), eq(SESSION), org.mockito.ArgumentMatchers.anyString()))
                .thenReturn(Optional.empty());

        JsonNode result = service.timeline(TENANT, ACTOR, SESSION);

        assertThat(result.path("truncated").asBoolean()).isTrue();
        JsonNode spans = result.path("spans");
        assertThat(spans).hasSize(ManagedTurnTimelineService.MAX_SPANS);

        long previousStart = -1L;
        for (JsonNode span : spans) {
            long start = span.path("startMs").asLong();
            long end = span.path("endMs").asLong();
            assertThat(start).isGreaterThanOrEqualTo(previousStart);
            assertThat(end).isGreaterThan(start);
            assertThat(span.has("label")).isFalse();
            previousStart = start;
        }

        List<String> reasons = new ArrayList<>();
        result.path("coverageReasons").forEach(n -> reasons.add(n.asText()));
        assertThat(reasons).contains("spans_truncated", "model_timestamps_incomplete",
                "agent_timestamps_incomplete", "turn_timestamps_incomplete");
    }

    @Test
    void reportsRebuildingActivityAndOrphanApprovalResolutionAsPartial() {
        TurnSummary turn = new TurnSummary(SESSION, "turn_1", "COMPLETED", 1_000L, 5_000L, null);
        when(sessionQueries.listTurns(TENANT, SESSION, null, null, ManagedTurnTimelineService.MAX_TURNS))
                .thenReturn(new TurnPage(List.of(turn), false));
        when(records.findActivityStatistics(TENANT, SESSION))
                .thenReturn(JsonNodeFactory.instance.objectNode().put("readiness", "rebuilding"));
        EventRecord orphanResolved = new EventRecord(
                TENANT, SESSION, 1L, "evt-1", null, "action.updated",
                Map.of("actionId", "tool_approval_" + "f".repeat(32), "state", "decided"), false, "k1", 3_000L);
        when(eventStore.findTranscriptEvents(TENANT, SESSION, null, ManagedTurnTimelineService.MAX_EVENT_SCAN))
                .thenReturn(new EventPage(List.of(orphanResolved), false));

        JsonNode result = service.timeline(TENANT, ACTOR, SESSION);

        assertThat(result.path("availability").asText()).isEqualTo("partial");
        List<String> reasons = new ArrayList<>();
        result.path("coverageReasons").forEach(n -> reasons.add(n.asText()));
        assertThat(reasons).contains("tool_activity_rebuilding", "approval_timestamps_incomplete");
        assertThat(result.path("turns").get(0).path("approvalWaitMs").isNull()).isTrue();
    }

    @Test
    void projectsModelHookAndWorkflowChildRunWithNullLabel() {
        TurnSummary turn = new TurnSummary(SESSION, "turn_1", "COMPLETED", 10_000L, 16_000L, null);
        when(sessionQueries.listTurns(TENANT, SESSION, null, null, ManagedTurnTimelineService.MAX_TURNS))
                .thenReturn(new TurnPage(List.of(turn), false));

        ObjectNode stats = modelStatistics(false, List.of(
                modelSample("exec-hook", "hook", MODEL_KEY, 12_000L, 1_000L)), "qwen3-coder-plus", false);
        when(records.findModelDiagnostics(TENANT, SESSION))
                .thenReturn(new ModelDiagnostics(null, stats, null, 10L, 12_000L, 10L, false, List.of()));

        TaskRow workflowTask = new TaskRow(
                "task_wf",
                "workflow",
                new TaskProjection("completed", null, 1L, 13_000L, 13_000L, 15_000L),
                "res-wf",
                "child_run",
                "wf-1");
        when(records.listChildRuns(TENANT, SESSION, ManagedTurnTimelineService.MAX_CHILD_TASKS))
                .thenReturn(new TaskPage(List.of(workflowTask), false));

        JsonNode result = service.timeline(TENANT, ACTOR, SESSION);
        assertThat(result.path("availability").asText()).isEqualTo("available");

        Map<String, JsonNode> spansById = new LinkedHashMap<>();
        result.path("spans").forEach(span -> spansById.put(span.path("id").asText(), span));

        JsonNode hookSpan = spansById.get("model:exec-hook");
        assertThat(hookSpan).isNotNull();
        assertThat(hookSpan.path("kind").asText()).isEqualTo("model");
        assertThat(hookSpan.path("category").asText()).isEqualTo("model_hook");
        assertThat(hookSpan.path("label").asText()).isEqualTo("qwen3-coder-plus");

        JsonNode workflowSpan = spansById.get("agent:task_wf");
        assertThat(workflowSpan).isNotNull();
        assertThat(workflowSpan.path("kind").asText()).isEqualTo("agent");
        assertThat(workflowSpan.path("category").asText()).isEqualTo("workflow");
        assertThat(workflowSpan.has("label")).isFalse();
        assertThat(workflowSpan.path("agentId").asText()).isEqualTo("task_wf");

        JsonNode turnSummary = result.path("turns").get(0);
        assertThat(turnSummary.path("setupWaitMs").asLong()).isEqualTo(1_000L);
        assertThat(turnSummary.path("workMs").asLong()).isEqualTo(3_000L);
        assertThat(turnSummary.path("approvalWaitMs").isIntegralNumber()).isTrue();
        assertThat(turnSummary.path("approvalWaitMs").asLong()).isZero();
    }

    @Test
    void marksApprovalEventsTruncatedFailClosedWhenEarliestEventTimestampMissing() {
        TurnSummary turn = new TurnSummary(SESSION, "turn_1", "COMPLETED", 10_000L, 15_000L, null);
        when(sessionQueries.listTurns(TENANT, SESSION, null, null, ManagedTurnTimelineService.MAX_TURNS))
                .thenReturn(new TurnPage(List.of(turn), false));
        when(eventStore.findTranscriptEvents(TENANT, SESSION, null, ManagedTurnTimelineService.MAX_EVENT_SCAN))
                .thenReturn(new EventPage(List.of(
                        new EventRecord(TENANT, SESSION, 1L, "ev-bad", null, "action.updated",
                                Map.of("actionId", "act-1", "state", "requested"), false, "k-bad", -1L)),
                        true));

        JsonNode result = service.timeline(TENANT, ACTOR, SESSION);
        assertThat(result.path("availability").asText()).isEqualTo("partial");
        assertThat(result.path("truncated").asBoolean()).isTrue();
        List<String> reasons = new ArrayList<>();
        result.path("coverageReasons").forEach(n -> reasons.add(n.asText()));
        assertThat(reasons).contains("approval_events_truncated");
        assertThat(result.path("turns").get(0).path("approvalWaitMs").isNull()).isTrue();
    }

    @Test
    void propagatesTimingModelCoverageGapsWithoutDegradingCleanSubsequentTurns() {
        TurnSummary turn1 = new TurnSummary(SESSION, "turn_1", "COMPLETED", 10_000L, 15_000L, null);
        TurnSummary turn2 = new TurnSummary(SESSION, "turn_2", "COMPLETED", 20_000L, 25_000L, null);
        when(sessionQueries.listTurns(TENANT, SESSION, null, null, ManagedTurnTimelineService.MAX_TURNS))
                .thenReturn(new TurnPage(List.of(turn1, turn2), false));

        // Context-only stale=true and token-only missing_usage must NOT degrade model timeline summaries.
        ObjectNode freshStats = modelStatistics(false, List.of(
                modelSample("exec-fresh", "main", MODEL_KEY, 13_000L, 1_500L),
                modelSample("exec-fresh-2", "main", MODEL_KEY, 23_000L, 1_500L)), "qwen3-coder-plus", false);
        freshStats.putObject("coverage").putArray("gaps").add("missing_usage");
        when(records.findModelDiagnostics(TENANT, SESSION))
                .thenReturn(new ModelDiagnostics(null, freshStats, null, 10L, 23_000L, 10L, true,
                        List.of("missing_usage")));

        JsonNode freshResult = service.timeline(TENANT, ACTOR, SESSION);
        assertThat(freshResult.path("availability").asText()).isEqualTo("available");
        assertThat(freshResult.path("coverageReasons")).isEmpty();
        assertThat(freshResult.path("turns").get(0).path("setupWaitMs").asLong()).isEqualTo(1_500L);
        assertThat(freshResult.path("turns").get(1).path("setupWaitMs").asLong()).isEqualTo(1_500L);

        // Sticky session-level legacy_history degrades response availability to partial while
        // preserving inferred setup/work summaries for clean subsequent turns with intact samples.
        ObjectNode legacyStats = modelStatistics(false, List.of(
                modelSample("exec-2", "main", MODEL_KEY, 23_000L, 1_500L)), "qwen3-coder-plus", false);
        legacyStats.putObject("coverage").putArray("gaps").add("legacy_history");
        when(records.findModelDiagnostics(TENANT, SESSION))
                .thenReturn(new ModelDiagnostics(null, legacyStats, null, 10L, 23_000L, 10L, false,
                        List.of("legacy_history")));

        JsonNode legacyResult = service.timeline(TENANT, ACTOR, SESSION);
        assertThat(legacyResult.path("availability").asText()).isEqualTo("partial");
        List<String> legacyReasons = new ArrayList<>();
        legacyResult.path("coverageReasons").forEach(n -> legacyReasons.add(n.asText()));
        assertThat(legacyReasons).contains("legacy_history");

        JsonNode legacyTurn1 = legacyResult.path("turns").get(0);
        assertThat(legacyTurn1.path("setupWaitMs").isNull()).isTrue();
        assertThat(legacyTurn1.path("workMs").isNull()).isTrue();

        JsonNode cleanTurn2 = legacyResult.path("turns").get(1);
        assertThat(cleanTurn2.path("setupWaitMs").asLong()).isEqualTo(1_500L);
        assertThat(cleanTurn2.path("workMs").asLong()).isEqualTo(1_500L);
        List<String> spanIds = new ArrayList<>();
        legacyResult.path("spans").forEach(s -> spanIds.add(s.path("id").asText()));
        assertThat(spanIds).contains("wait:setup:turn_2");

        // When model statistics payload itself is missing with coverage gaps, suppress summaries fail-closed.
        when(records.findModelDiagnostics(TENANT, SESSION))
                .thenReturn(new ModelDiagnostics(null, null, null, 10L, 23_000L, 10L, false,
                        List.of("model_projection_gap")));
        JsonNode unavailableResult = service.timeline(TENANT, ACTOR, SESSION);
        assertThat(unavailableResult.path("availability").asText()).isEqualTo("partial");
        assertThat(unavailableResult.path("turns").get(1).path("setupWaitMs").isNull()).isTrue();
        assertThat(unavailableResult.path("turns").get(1).path("workMs").isNull()).isTrue();
    }

    @Test
    void marksUnattributedIntersectingApprovalAsPartialAndNullsApprovalWaitMs() {
        TurnSummary turn = new TurnSummary(SESSION, "turn_1", "FAILED", 10_000L, 15_000L, null);
        when(sessionQueries.listTurns(TENANT, SESSION, null, null, ManagedTurnTimelineService.MAX_TURNS))
                .thenReturn(new TurnPage(List.of(turn), false));

        // Approval requested inside turn_1 but expired after turn_1.completedAt with no turnId lookup.
        String actionId = "tool_approval_" + "b".repeat(32);
        EventRecord requested = new EventRecord(
                TENANT, SESSION, 1L, "evt-1", null, "action.updated",
                Map.of("actionId", actionId, "state", "requested"), false, "k1", 12_000L);
        EventRecord expired = new EventRecord(
                TENANT, SESSION, 2L, "evt-2", null, "action.updated",
                Map.of("actionId", actionId, "state", "expired"), false, "k2", 18_000L);
        when(eventStore.findTranscriptEvents(TENANT, SESSION, null, ManagedTurnTimelineService.MAX_EVENT_SCAN))
                .thenReturn(new EventPage(List.of(requested, expired), false));
        when(actions.find(TENANT, SESSION, actionId)).thenReturn(Optional.empty());

        JsonNode result = service.timeline(TENANT, ACTOR, SESSION);
        assertThat(result.path("availability").asText()).isEqualTo("partial");
        List<String> reasons = new ArrayList<>();
        result.path("coverageReasons").forEach(n -> reasons.add(n.asText()));
        assertThat(reasons).contains("spans_unattributed");
        assertThat(result.path("turns").get(0).path("approvalWaitMs").isNull()).isTrue();
    }

    @Test
    void truncatesLongLabelsWithoutSplittingUtf16SurrogatePairs() throws Exception {
        TurnSummary turn = new TurnSummary(SESSION, "turn_1", "COMPLETED", 10_000L, 15_000L, null);
        when(sessionQueries.listTurns(TENANT, SESSION, null, null, ManagedTurnTimelineService.MAX_TURNS))
                .thenReturn(new TurnPage(List.of(turn), false));

        // 127 ASCII chars + one astral emoji (2 UTF-16 code units) places the high surrogate at index 127.
        String astralToolName = "a".repeat(127) + "\uD83D\uDE80" + "tail";
        String actionId = "tool_approval_" + "c".repeat(32);
        EventRecord requested = new EventRecord(
                TENANT, SESSION, 1L, "evt-1", null, "action.updated",
                Map.of("actionId", actionId, "state", "requested"),
                false, "k1", 11_000L);
        EventRecord decided = new EventRecord(
                TENANT, SESSION, 2L, "evt-2", null, "action.updated",
                Map.of("actionId", actionId, "state", "decided"),
                false, "k2", 12_000L);
        when(eventStore.findTranscriptEvents(TENANT, SESSION, null, ManagedTurnTimelineService.MAX_EVENT_SCAN))
                .thenReturn(new EventPage(List.of(requested, decided), false));
        ObjectNode actionOptions = JsonNodeFactory.instance.objectNode()
                .put("toolName", astralToolName)
                .put("turnId", "prompt_surrogate");
        when(actions.find(TENANT, SESSION, actionId))
                .thenReturn(Optional.of(new Action(actionId, "decided", actionOptions, "rcpt-s", "dig-s")));
        when(actions.publicTurnId(TENANT, SESSION, "prompt_surrogate")).thenReturn(Optional.of("turn_1"));

        JsonNode result = service.timeline(TENANT, ACTOR, SESSION);
        JsonNode approvalSpan = null;
        for (JsonNode span : result.path("spans")) {
            if (("wait:approval:" + actionId).equals(span.path("id").asText())) {
                approvalSpan = span;
                break;
            }
        }
        assertThat(approvalSpan).isNotNull();
        String label = approvalSpan.path("label").asText();
        assertThat(label).isEqualTo("a".repeat(127));
        assertThat(Character.isHighSurrogate(label.charAt(label.length() - 1))).isFalse();
        String serialized = new com.fasterxml.jackson.databind.ObjectMapper().writeValueAsString(result);
        assertThat(serialized).contains("a".repeat(127));
    }

    @Test
    void treatsSameMillisecondEarliestEventAsApprovalTruncationBoundary() {
        TurnSummary turn = new TurnSummary(SESSION, "turn_1", "COMPLETED", 1_000L, 5_000L, null);
        when(sessionQueries.listTurns(TENANT, SESSION, null, null, ManagedTurnTimelineService.MAX_TURNS))
                .thenReturn(new TurnPage(List.of(turn), false));

        String actionId = "tool_approval_" + "a".repeat(32);
        EventRecord requested = new EventRecord(
                TENANT, SESSION, 1L, "evt-1", null, "action.updated",
                Map.of("actionId", actionId, "state", "requested"), false, "k1", 1_000L);
        EventRecord decided = new EventRecord(
                TENANT, SESSION, 2L, "evt-2", null, "action.updated",
                Map.of("actionId", actionId, "state", "decided"), false, "k2", 2_000L);
        when(eventStore.findTranscriptEvents(TENANT, SESSION, null, ManagedTurnTimelineService.MAX_EVENT_SCAN))
                .thenReturn(new EventPage(List.of(requested, decided), true));
        when(actions.find(TENANT, SESSION, actionId)).thenReturn(Optional.empty());

        JsonNode result = service.timeline(TENANT, ACTOR, SESSION);

        assertThat(result.path("availability").asText()).isEqualTo("partial");
        List<String> reasons = new ArrayList<>();
        result.path("coverageReasons").forEach(n -> reasons.add(n.asText()));
        assertThat(reasons).contains("approval_events_truncated");
        assertThat(result.path("spans")).hasSize(1);
        assertThat(result.path("turns").get(0).path("approvalWaitMs").isNull()).isTrue();
    }

    @Test
    void ignoresZeroOverlapSpanAtCompletionBoundaryForSetupWait() {
        TurnSummary turn = new TurnSummary(SESSION, "turn_1", "COMPLETED", 1_000L, 5_000L, null);
        when(sessionQueries.listTurns(TENANT, SESSION, null, null, ManagedTurnTimelineService.MAX_TURNS))
                .thenReturn(new TurnPage(List.of(turn), false));

        String actionId = "tool_approval_" + "c".repeat(32);
        EventRecord requested = new EventRecord(
                TENANT, SESSION, 1L, "evt-1", null, "action.updated",
                Map.of("actionId", actionId, "state", "requested"), false, "k1", 5_000L);
        EventRecord decided = new EventRecord(
                TENANT, SESSION, 2L, "evt-2", null, "action.updated",
                Map.of("actionId", actionId, "state", "decided"), false, "k2", 6_000L);
        when(eventStore.findTranscriptEvents(TENANT, SESSION, null, ManagedTurnTimelineService.MAX_EVENT_SCAN))
                .thenReturn(new EventPage(List.of(requested, decided), false));
        ObjectNode actionOptions = JsonNodeFactory.instance.objectNode()
                .put("toolName", "run_shell_command")
                .put("turnId", "prompt_1");
        when(actions.find(TENANT, SESSION, actionId))
                .thenReturn(Optional.of(new Action(actionId, "decided", actionOptions, "rcpt-1", "dig-1")));
        when(actions.publicTurnId(TENANT, SESSION, "prompt_1")).thenReturn(Optional.of("turn_1"));

        JsonNode result = service.timeline(TENANT, ACTOR, SESSION);

        assertThat(result.path("turns").get(0).path("setupWaitMs").isNull()).isTrue();
        List<String> spanIds = new ArrayList<>();
        result.path("spans").forEach(span -> spanIds.add(span.path("id").asText()));
        assertThat(spanIds).doesNotContain("wait:setup:turn_1");
    }

    private static ObjectNode modelStatistics(
            boolean samplesTruncated,
            List<ObjectNode> recentSamples,
            String modelName,
            boolean nameTruncated) {
        ObjectNode stats = JsonNodeFactory.instance.objectNode()
                .put("version", 1)
                .put("samplesTruncated", samplesTruncated);
        ArrayNode models = stats.putArray("models");
        ObjectNode model = models.addObject()
                .put("key", MODEL_KEY)
                .put("nameTruncated", nameTruncated);
        if (modelName == null) {
            model.putNull("name");
        } else {
            model.put("name", modelName);
        }
        ArrayNode recent = stats.putArray("recent");
        recentSamples.forEach(recent::add);
        return stats;
    }

    private static ObjectNode modelSample(
            String executionId,
            String source,
            String modelKey,
            long at,
            long durationMs) {
        return JsonNodeFactory.instance.objectNode()
                .put("executionId", executionId)
                .put("source", source)
                .put("modelKey", modelKey)
                .put("at", at)
                .put("outcome", "success")
                .put("durationMs", durationMs);
    }
}
