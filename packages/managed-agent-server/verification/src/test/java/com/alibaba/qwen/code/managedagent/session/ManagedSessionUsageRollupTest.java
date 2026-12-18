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
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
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
        // Names were dropped (the omitted child and the 17th model), so the
        // breakdown is incomplete even though named models survive the merge.
        assertThat(stats.path("modelBreakdownOmitted").asBoolean()).isTrue();
        assertThat(result.path("coverageReasons").toString()).contains("model_breakdown_truncated");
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

    @Test
    void overflowedWrapperWallIsNotDroppedByUnrelatedDescendantSamples() {
        // Root otherTools has no measured timing; the child's own overflow timing
        // must not make the rollup drop the root wrapper's known 100ms wall.
        ObjectNode root = activity();
        ObjectNode otherTools = (ObjectNode) root.path("otherTools");
        otherTools.put("requested", 1);
        ((ObjectNode) otherTools.path("execution")).put("success", 1);
        ((ObjectNode) otherTools.path("admission")).put("allowed", 1);
        session("child", 20);
        tasks("root", link("root", "child", "c", "child_agent", 1, 100L));
        ObjectNode childActivity = activity();
        ObjectNode childOther = (ObjectNode) childActivity.path("otherTools");
        childOther.put("requested", 1);
        ((ObjectNode) childOther.path("execution")).put("success", 1);
        childOther.putObject("timing").put("executionDurationMs", "50").put("executionDurationSamples", "1");
        when(records.findActivityStatistics("t", "child")).thenReturn(childActivity);
        JsonNode result = tools(root);
        assertThat(result.path("totalCalls").asText()).isEqualTo("2");
        assertThat(result.path("totalDurationMs").asText()).isEqualTo("150");
        assertThat(result.at("/otherTools/timingComplete").asBoolean(true)).isFalse();
    }

    @Test
    void overflowedWrapperDurationIsExcludedFromOtherToolsTimingAtTheSource() {
        ObjectNode summary = ManagedActivityDiagnostics.summary(JSON.createObjectNode(), 1, 1000);
        summary.put("toolBucketsClosed", true);
        ObjectNode wrapper = ManagedActivityDiagnostics.request("t", "root", "a", 0,
                JSON.createObjectNode().put("name", "agent"), 1, 1000).put("toolKind", "hosted");
        wrapper.set("measurements", measurements(2, 100));
        ManagedActivityDiagnostics.contribute(summary, null, wrapper);
        assertThat(summary.at("/otherTools/requested").asInt()).isEqualTo(1);
        assertThat(summary.path("otherTools").has("timing")).isFalse();
        ObjectNode mcp = ManagedActivityDiagnostics.request("t", "root", "a", 1,
                JSON.createObjectNode().put("name", "query"), 1, 1000).put("toolKind", "mcp");
        mcp.set("measurements", measurements(3, 40));
        ManagedActivityDiagnostics.contribute(summary, null, mcp);
        assertThat(summary.at("/otherTools/timing/executionDurationMs").asText()).isEqualTo("40");
        assertThat(summary.at("/otherTools/timing/executionDurationSamples").asText()).isEqualTo("1");
    }

    private static ObjectNode measurements(long sequence, long duration) {
        ObjectNode evidence = JSON.createObjectNode();
        evidence.putObject("measurements").put("protocol", "managed-tool-measurements/1")
                .put("executionOutcome", "success").put("executionDurationMs", duration).putNull("file");
        return com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedToolMeasurements.publicMeasurements(evidence, sequence);
    }

    @Test
    void timingFenceOpensWhenFirstDurationArrivesAsReplacement() {
        ObjectNode summary = activity();
        ObjectNode before = ManagedActivityDiagnostics.request("t", "root", "assistant", 0,
                JSON.createObjectNode().put("name", "probe").put("id", "c1"), 1, 0)
                .put("toolKind", "builtin").put("admission", "allowed").put("execution", "success").put("delivery", "complete");
        before.putObject("measurements").put("sourceSequence", "1").putNull("executionDurationMs")
                .put("availability", "partial").putNull("file");
        ObjectNode after = before.deepCopy();
        ((ObjectNode) after.path("measurements")).put("executionDurationMs", "50").put("availability", "available");
        // Defensive contract at the contribute() level: if a replacement ever carries
        // the first textual duration, the fence must open. The projection reducer
        // currently freezes measurement evidence, so this guards the reducer contract
        // rather than a live null-to-measured lifecycle.
        ManagedActivityDiagnostics.contribute(summary, null, before);
        assertThat(summary.has("toolTimingStart")).isFalse();
        ManagedActivityDiagnostics.contribute(summary, before, after);
        assertThat(summary.path("toolTimingStart").asText()).isEqualTo("1");
        assertThat(summary.at("/toolBuckets/0/metrics/timing/executionDurationMs").asText()).isEqualTo("50");
    }

    @Test
    void modelRollupAttachesAndMergesChildWhenRootSnapshotAbsent() {
        when(records.findModelDiagnostics("t", "root")).thenReturn(read(null));
        session("child", 20);
        tasks("root", link("root", "child", "c", "child_agent", 1, 10L));
        JsonNode rollup = models();
        assertThat(rollup.path("availability").asText()).isEqualTo("partial");
        assertThat(rollup.path("coverageReasons").toString()).contains("root_statistics_unavailable");
        assertThat(rollup.at("/statistics/totals/tokens/total").asLong()).isEqualTo(20);
        assertThat(rollup.path("childSessionsIncluded").asInt()).isEqualTo(1);
    }

    @Test
    void activityRollupAttachesAndMergesChildWhenRootActivityAbsentOrNotReady() {
        session("child", 20);
        tasks("root", link("root", "child", "c", "child_agent", 1, 10L));
        ObjectNode childActivity = activity();
        bucket(childActivity, "k", "mcp: q", 5L);
        when(records.findActivityStatistics("t", "child")).thenReturn(childActivity);
        ObjectNode notReady = activity();
        notReady.put("readiness", "rebuilding");
        // Countable stale evidence: without it the totals assertions cannot tell a
        // not-ready root whose measurements are excluded from one whose are counted.
        bucket(notReady, "stale", "builtin: read", 99L);
        ((ObjectNode) notReady.path("otherTools")).put("requested", 1);
        // Drive the service attach path (not the reducer directly) so an early return
        // in the not-ready branch that drops the rollup would fail here.
        for (JsonNode rootActivity : new JsonNode[] {null, notReady}) {
            when(records.findActivityStatistics("t", "root")).thenReturn(rootActivity);
            var api = new ManagedSessionActivityService(sessions, records, lineage);
            JsonNode result = api.statistics("t", "a", "root", true).path("rollup");
            assertThat(result.path("availability").asText()).isEqualTo("partial");
            assertThat(result.path("coverageReasons").toString()).contains("root_activity_unavailable");
            assertThat(result.path("totalCalls").asText()).isEqualTo("2");
            assertThat(result.path("totalDurationMs").asText()).isEqualTo("15");
        }
    }

    @Test
    void mergedSixtyFourthToolSpillsIntoOtherToolsWithConservedTotals() {
        ObjectNode root = activity();
        for (int i = 0; i < 64; i++) {
            bucket(root, "k" + i, "mcp: t" + i, 1L);
        }
        session("child", 20);
        tasks("root", link("root", "child", "c", "child_agent", 1, 10L));
        ObjectNode childActivity = activity();
        bucket(childActivity, "disjoint", "mcp: extra", 7L);
        when(records.findActivityStatistics("t", "child")).thenReturn(childActivity);
        JsonNode result = tools(root);
        assertThat(result.path("tools").size()).isEqualTo(64);
        assertThat(result.has("otherTools")).isTrue();
        assertThat(result.at("/otherTools/count").asText()).isEqualTo("2");
        assertThat(result.at("/otherTools/measuredCount").asText()).isEqualTo("2");
        // 64 root tools (1ms each) + child tool (7ms) + wrapper wall (10ms).
        assertThat(result.path("totalDurationMs").asText()).isEqualTo("81");
    }

    @Test
    void modelBreakdownTruncationIsReportedEvenWhenModelsSurvive() {
        ObjectNode rootStats = session("root", 10);
        for (int i = 0; i < 15; i++) {
            rootStats.withArray("models").addObject().put("key", "m" + i).put("name", "n").put("nameTruncated", false)
                    .set("metrics", rootStats.path("totals").deepCopy());
        }
        ObjectNode childStats = session("child", 20);
        childStats.withArray("models").addObject().put("key", "childDistinct").put("name", "n").put("nameTruncated", false)
                .set("metrics", childStats.path("totals").deepCopy());
        tasks("root", link("root", "child", "c", "child_agent", 1, 10L));
        JsonNode rollup = models();
        assertThat(rollup.at("/statistics/models").size()).isEqualTo(16);
        assertThat(rollup.at("/statistics/modelBreakdownOmitted").asBoolean()).isTrue();
        assertThat(rollup.path("coverageReasons").toString()).contains("model_breakdown_truncated");
        assertThat(rollup.path("availability").asText()).isEqualTo("partial");
        assertThat(rollup.at("/statistics/totals/tokens/total").asLong()).isEqualTo(30);
    }

    @Test
    void reversedTimestampsAddNoDuration() {
        var projection = new TaskProjection("completed", "done", null, 1L, 50L, 10L);
        TaskRow reversed = new TaskRow("task_rev", "child_agent", projection, "resource", "child_run", "rev");
        tasks("root", reversed);
        JsonNode result = tools(activity());
        assertThat(result.path("totalDurationMs").asText()).isEqualTo("0");
        assertThat(result.path("totalAttributedMs").asText()).isEqualTo("0");
        assertThat(result.at("/tools/0/timingComplete").asBoolean(true)).isFalse();
    }

    @Test
    void modelSourcesReportAbsentUnsupportedAndPartialChildrenWithoutClaimingZeroUsage() {
        var notRecorded = mock(SessionRecord.class);
        when(notRecorded.sessionId()).thenReturn("nr");
        when(notRecorded.workspace()).thenReturn(mock(ContextBinding.class));
        when(sessions.requireReadableSession("t", "a", "nr")).thenReturn(notRecorded);
        when(records.findModelDiagnostics("t", "nr")).thenReturn(read(null));
        var unsupported = mock(SessionRecord.class);
        when(unsupported.sessionId()).thenReturn("us");
        when(sessions.requireReadableSession("t", "a", "us")).thenReturn(unsupported);
        when(records.findModelDiagnostics("t", "us")).thenReturn(read(null));
        ObjectNode gapped = session("gapped", 5);
        gapped.withObject("/coverage").withArray("gaps").add("missing_usage");
        tasks("root", link("root", "nr", "a", "child_agent", 1, 10L),
                link("root", "us", "b", "child_agent", 1, 10L),
                link("root", "gapped", "c", "workflow", 1, 10L));
        JsonNode rollup = models();
        assertThat(source(rollup, "nr").path("availability").asText()).isEqualTo("not_recorded");
        assertThat(source(rollup, "nr").at("/tokens/total").asLong()).isZero();
        assertThat(source(rollup, "us").path("availability").asText()).isEqualTo("unsupported");
        assertThat(source(rollup, "gapped").path("availability").asText()).isEqualTo("partial");
        assertThat(rollup.path("coverageReasons").toString()).contains("child_statistics_unavailable");
        assertThat(rollup.at("/statistics/coverage/gaps").toString()).doesNotContain("child_statistics_unavailable");
    }

    private static JsonNode source(JsonNode rollup, String sessionId) {
        for (JsonNode candidate : rollup.path("sources")) {
            if (sessionId.equals(candidate.path("sessionId").asText())) {
                return candidate;
            }
        }
        throw new AssertionError("no source for " + sessionId);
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

    @Test
    void rollsUpV2TimingAcrossV2SubtreesAndDowngradesCleanlyWhenMixedWithV1() throws Exception {
        ObjectNode v2Template = JSON.readTree(VerificationFixtures.moduleRoot()
                .resolve("../core/src/managed-runtime/contracts/managed-model-statistics-v2.fixtures.json").toFile())
                .get("valid").get(0).get("body").get("statistics").deepCopy();
        ObjectNode childV2 = v2Template.deepCopy();
        ((ObjectNode) childV2.at("/recent/0")).put("executionId", "33333333-3333-4333-8333-333333333333");

        var rootSession = mock(SessionRecord.class);
        when(rootSession.sessionId()).thenReturn("root");
        var childSession = mock(SessionRecord.class);
        when(childSession.sessionId()).thenReturn("child");
        when(sessions.requireReadableSession("t", "a", "root")).thenReturn(rootSession);
        when(sessions.requireReadableSession("t", "a", "child")).thenReturn(childSession);
        when(records.findModelDiagnostics("t", "root")).thenReturn(read(v2Template));
        when(records.findModelDiagnostics("t", "child")).thenReturn(read(childV2));
        tasks("root", link("root", "child", "run-v2", "child_agent", 1, 100L));
        tasks("child");

        JsonNode pureV2 = service.statistics("t", "a", "root", true);
        assertThat(pureV2.at("/rollup/statistics/version").asInt()).isEqualTo(2);
        assertThat(pureV2.at("/rollup/statistics/totals/timing/totalOutputSpeedDurationMs").asLong()).isEqualTo(4900L);
        assertThat(pureV2.at("/rollup/statistics/totals/timing/totalOutputSpeedTokens").asLong()).isEqualTo(1224L);
        // Per-Session turn and attempt identities are meaningless at the parent's scope.
        assertThat(pureV2.at("/rollup/statistics/recent/0/turnId").isNull()).isTrue();
        assertThat(pureV2.at("/rollup/statistics/recent/0/attemptId").isNull()).isTrue();

        // Now mix v2 parent with v1 child: rollup must drop v2-only timing keys and emit version 1.
        session("child", 50L);
        JsonNode mixed = service.statistics("t", "a", "root", true);
        assertThat(mixed.at("/rollup/statistics/version").asInt()).isEqualTo(1);
        assertThat(mixed.at("/rollup/statistics/totals/timing").has("totalOutputSpeedDurationMs")).isFalse();
        assertThat(mixed.at("/rollup/statistics/recent/0").has("inputTokens")).isFalse();
    }
}
