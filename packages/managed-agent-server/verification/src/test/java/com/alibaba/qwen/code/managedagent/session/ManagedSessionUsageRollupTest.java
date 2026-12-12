package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedActivityDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection.TaskProjection;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionAdmissionStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.ModelDiagnostics;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.TaskRow;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.TaskTarget;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class ManagedSessionUsageRollupTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final ManagedAgentService sessions = mock(ManagedAgentService.class);
    private final ManagedExtensionRecordStore records = mock(ManagedExtensionRecordStore.class);
    private final SessionAdmissionStore lineage = mock(SessionAdmissionStore.class);
    private final ManagedSessionDiagnosticsService service = new ManagedSessionDiagnosticsService(sessions, records, lineage);
    private ObjectNode empty;

    @BeforeEach
    void setup() throws IOException {
        empty = (ObjectNode) JSON.readTree(VerificationFixtures.moduleRoot()
                .resolve("../core/src/managed-runtime/contracts/managed-model-statistics-v1.fixtures.json").toFile())
                .at("/valid/0/body/statistics");
        session("root", 10);
    }

    @Test
    void optInOnlyAndBothKindsWithOwnTokensRatherThanSubtreeTokens() {
        assertThat(service.statistics("t", "a", "root").has("rollup")).isFalse();
        verify(records, never()).listUsageTasks(eq("t"), anyString(), anyInt());
        verifyNoInteractions(lineage);
        session("child", 20);
        session("grand", 30);
        tasks("root", link("root", "child", "w", "workflow", 1, 100L));
        tasks("child", link("child", "grand", "g", "child_agent", 2, 60L));
        JsonNode rollup = models();
        assertThat(rollup.path("availability").asText()).isEqualTo("available");
        assertThat(rollup.at("/statistics/totals/tokens/total").asLong()).isEqualTo(60);
        assertThat(rollup.at("/statistics/sources/main/tokens/total").asLong()).isEqualTo(60);
        assertThat(rollup.at("/statistics/models/0/metrics/tokens/total").asLong()).isEqualTo(60);
        assertThat(rollup.at("/statistics").has("rawOutputTokensTotal")).isFalse();
        assertThat(rollup.at("/sources/0/type").asText()).isEqualTo("workflow");
        assertThat(rollup.at("/sources/0/tokens/total").asLong()).isEqualTo(20);
        assertThat(rollup.at("/sources/1/depth").asInt()).isEqualTo(2);
        assertThat(rollup.at("/sources/1/tokens/total").asLong()).isEqualTo(30);
        verify(sessions).requireReadableSession("t", "a", "grand");
    }

    @Test
    void skipsBadDepthWrongRunAndDeniedChildWithoutLeakingOrPoisoningLaterValidLink() {
        session("valid", 7);
        tasks("root", link("root", "valid", "wrong", "workflow", 1, 20L),
                link("root", "valid", "right", "workflow", 1, 20L),
                link("root", "private", "denied", "child_agent", 1, 20L),
                link("root", "hidden", "depth", "child_agent", 1, 20L));
        when(lineage.findChildLineage("t", "hidden")).thenReturn(new SessionLineage("root", "root", "depth", 2));
        when(sessions.requireReadableSession("t", "a", "private")).thenThrow(new ManagedAgentException(404, "missing", "private"));
        tasks("valid", link("valid", "root", "cycle", "workflow", 2, 20L));
        JsonNode result = models();
        assertThat(result.toString()).doesNotContain("private", "hidden", "denied", "wrong", "cycle");
        assertThat(result.path("childSessionsIncluded").asInt()).isEqualTo(1);
        assertThat(result.path("childSessionsOmitted").asInt()).isEqualTo(4);
        assertThat(result.at("/statistics/totals/tokens/total").asLong()).isEqualTo(17);
        assertThat(result.path("availability").asText()).isEqualTo("partial");
        assertThat(result.path("coverageReasons").toString()).contains("child_session_unavailable");
        assertThat(result.at("/statistics/coverage/gaps").isEmpty()).isTrue();
        verify(records, never()).findModelDiagnostics("t", "private");
        verify(sessions, never()).requireReadableSession("t", "a", "hidden");
        verify(records).findModelDiagnostics("t", "root");
    }

    @Test
    void rejectedCandidatesConsumeGlobalBudgetEvenAcrossDifferentParents() {
        session("child", 1);
        tasks("root", link("root", "child", "first", "workflow", 1, 10L));
        List<TaskRow> rows = new ArrayList<>();
        for (int i = 0; i < 64; i++) {
            rows.add(task("bad" + i, "child_agent", 1L));
        }
        tasks("child", rows.toArray(TaskRow[]::new));
        JsonNode result = models();
        assertThat(result.path("truncated").asBoolean()).isTrue();
        assertThat(result.path("childSessionsOmitted").asInt()).isEqualTo(63);
        assertThat(result.path("coverageReasons").toString()).contains("child_aggregation_truncated");
        verify(records).listUsageTasks("t", "root", 65);
        verify(records).listUsageTasks("t", "child", 64);
        verify(records).findTaskTargetByRecord("t", "child", "child_run", "bad62");
        verify(records, never()).findTaskTargetByRecord("t", "child", "child_run", "bad63");
    }

    @Test
    void exhaustedBudgetStillCountsAcceptedChildrenButDoesNotQueryTheirDescendants() {
        session("a", 20);
        session("b", 30);
        TaskRow[] rows = new TaskRow[64];
        rows[0] = link("root", "a", "first", "child_agent", 1, 20L);
        rows[1] = link("root", "b", "second", "workflow", 1, 30L);
        for (int i = 2; i < rows.length; i++) {
            rows[i] = task("bad" + i, "child_agent", 10L);
        }
        tasks("root", rows);
        JsonNode result = models();
        assertThat(result.path("truncated").asBoolean()).isTrue();
        assertThat(result.at("/statistics/totals/tokens/total").asLong()).isEqualTo(60);
        verify(records, never()).listUsageTasks(eq("t"), eq("a"), anyInt());
        verify(records, never()).listUsageTasks(eq("t"), eq("b"), anyInt());
    }

    @Test
    void probesAtDepthEightButDoesNotResolveDeeperTargets() {
        String parent = "root";
        for (int depth = 1; depth <= 8; depth++) {
            String child = "node" + depth;
            session(child, 1);
            tasks(parent, link(parent, child, "run" + depth, "workflow", depth, 20L));
            parent = child;
        }
        tasks(parent, task("ninth", "workflow", 10L));
        JsonNode result = models();
        assertThat(result.path("childSessionsIncluded").asInt()).isEqualTo(8);
        assertThat(result.path("truncated").asBoolean()).isTrue();
        verify(records).listUsageTasks("t", parent, 1);
        verify(records, never()).findTaskTargetByRecord("t", parent, "child_run", "ninth");
    }

    @Test
    void saturatesPreservesNamedModelsAndMergesOmittedOverflowOnce() {
        ObjectNode root = session("root", 9_007_199_254_740_991L);
        for (int i = 1; i < 16; i++) {
            root.withArray("models").addObject().put("key", "m" + i).set("metrics", empty.path("totals"));
        }
        ObjectNode child = session("child", 7);
        ((ObjectNode) child.at("/models/0")).put("key", "extra");
        ObjectNode omitted = session("omitted", 9);
        omitted.put("modelBreakdownOmitted", true).putArray("models");
        omitted.set("overflow", omitted.path("totals").deepCopy());
        for (int i = 0; i < 21; i++) {
            (i == 0 ? child : root).withArray("recent").addObject().put("at", 21 - i).put("executionId", "e" + i);
        }
        tasks("root", link("root", "child", "a", "workflow", 1, 20L), link("root", "omitted", "b", "child_agent", 1, 30L));
        JsonNode result = models();
        JsonNode stats = result.path("statistics");
        assertThat(stats.at("/totals/tokens/total").asLong()).isEqualTo(9_007_199_254_740_991L);
        assertThat(stats.at("/coverage/gaps").toString()).contains("counter_overflow");
        assertThat(result.path("availability").asText()).isEqualTo("partial");
        assertThat(stats.path("models").size()).isEqualTo(16);
        assertThat(stats.path("modelBreakdownOmitted").asBoolean()).isFalse();
        assertThat(stats.at("/overflow/tokens/total").asLong()).isEqualTo(16);
        assertThat(stats.path("samplesTruncated").asBoolean()).isTrue();
        assertThat(stats.at("/recent/0/at").asInt()).isEqualTo(2);
        assertThat(stats.at("/recent/19/at").asInt()).isEqualTo(21);
    }

    @Test
    void computesNestedWrapperOverlapWithoutRecountingProjectedCallsOrMergingDistinctMcpKeys() {
        session("child", 20);
        session("grand", 30);
        tasks("root", link("root", "child", "w", "workflow", 1, 100L));
        tasks("child", link("child", "grand", "g", "child_agent", 2, 40L));
        ObjectNode root = activity();
        bucket(root, "wrapper", "hosted: workflow", null);
        ObjectNode grand = activity();
        bucket(grand, "first", "mcp: query", 12L);
        bucket(grand, "second", "mcp: query", 8L);
        when(records.findActivityStatistics("t", "child")).thenReturn(activity());
        when(records.findActivityStatistics("t", "grand")).thenReturn(grand);
        JsonNode result = tools(root);
        assertThat(result.path("availability").asText()).isEqualTo("available");
        assertThat(result.path("totalCalls").asText()).isEqualTo("4");
        assertThat(result.path("totalSuccess").asText()).isEqualTo("4");
        assertThat(result.path("totalDurationMs").asText()).isEqualTo("160");
        assertThat(result.path("totalOverlapMs").asText()).isEqualTo("110");
        assertThat(result.path("totalAttributedMs").asText()).isEqualTo("50");
        assertThat(result.at("/tools/0/key").asText()).isEqualTo("wrapper");
        assertThat(result.at("/tools/0/overlapMs").asText()).isEqualTo("70");
        assertThat(result.at("/tools/1/key").asText()).isEqualTo("first");
        assertThat(result.at("/tools/2/key").asText()).isEqualTo("second");
        assertThat(result.at("/tools/3/overlapMs").asText()).isEqualTo("40");
    }

    @Test
    void repeatedTaskDoesNotDoubleCountAndOverflowBucketDoesNotInventAnotherCall() {
        session("child", 20);
        TaskRow duplicate = link("root", "child", "run", "workflow", 1, 30L);
        tasks("root", duplicate, duplicate);
        ObjectNode root = activity();
        ((ObjectNode) root.path("otherTools")).put("requested", 1);
        ((ObjectNode) root.at("/otherTools/execution")).put("success", 1);
        when(records.findActivityStatistics("t", "child")).thenReturn(activity());
        JsonNode result = tools(root);
        assertThat(result.path("totalCalls").asText()).isEqualTo("1");
        assertThat(result.path("totalDurationMs").asText()).isEqualTo("30");
        assertThat(result.path("childSessionsOmitted").asInt()).isZero();
        assertThat(result.at("/otherTools/timingComplete").asBoolean(true)).isFalse();
        assertThat(result.path("availability").asText()).isEqualTo("partial");
        verify(records).findModelDiagnostics("t", "child");
    }

    @Test
    void unavailableAndUnsettledWrappersDoNotClaimMeasuredTimeEvenWithObservedGrandchild() {
        session("child", 1);
        when(records.findModelDiagnostics("t", "child")).thenReturn(read(null));
        session("grand", 20);
        tasks("root", link("root", "child", "a", "child_agent", 1, 100L),
                link("root", "private", "b", "child_agent", 1, 70L));
        tasks("child", link("child", "grand", "c", "workflow", 2, null));
        when(sessions.requireReadableSession("t", "a", "private")).thenThrow(new ManagedAgentException(403, "no", "no"));
        JsonNode result = tools(activity());
        assertThat(result.path("availability").asText()).isEqualTo("partial");
        assertThat(result.path("coverageReasons").toString()).contains("child_session_unavailable", "child_statistics_unavailable");
        assertThat(result.path("totalDurationMs").asText()).isEqualTo("170");
        assertThat(result.path("totalAttributedMs").asText()).isEqualTo("0");
        assertThat(result.at("/tools/0/measuredCount").asText()).isEqualTo("0");
        assertThat(result.at("/tools/0/timingComplete").asBoolean(true)).isFalse();
        assertThat(result.at("/tools/1/timingComplete").asBoolean(true)).isFalse();
        verify(records, never()).findActivityStatistics("t", "private");
    }

    private JsonNode models() {
        return service.statistics("t", "a", "root", true).path("rollup");
    }

    private JsonNode tools(ObjectNode activity) {
        return ManagedSessionUsageRollup.activityRollup(sessions, records, lineage, "t", "a",
                sessions.requireReadableSession("t", "a", "root"), activity);
    }

    @Test
    void selfReadEnrichesNamedAndOverflowTimingWithoutChangingStoredMetrics() {
        ObjectNode root = activity();
        bucket(root, "key", "builtin: read", 37L);
        ((ObjectNode) root.path("otherTools")).putObject("timing")
                .put("executionDurationMs", "12").put("executionDurationSamples", "1");
        ObjectNode stored = root.deepCopy();
        when(records.findActivityStatistics("t", "root")).thenReturn(root);
        var api = new ManagedSessionActivityService(sessions, records, lineage);
        JsonNode result = api.statistics("t", "a", "root");
        assertThat(result.has("rollup")).isFalse();
        JsonNode named = result.at("/statistics/toolBuckets/0/metrics/timing");
        JsonNode overflow = result.at("/statistics/otherTools/timing");
        assertThat(named.path("attributedMs").asText()).isEqualTo("37");
        assertThat(overflow.path("attributedMs").asText()).isEqualTo("12");
        assertThat(named.path("overlapMs").asText()).isEqualTo("0");
        assertThat(overflow.path("overlapMs").asText()).isEqualTo("0");
        assertThat(root).isEqualTo(stored);
        verify(records, never()).listUsageTasks(anyString(), anyString(), anyInt());
    }

    @Test
    void onlyNotStartedNeedsNoTimingSample() {
        for (String name : List.of("builtin: read", "hosted: agent")) {
            for (String state : List.of("unknown", "running", "not_started")) {
                ObjectNode root = activity();
                bucket(root, "key", name, null);
                ((ObjectNode) root.at("/toolBuckets/0/metrics/execution")).put("success", 0).put(state, 1);
                assertThat(tools(root).at("/tools/0/timingComplete").booleanValue())
                        .as("%s %s", name, state).isEqualTo("not_started".equals(state));
            }
        }
    }

    @Test
    void fillsUnknownProjectedOutcomesWithoutRecountingCalls() {
        ObjectNode root = activity();
        bucket(root, "wrapper", "hosted: agent", null);
        var metrics = (ObjectNode) root.at("/toolBuckets/0/metrics");
        metrics.put("requested", 3);
        ((ObjectNode) metrics.path("execution")).put("success", 0).put("unknown", 2).put("error", 1);
        ((ObjectNode) metrics.path("admission")).put("allowed", 3);
        tasks("root", terminal("a", "failed"), terminal("b", "cancelled"), terminal("c", "failed"));
        JsonNode result = tools(root);
        assertThat(result.path("totalCalls").asText()).isEqualTo("3");
        assertThat(result.path("totalFail").asText()).isEqualTo("3");
    }

    @Test
    void preservesKnownSuccessAndCapsUniformFailuresAtTheUnknownSlotCount() {
        ObjectNode root = activity();
        bucket(root, "wrapper", "hosted: agent", null);
        var metrics = (ObjectNode) root.at("/toolBuckets/0/metrics");
        metrics.put("requested", 2);
        ((ObjectNode) metrics.path("execution")).put("unknown", 1);
        ((ObjectNode) metrics.path("admission")).put("allowed", 2);
        tasks("root", terminal("a", "failed"), terminal("b", "failed"));
        JsonNode result = tools(root);
        assertThat(result.path("totalCalls").asText()).isEqualTo("2");
        assertThat(result.path("totalSuccess").asText()).isEqualTo("1");
        assertThat(result.path("totalFail").asText()).isEqualTo("1");
    }

    @Test
    void doesNotAssignOneUnknownSlotToCompetingTaskOutcomes() {
        ObjectNode root = activity();
        bucket(root, "wrapper", "hosted: agent", null);
        var metrics = (ObjectNode) root.at("/toolBuckets/0/metrics");
        metrics.put("requested", 2);
        ((ObjectNode) metrics.path("execution")).put("unknown", 1);
        ((ObjectNode) metrics.path("admission")).put("allowed", 2);
        tasks("root", terminal("a", "completed"), terminal("b", "failed"), terminal("c", "failed"));
        JsonNode result = tools(root);
        assertThat(result.path("totalCalls").asText()).isEqualTo("2");
        assertThat(result.path("totalSuccess").asText()).isEqualTo("1");
        assertThat(result.path("totalFail").asText()).isEqualTo("0");
    }

    private static TaskRow terminal(String id, String state) {
        var projection = new TaskProjection(state, "done", null, 1L, 0L, 10L);
        return new TaskRow("task_" + id, "child_agent", projection, "resource", "child_run", id);
    }

    private static ObjectNode activity() {
        return ManagedActivityDiagnostics.summary(JSON.createObjectNode(), 1, 0);
    }

    private static void bucket(ObjectNode activity, String key, String label, Long ms) {
        ObjectNode metrics = ManagedActivityDiagnostics.metrics().put("requested", 1);
        ((ObjectNode) metrics.path("execution")).put("success", 1);
        if (ms != null) {
            metrics.putObject("timing").put("executionDurationMs", ms.toString()).put("executionDurationSamples", "1");
        }
        activity.withArray("toolBuckets").addObject().put("key", key).put("name", label).set("metrics", metrics);
    }

    private ObjectNode session(String id, long value) {
        var session = mock(SessionRecord.class);
        when(session.sessionId()).thenReturn(id);
        when(sessions.requireReadableSession("t", "a", id)).thenReturn(session);
        ObjectNode stats = empty.deepCopy();
        ((ObjectNode) stats.at("/totals/tokens")).put("total", value);
        ((ObjectNode) stats.path("totals")).put("latencyMs", value);
        ((ObjectNode) stats.path("sources")).set("main", stats.path("totals").deepCopy());
        stats.putArray("models").addObject().put("key", "model").put("name", "name").put("nameTruncated", false)
                .set("metrics", stats.path("totals").deepCopy());
        when(records.findModelDiagnostics("t", id)).thenReturn(read(stats));
        return stats;
    }

    private static ModelDiagnostics read(JsonNode stats) {
        return new ModelDiagnostics(null, stats, null, null, null, null, false, List.of());
    }

    private static TaskRow task(String run, String kind, Long duration) {
        var projection = new TaskProjection(duration == null ? "running" : "completed", "done", null, 1L, 0L, duration);
        return new TaskRow("task_" + run, kind, projection, "resource", "child_run", run);
    }

    private TaskRow link(String parent, String child, String run, String kind, int depth, Long duration) {
        TaskRow task = task(run, kind, duration);
        ObjectNode body = JSON.createObjectNode().put("childSessionId", child).put("rootSessionId", "root")
                .put("childRunId", run).put("kind", kind).put("depth", depth);
        when(records.findTaskTargetByRecord("t", parent, "child_run", run))
                .thenReturn(Optional.of(new TaskTarget("child_run", run, kind, "completed", 1, body)));
        when(lineage.findChildLineage("t", child)).thenReturn(new SessionLineage(parent, "root", run, depth));
        return task;
    }

    private void tasks(String parent, TaskRow... rows) {
        when(records.listUsageTasks(eq("t"), eq(parent), anyInt())).thenReturn(List.of(rows));
    }
}
